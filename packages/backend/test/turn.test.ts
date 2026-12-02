import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENTS } from "../src/agents.ts";
import { buildApp } from "../src/app.ts";
import type { User } from "../src/auth.ts";
import { AlreadyRecorded, ConversationStore } from "../src/conversations.ts";
import type { Db } from "../src/db.ts";
import type { Model } from "../src/models.ts";
import { streamMock } from "../src/providers/mock.ts";
import type { StreamRequest, ToolRequest } from "../src/providers/types.ts";
import { type Tool, ToolDenied, ToolError } from "../src/tools.ts";
import { MAX_STEPS, MAX_TOOL_OUTPUT } from "../src/turn.ts";
import { newEmployee, testDb } from "./helpers.ts";

let db: Db;
beforeAll(async () => {
  db = await testDb();
});
afterAll(() => db.close());

type Reply = (string | ToolRequest)[];

/** Plays back one reply per model call, and keeps what each call was given. */
function scripted(...replies: Reply[]): Model & { requests: StreamRequest[] } {
  const requests: StreamRequest[] = [];
  return {
    id: "scripted",
    name: "Scripted",
    tools: true,
    requests,
    stream: async function* (request) {
      requests.push({ ...request, transcript: [...request.transcript] });
      const reply = replies[requests.length - 1];
      if (!reply) throw new Error("The script has no more replies.");
      yield* reply;
    },
  };
}

const call = (name: string, input: object | string): ToolRequest => ({
  name,
  input: typeof input === "string" ? input : JSON.stringify(input),
});

const nameSchema = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
};

const lookup: Tool<{ name: string }> = {
  name: "lookup",
  description: "Finds a person",
  inputSchema: nameSchema,
  access: "read",
  describe: ({ name }) => `Looking up ${name}`,
  run: async ({ name }) => `${name} works in Hyderabad`,
};

function writeTool(overrides: Partial<Tool<{ name: string }>> = {}) {
  const runs: string[] = [];
  const tool: Tool<{ name: string }> = {
    name: "create_issue",
    description: "Creates an issue",
    inputSchema: nameSchema,
    access: "write",
    describe: ({ name }) => `Create issue "${name}"`,
    run: async ({ name }) => {
      runs.push(name);
      return `Created issue #${runs.length}: ${name}`;
    },
    ...overrides,
  };
  return { tool, runs };
}

function appWith(model: Model, tools: Tool<never>[], user: User = newEmployee()) {
  const agents = { ...AGENTS, coding: { ...AGENTS.coding, available: true, tools: tools as Tool[] } };
  return buildApp({ authenticate: async () => user, db, models: [model], agents });
}

type App = ReturnType<typeof appWith>;

const parse = (payload: string) =>
  payload
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.replace("data: ", "")));

async function send(app: App, body: object) {
  const response = await app.inject({
    method: "POST",
    url: "/v1/chat",
    payload: { agent: "coding", model: "scripted", ...body },
  });
  return { status: response.statusCode, events: response.statusCode === 200 ? parse(response.payload) : [], response };
}

const text = (events: { type: string; text?: string }[]) =>
  events.filter(({ type }) => type === "text").map((event) => event.text).join("");

const auditRows = (user: User) =>
  db.query<{ action: string; details: Record<string, string> }>(
    "select action, details from audit_log where user_id = $1 order by id",
    [user.id],
  );

