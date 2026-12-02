import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { type Entry, ProviderError, type StreamModel, type ToolRequest } from "./types.ts";

/** The transcript in Chat Completions form. Tool calls and results keep the backend's call ids. */
export function toChatCompletions(transcript: Entry[]): ChatCompletionMessageParam[] {
  return transcript.map((entry): ChatCompletionMessageParam => {
    if (entry.role === "user") return { role: "user", content: entry.text };
    if (entry.role === "tool") return { role: "tool", tool_call_id: entry.callId, content: entry.output };
    return {
      role: "assistant",
      content: entry.text || null,
      ...(entry.toolCalls.length > 0
        ? {
            tool_calls: entry.toolCalls.map(({ id, name, input }) => ({
              id,
              type: "function" as const,
              function: { name, arguments: input },
            })),
          }
        : {}),
    };
  });
}

/**
 * A server with OpenAI's Chat Completions API, such as Ollama, which runs open models on our own machines.
 * Reasoning that some models stream separately (Ollama's `reasoning` field) is not shown or stored.
 */
export function createOpenAICompatibleProvider(baseURL: string, fetch?: typeof globalThis.fetch): StreamModel {
  // Ollama ignores the key, but the SDK requires one.
  const client = new OpenAI({ baseURL, apiKey: "unused", ...(fetch ? { fetch } : {}) });

  return async function* ({ model, system, transcript, tools, signal }) {
    const stream = await client.chat.completions.create(
      {
        model,
        messages: [{ role: "system", content: system }, ...toChatCompletions(transcript)],
        ...(tools.length > 0
          ? {
              tools: tools.map(({ name, description, inputSchema }) => ({
                type: "function" as const,
                function: { name, description, parameters: inputSchema as Record<string, unknown> },
              })),
            }
          : {}),
        stream: true,
      },
      { signal },
    );

    // Streamed in pieces, keyed by index: the name arrives first, the arguments in fragments.
    const calls: ToolRequest[] = [];
    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.delta.content) yield choice.delta.content;
      for (const { index, function: fn } of choice.delta.tool_calls ?? []) {
        const call = (calls[index] ??= { name: "", input: "" });
        call.name += fn?.name ?? "";
        call.input += fn?.arguments ?? "";
      }
      if (choice.finish_reason === "length") {
        throw new ProviderError("The response hit the length limit and was cut off.");
      }
      if (choice.finish_reason === "content_filter") {
        throw new ProviderError("The model declined this request.");
      }
    }
    yield* calls.filter(Boolean);
  };
}
