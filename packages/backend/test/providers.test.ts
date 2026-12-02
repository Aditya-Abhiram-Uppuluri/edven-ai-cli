import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createAnthropicProvider } from "../src/providers/anthropic.ts";
import { createOpenAIProvider } from "../src/providers/openai.ts";
import { createOpenAICompatibleProvider } from "../src/providers/openai-compatible.ts";
import { type Entry, ProviderError, type StreamModel, type StreamRequest } from "../src/providers/types.ts";

// Runs the real SDKs against a local stub. This checks our adapters, not that the vendors accept the request.
let server: Server | undefined;
let body: Record<string, unknown> = {};

afterEach(() => {
  server?.close();
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
});

/** Typed events, as Anthropic's and OpenAI's Responses streams send them. */
const typed = (events: object[]) =>
  events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`);

/** Chat Completions chunks, as OpenAI-compatible servers such as Ollama send them. */
const chunks = (choices: object[]) => [
  ...choices.map((choice) => {
    const chunk = { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] };
    return `data: ${JSON.stringify(chunk)}\n\n`;
  }),
  "data: [DONE]\n\n",
];

async function stub(frames: string[]): Promise<string> {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      body = JSON.parse(raw);
      response.setHeader("content-type", "text/event-stream");
      for (const frame of frames) response.write(frame);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const request: StreamRequest = {
  model: "some-model",
  system: "be brief",
  transcript: [{ role: "user", text: "hi" }],
  tools: [],
  signal: new AbortController().signal,
};
const textHistory = [{ role: "user", content: "hi" }];

const collect = (stream: StreamModel, overrides: Partial<StreamRequest> = {}) =>
  Array.fromAsync(stream({ ...request, ...overrides }));

const anthropicEvents = (stopReason: string) => [
  {
    type: "message_start",
    message: {
      id: "m", type: "message", role: "assistant", model: "some-model", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
];

describe("Anthropic adapter", () => {
  it("streams text and sends the system prompt, history, and fallback opt-in", async () => {
    process.env.ANTHROPIC_BASE_URL = await stub(typed(anthropicEvents("end_turn")));
    expect(await collect(createAnthropicProvider("test-key"))).toEqual(["Hel", "lo"]);
    expect(body).toMatchObject({
      model: "some-model",
      system: "be brief",
      messages: textHistory,
      fallbacks: "default",
    });
  });

  it.each([
    ["refusal", /declined/],
    ["max_tokens", /cut off/],
  ])("reports stop reason %s", async (stopReason, message) => {
    process.env.ANTHROPIC_BASE_URL = await stub(typed(anthropicEvents(stopReason)));
    const result = collect(createAnthropicProvider("test-key"));
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toThrow(message);
  });
});

describe("OpenAI adapter", () => {
  it("streams text and sends the system prompt and history", async () => {
    process.env.OPENAI_BASE_URL = await stub(
      typed([
        { type: "response.output_text.delta", delta: "Hel" },
        { type: "response.output_text.delta", delta: "lo" },
        { type: "response.completed" },
      ]),
    );
    expect(await collect(createOpenAIProvider("test-key"))).toEqual(["Hel", "lo"]);
    expect(body).toMatchObject({
      model: "some-model",
      instructions: "be brief",
      input: textHistory,
      stream: true,
    });
  });

  it.each([
    ["response.refusal.done", /declined/],
    ["response.incomplete", /cut off/],
  ])("reports %s", async (type, message) => {
    process.env.OPENAI_BASE_URL = await stub(typed([{ type }]));
    await expect(collect(createOpenAIProvider("test-key"))).rejects.toThrow(message);
  });

  it("treats a failed response as an internal error", async () => {
    process.env.OPENAI_BASE_URL = await stub(typed([{ type: "response.failed" }]));
    const result = collect(createOpenAIProvider("test-key"));
    await expect(result).rejects.toThrow(/stream failed/);
    await expect(result).rejects.not.toBeInstanceOf(ProviderError);
  });
});

describe("text-only adapters", () => {
  it("send only the conversation's text, never tool calls or results", async () => {
    process.env.OPENAI_BASE_URL = await stub(typed([{ type: "response.completed" }]));
    await collect(createOpenAIProvider("test-key"), {
      transcript: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "lookup", input: "{}" }] },
        { role: "tool", callId: "call_1", output: "secret tool output", isError: false },
        { role: "assistant", text: "hello", toolCalls: [] },
      ],
    });
    expect(body.input).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
  });
});

describe("OpenAI-compatible adapter (Ollama)", () => {
  const input = '{"name":"Asha"}';
  const transcript: Entry[] = [
    { role: "user", text: "who is Asha?" },
    { role: "assistant", text: "Checking.", toolCalls: [{ id: "call_ours", name: "lookup", input }] },
    { role: "tool", callId: "call_ours", output: "Engineer, Hyderabad", isError: false },
  ];
  const fn = (index: number, name: string | undefined, args: string) => ({
    delta: { tool_calls: [{ index, ...(name ? { id: `id${index}`, type: "function" } : {}), function: { name, arguments: args } }] },
    finish_reason: null,
  });
  const tools = [{ name: "lookup", description: "Finds a person", inputSchema: { type: "object" } }];

  it("streams text, ignores reasoning, and sends the system prompt, transcript, and tools", async () => {
    const url = await stub(
      chunks([
        { delta: { role: "assistant", content: "", reasoning: "thinking..." }, finish_reason: null },
        { delta: { content: "Asha is " }, finish_reason: null },
        { delta: { content: "an engineer." }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ]),
    );
    expect(await collect(createOpenAICompatibleProvider(url), { transcript, tools })).toEqual([
      "Asha is ",
      "an engineer.",
    ]);
    expect(body).toMatchObject({
      model: "some-model",
      stream: true,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "who is Asha?" },
        {
          role: "assistant",
          content: "Checking.",
          tool_calls: [{ id: "call_ours", type: "function", function: { name: "lookup", arguments: input } }],
        },
        { role: "tool", tool_call_id: "call_ours", content: "Engineer, Hyderabad" },
      ],
      tools: [
        { type: "function", function: { name: "lookup", description: "Finds a person", parameters: { type: "object" } } },
      ],
    });
  });

  it("joins tool calls streamed in pieces", async () => {
    const url = await stub(
      chunks([
        fn(0, "lookup", '{"na'),
        fn(1, "other", "{}"),
        fn(0, undefined, 'me":"Asha"}'),
        { delta: {}, finish_reason: "tool_calls" },
      ]),
    );
    expect(await collect(createOpenAICompatibleProvider(url), { tools })).toEqual([
      { name: "lookup", input: '{"name":"Asha"}' },
      { name: "other", input: "{}" },
    ]);
  });

  it("sends no tools when there are none", async () => {
    const url = await stub(chunks([{ delta: { content: "hi" }, finish_reason: "stop" }]));
    await collect(createOpenAICompatibleProvider(url));
    expect(body).not.toHaveProperty("tools");
  });

  it.each([
    ["length", /cut off/],
    ["content_filter", /declined/],
  ])("reports finish reason %s", async (reason, message) => {
    const url = await stub(chunks([{ delta: { content: "par" }, finish_reason: reason }]));
    const result = collect(createOpenAICompatibleProvider(url));
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toThrow(message);
  });
});