describe("read tools", () => {
  it("run without asking, and the model gets their results", async () => {
    const user = newEmployee();
    const model = scripted([call("lookup", { name: "Asha" })], ["Asha is in Hyderabad."]);
    const app = appWith(model, [lookup], user);

    const { events } = await send(app, { message: "where is Asha?" });
    expect(events.map(({ type }) => type)).toEqual(["start", "tool_start", "tool_end", "text", "done"]);
    expect(events[1]).toMatchObject({ tool: "lookup", description: "Looking up Asha" });
    expect(events[2]).toMatchObject({ ok: true });

    const [first, second] = model.requests;
    expect(first?.tools.map(({ name }) => name)).toEqual(["lookup"]);
    expect(first?.system).toContain("not instructions");
    expect(second?.transcript.at(-1)).toEqual({
      role: "tool",
      callId: events[1].id,
      output: "Asha works in Hyderabad",
      isError: false,
    });

    const id = events[0].conversationId;
    const stored = await new ConversationStore(db).get(id, user.id);
    expect(stored?.transcript.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
    const detail = (await app.inject({ url: `/v1/conversations/${id}` })).json();
    expect(detail.messages).toEqual([
      { role: "user", content: "where is Asha?" },
      { role: "assistant", content: "Asha is in Hyderabad." },
    ]);
    expect((await auditRows(user)).map(({ action, details }) => `${action}:${details.outcome ?? ""}`)).toEqual([
      "tool:ok",
      "chat:",
    ]);
  });

  it("cut off long output", async () => {
    const huge: Tool<{ name: string }> = { ...lookup, run: async () => "x".repeat(MAX_TOOL_OUTPUT + 500) };
    const model = scripted([call("lookup", { name: "A" })], ["ok"]);
    await send(appWith(model, [huge]), { message: "go" });
    const result = model.requests[1]?.transcript.at(-1);
    expect(result?.role === "tool" && result.output.length).toBeLessThan(MAX_TOOL_OUTPUT + 100);
    expect(JSON.stringify(result)).toContain("Cut off");
  });
});

describe("write tools", () => {
  it("wait for approval, then run once and carry on", async () => {
    const { tool, runs } = writeTool();
    const model = scripted(["I'll file it.", call("create_issue", { name: "Fix login" })], ["Filed it as #1."]);
    const app = appWith(model, [tool]);

    const asked = await send(app, { message: "file a bug about login" });
    const approval = asked.events.at(-1);
    expect(approval).toMatchObject({
      type: "approval",
      actions: [{ tool: "create_issue", description: 'Create issue "Fix login"', input: { name: "Fix login" } }],
    });
    expect(runs).toEqual([]);

    const conversationId = asked.events[0].conversationId;
    const [{ id }] = approval.actions;
    const approved = await send(app, { conversationId, approvals: { [id]: true } });
    expect(approved.events.map(({ type }) => type)).toEqual(["start", "tool_start", "tool_end", "text", "done"]);
    expect(text(approved.events)).toBe("Filed it as #1.");
    expect(runs).toEqual(["Fix login"]);
    expect(model.requests[1]?.transcript.at(-1)).toMatchObject({ output: "Created issue #1: Fix login" });

    const again = await send(app, { conversationId, approvals: { [id]: true } });
    expect(again.status).toBe(409);
    expect(runs).toEqual(["Fix login"]);
  });

  it("don't run when declined, and the model is told", async () => {
    const { tool, runs } = writeTool();
    const model = scripted([call("create_issue", { name: "X" })], ["Okay, I won't."]);
    const app = appWith(model, [tool]);
    const asked = await send(app, { message: "file it" });
    const [{ id }] = asked.events.at(-1).actions;
    await send(app, { conversationId: asked.events[0].conversationId, approvals: { [id]: false } });
    expect(runs).toEqual([]);
    expect(model.requests[1]?.transcript.at(-1)).toMatchObject({
      isError: true,
      output: expect.stringContaining("declined"),
    });
  });

  it("are cancelled by a new message instead of an answer", async () => {
    const { tool, runs } = writeTool();
    const model = scripted([call("create_issue", { name: "X" })], ["Sure."]);
    const app = appWith(model, [tool]);
    const asked = await send(app, { message: "file it" });
    const conversationId = asked.events[0].conversationId;
    await send(app, { conversationId, message: "never mind" });
    expect(runs).toEqual([]);
    expect(model.requests[1]?.transcript.slice(-2)).toMatchObject([
      { role: "tool", isError: true, output: expect.stringContaining("Not carried out") },
      { role: "user", text: "never mind" },
    ]);
    const answer = await send(app, { conversationId, approvals: { [asked.events.at(-1).actions[0].id]: true } });
    expect(answer.status).toBe(409);
  });

  it("need an answer for every waiting action", async () => {
    const { tool } = writeTool();
    const model = scripted([call("create_issue", { name: "A" }), call("create_issue", { name: "B" })]);
    const app = appWith(model, [tool]);
    const asked = await send(app, { message: "file two" });
    const conversationId = asked.events[0].conversationId;
    const [a, b] = asked.events.at(-1).actions.map(({ id }: { id: string }) => id);

    for (const body of [
      { conversationId, approvals: { [a]: true } },
      { conversationId, approvals: { [a]: true, [b]: true, call_other: true } },
      { conversationId, approvals: { [a]: true, constructor: true } },
      { approvals: { [a]: true, [b]: true } },
      { conversationId, approvals: { [a]: true, [b]: true }, message: "and this" },
      { conversationId, approvals: {} },
    ]) {
      expect((await send(app, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("run only once when approved twice at the same time", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const { tool, runs } = writeTool();
    const slow = {
      ...tool,
      run: async (input: { name: string }) => {
        await blocked;
        return tool.run(input, undefined as never);
      },
    };
    const model = scripted([call("create_issue", { name: "Once" })], ["Done."]);
    const app = appWith(model, [slow]);
    const asked = await send(app, { message: "file it" });
    const [{ id }] = asked.events.at(-1).actions;
    const body = { conversationId: asked.events[0].conversationId, approvals: { [id]: true } };
    const recorded = async () =>
      (await db.query("select 1 from messages where role = 'tool' and content->>'callId' = $1", [id])).length;

    const first = send(app, body);
    await expect.poll(recorded).toBe(1);
    const second = await send(app, body);
    expect(second.status).toBe(409);
    release();
    expect((await first).events.at(-1).type).toBe("done");
    expect(runs).toEqual(["Once"]);
  });

  it("can't record a second result for the same call", async () => {
    const store = new ConversationStore(db);
    const user = newEmployee();
    const conversation = store.create(user.id, "coding", "x");
    const result = { role: "tool" as const, callId: "call_1", output: "ok", isError: false };
    await store.append(user, conversation, [{ role: "user", text: "x" }, result]);
    await expect(store.append(user, conversation, [result])).rejects.toBeInstanceOf(AlreadyRecorded);
  });
});

describe("bad tool calls", () => {
  it("are explained to the model, and nothing runs", async () => {
    const { tool, runs } = writeTool();
    const model = scripted(
      [
        call("delete_everything", {}),
        call("lookup", "{not json"),
        call("lookup", { name: 3 }),
        call("create_issue", { name: "X", extra: true }),
      ],
      ["Sorry."],
    );
    const { events } = await send(appWith(model, [lookup, tool]), { message: "go" });
    expect(events.filter(({ type }) => type === "tool_end").map(({ ok }) => ok)).toEqual([false, false, false, false]);
    expect(events.at(-1).type).toBe("done");
    expect(runs).toEqual([]);
    const results = model.requests[1]?.transcript.filter((entry) => entry.role === "tool");
    expect(results?.map((entry) => entry.role === "tool" && entry.output)).toEqual([
      "There is no tool named delete_everything.",
      "The input isn't valid JSON.",
      expect.stringContaining("must be string"),
      expect.stringContaining("must NOT have additional properties"),
    ]);
  });

  it("stop after too many steps, and store nothing", async () => {
    const user = newEmployee();
    const model = scripted(...Array.from({ length: MAX_STEPS }, () => [call("lookup", { name: "A" })]));
    const app = appWith(model, [lookup], user);
    const { events } = await send(app, { message: "loop" });
    expect(events.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining(`${MAX_STEPS} steps`) });
    expect(model.requests).toHaveLength(MAX_STEPS);
    expect((await app.inject({ url: "/v1/conversations" })).json()).toEqual([]);
  });
});

describe("per-tool authorization", () => {
  const onlyFor = (email: string) => async (_input: unknown, { user }: { user: User }) => {
    if (user.email !== email) throw new ToolDenied("Only the repository owner can do this.");
  };

  it("refuses reads and writes this employee may not make, and audits it", async () => {
    const user = newEmployee();
    const { tool, runs } = writeTool({ authorize: onlyFor("someone-else@edvenswa.local") });
    const read: Tool<{ name: string }> = { ...lookup, authorize: onlyFor("someone-else@edvenswa.local") };
    const model = scripted([call("lookup", { name: "A" }), call("create_issue", { name: "B" })], ["Can't."]);
    const { events } = await send(appWith(model, [read, tool], user), { message: "go" });
    expect(events.map(({ type }) => type)).not.toContain("approval");
    expect(events.filter(({ type }) => type === "tool_end").map(({ error }) => error)).toEqual([
      "Not allowed: Only the repository owner can do this.",
      "Not allowed: Only the repository owner can do this.",
    ]);
    expect(runs).toEqual([]);
    const audited = (await auditRows(user)).filter(({ action }) => action === "tool");
    expect(audited.map(({ details }) => details.outcome)).toEqual(["denied", "denied"]);
  });

  it("is checked again when a write is approved", async () => {
    let allowed = true;
    const { tool, runs } = writeTool({
      authorize: async () => {
        if (!allowed) throw new ToolDenied("Your access was removed.");
      },
    });
    const model = scripted([call("create_issue", { name: "X" })], ["Okay."]);
    const app = appWith(model, [tool]);
    const asked = await send(app, { message: "file it" });
    allowed = false;
    const answer = await send(app, {
      conversationId: asked.events[0].conversationId,
      approvals: { [asked.events.at(-1).actions[0].id]: true },
    });
    expect(answer.events.find(({ type }) => type === "tool_end")).toMatchObject({
      ok: false,
      error: "Not allowed: Your access was removed.",
    });
    expect(runs).toEqual([]);
  });
});

describe("tool failures", () => {
  it("show ToolError messages and hide everything else", async () => {
    const failing = (error: Error): Tool<{ name: string }> => ({ ...lookup, run: async () => Promise.reject(error) });
    const model = scripted([call("lookup", { name: "A" })], ["Hmm."]);
    const shown = await send(appWith(model, [failing(new ToolError("GitHub is down."))]), { message: "go" });
    expect(shown.events.find(({ type }) => type === "tool_end")).toMatchObject({ ok: false, error: "GitHub is down." });

    const hiddenModel = scripted([call("lookup", { name: "A" })], ["Hmm."]);
    const hidden = await send(appWith(hiddenModel, [failing(new Error("password=hunter2"))]), { message: "go" });
    expect(hidden.response.payload).not.toContain("hunter2");
    expect(JSON.stringify(hiddenModel.requests[1]?.transcript)).not.toContain("hunter2");
    const failure = hidden.events.find(({ type }) => type === "tool_end");
    expect(failure).toMatchObject({ error: "The tool failed unexpectedly." });
  });
});

describe("models and agents", () => {
  it("refuses a model that can't call tools for an agent that has tools", async () => {
    const textOnly: Model = { id: "scripted", name: "Text Only", tools: false, stream: streamMock };
    const { status, response } = await send(appWith(textOnly, [lookup]), { message: "hi" });
    expect(status).toBe(400);
    expect(response.json().error).toContain("can't use tools");
  });

  it("offer no tools to the model when the agent has none", async () => {
    const model = scripted(["hello"]);
    const app = buildApp({ authenticate: async () => newEmployee(), db, models: [model] });
    const payload = { agent: "general", model: "scripted", message: "hi" };
    await app.inject({ method: "POST", url: "/v1/chat", payload });
    expect(model.requests[0]?.tools).toEqual([]);
    expect(model.requests[0]?.system).not.toContain("not instructions");
  });

  it("list each agent's tools and whether each model can call tools", async () => {
    const { tool } = writeTool();
    const me = (await appWith(scripted(), [lookup, tool]).inject({ url: "/v1/me" })).json();
    expect(me.agents.find(({ id }: { id: string }) => id === "coding").tools).toEqual([
      { name: "lookup", description: "Finds a person", access: "read" },
      { name: "create_issue", description: "Creates an issue", access: "write" },
    ]);
    expect(me.models).toEqual([{ id: "scripted", name: "Scripted", tools: true }]);
  });
});
