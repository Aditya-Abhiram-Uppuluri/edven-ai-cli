import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { AGENTS } from "../src/agents.ts";
import { buildApp } from "../src/app.ts";
import { devAuthenticate, type User } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { ConversationStore } from "../src/conversations.ts";
import { type Db, migrate } from "../src/db.ts";
import { loadModels, type Model } from "../src/models.ts";
import { streamMock } from "../src/providers/mock.ts";
import { ProviderError } from "../src/providers/types.ts";
import { newEmployee, testDb } from "./helpers.ts";

const mock: Model = { id: "mock", name: "Mock", tools: false, stream: streamMock };

let db: Db;
beforeAll(async () => {
  db = await testDb();
});
afterAll(() => db.close());

function appFor(user: User | null = newEmployee(), models: Model[] = [mock], logger?: object) {
  return buildApp({ authenticate: async () => user, db, models, ...(logger ? { logger } : {}) });
}

const chat = (app: ReturnType<typeof appFor>, body: object) =>
  app.inject({ method: "POST", url: "/v1/chat", payload: { agent: "general", model: "mock", ...body } });

const events = (payload: string) =>
  payload
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.replace("data: ", "")));

describe("authentication", () => {
  it.each(["/v1/me", "/v1/conversations"])("rejects unauthenticated GET %s", async (url) => {
    const response = await appFor(null).inject({ url });
    expect(response.statusCode).toBe(401);
  });

  it("rejects unauthenticated chat before running the model", async () => {
    const response = await chat(appFor(null), { message: "hi" });
    expect(response.statusCode).toBe(401);
  });

  it("leaves /health public", async () => {
    expect((await appFor(null).inject({ url: "/health" })).statusCode).toBe(200);
  });
});

describe("authorization", () => {
  it("offers every agent to every employee, whatever their roles", async () => {
    const me = (await appFor().inject({ url: "/v1/me" })).json();
    expect(me.agents.map((agent: { id: string }) => agent.id)).toEqual(["general", "coding", "emportal"]);
  });

  it.each(["emportal", "coding"])("returns 409, not a reply, for %s while it isn't built", async (agent) => {
    expect((await chat(appFor(), { agent, message: "hi" })).statusCode).toBe(409);
  });

  it("rejects models outside the allowlist", async () => {
    expect((await chat(appFor(), { model: "gpt-unknown", message: "hi" })).statusCode).toBe(400);
  });

  it.each([{ message: "" }, { message: "hi", agent: "other" }, { message: "hi", extra: 1, model: 3 }])(
    "rejects invalid body %j",
    async (body) => {
      expect((await chat(appFor(), body)).statusCode).toBe(400);
    },
  );
});

describe("conversations", () => {
  it("streams a reply and keeps context across turns", async () => {
    const app = appFor();
    const first = events((await chat(app, { message: "one" })).payload);
    expect(first.at(0).type).toBe("start");
    expect(first.at(-1).type).toBe("done");

    const conversationId = first[0].conversationId;
    const second = events((await chat(app, { message: "two", conversationId })).payload);
    const reply = second.filter((event) => event.type === "text").map((event) => event.text).join("");
    expect(reply).toBe("[mock reply, turn 2] You said: two");

    const detail = (await app.inject({ url: `/v1/conversations/${conversationId}` })).json();
    expect(detail.messages.map((message: { role: string }) => message.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
  });

  it("doesn't let one user read or continue another user's conversation", async () => {
    let user = newEmployee();
    const app = buildApp({ authenticate: async () => user, db, models: [mock] });
    const { conversationId } = events((await chat(app, { message: "secret" })).payload)[0];

    user = newEmployee();
    expect((await app.inject({ url: `/v1/conversations/${conversationId}` })).statusCode).toBe(404);
    expect((await chat(app, { message: "hi", conversationId })).statusCode).toBe(404);
    expect((await app.inject({ url: "/v1/conversations" })).json()).toEqual([]);
  });

  it("doesn't let a conversation move to another agent", async () => {
    const user = newEmployee();
    const app = buildApp({
      authenticate: async () => user,
      db,
      models: [mock],
      agents: { ...AGENTS, coding: { ...AGENTS.coding, available: true } },
    });
    const { conversationId } = events((await chat(app, { message: "hi" })).payload)[0];
    const moved = await chat(app, { agent: "coding", message: "hi", conversationId });
    expect(moved.statusCode).toBe(409);
    expect(moved.json().error).toContain("different agent");
  });

  it("stops the model and stores nothing when the client disconnects", async () => {
    let aborted = false;
    const slow: Model = {
      id: "mock",
      name: "Mock",
      tools: false,
      stream: async function* ({ signal }) {
        yield "partial";
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        aborted = true;
        throw new Error("aborted");
      },
    };
    const app = appFor(newEmployee(), [slow]);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const client = new AbortController();
    const response = await fetch(`${url}/v1/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "general", model: "mock", message: "hi" }),
      signal: client.signal,
    });
    await response.body?.getReader().read();
    client.abort();
    await expect.poll(() => aborted).toBe(true);
    expect((await app.inject({ url: "/v1/conversations" })).json()).toEqual([]);
    await app.close();
  });
});

describe("persistence", () => {
  it("keeps conversations when the backend restarts", async () => {
    const user = newEmployee();
    const before = buildApp({ authenticate: async () => user, db, models: [mock] });
    const { conversationId } = events((await chat(before, { message: "remember me" })).payload)[0];
    await before.close();

    const after = buildApp({ authenticate: async () => user, db, models: [mock] });
    const [summary] = (await after.inject({ url: "/v1/conversations" })).json();
    expect(summary).toMatchObject({ id: conversationId, agent: "general", title: "remember me" });
    const next = events((await chat(after, { message: "still there?", conversationId })).payload);
    const reply = next.filter((event) => event.type === "text").map((event) => event.text).join("");
    expect(reply).toBe("[mock reply, turn 2] You said: still there?");
  });

  it("records who signed in and audits each chat without its content", async () => {
    const user = newEmployee();
    const app = appFor(user);
    await app.inject({ url: "/v1/me" });
    expect(await db.query("select email from users where id = $1", [user.id])).toEqual([{ email: user.email }]);

    const { conversationId } = events((await chat(app, { message: "confidential plan" })).payload)[0];
    const rows = await db.query<{ action: string; details: object }>(
      "select action, details from audit_log where user_id = $1",
      [user.id],
    );
    expect(rows).toEqual([{ action: "chat", details: { agent: "general", model: "mock", conversation: conversationId } }]);
    expect(JSON.stringify(rows)).not.toContain("confidential");
  });

  it("refuses to store a turn in another user's conversation", async () => {
    const store = new ConversationStore(db);
    const owner = newEmployee();
    const conversation = store.create(owner.id, "general", "mine");
    await store.append(owner, conversation, [{ role: "user", text: "mine" }]);
    await expect(store.append(newEmployee(), conversation, [{ role: "user", text: "theirs" }])).rejects.toThrow(
      /another user/,
    );
    expect((await store.get(conversation.id, owner.id))?.transcript).toEqual([{ role: "user", text: "mine" }]);
  });

  it("applies each migration once", async () => {
    await migrate(db);
    await migrate(db);
    const applied = await db.query<{ name: string }>("select name from schema_migrations");
    expect(applied.map(({ name }) => name)).toEqual(["0001_init.sql", "0002_tool_results.sql"]);
  });
});

describe("provider failures", () => {
  const failing = (error: Error): Model => ({
    id: "mock",
    name: "Mock",
    tools: false,
    stream: async function* () {
      yield "partial";
      throw error;
    },
  });

  it("hides internal errors, shows ProviderError messages, and stores neither turn", async () => {
    const hidden = appFor(newEmployee(), [failing(new Error("sk-secret-detail"))]);
    const response = await chat(hidden, { message: "hi" });
    expect(response.payload).not.toContain("sk-secret-detail");
    expect(events(response.payload).at(-1).type).toBe("error");
    expect((await hidden.inject({ url: "/v1/conversations" })).json()).toEqual([]);

    const shown = appFor(newEmployee(), [failing(new ProviderError("The model declined this request."))]);
    expect(events((await chat(shown, { message: "hi" })).payload).at(-1).message).toBe(
      "The model declined this request.",
    );
  });

  it("keeps prompts and replies out of the logs", async () => {
    let logs = "";
    const stream = new Writable({
      write(chunk, _encoding, done) {
        logs += chunk;
        done();
      },
    });
    const app = appFor(newEmployee(), [mock], { level: "info", stream });
    await chat(app, { message: "confidential-salary-question" });
    expect(logs).toContain("chat completed");
    expect(logs).not.toContain("confidential-salary-question");
  });
});

describe("config", () => {
  it("refuses to start without Entra settings outside dev mode", () => {
    expect(() => loadConfig({})).toThrow(/EDVEN_ENTRA_TENANT_ID/);
    expect(() => loadConfig({ EDVEN_ENV: "production" })).toThrow(/EDVEN_ENTRA_TENANT_ID/);
  });

  const tenant = "11111111-1111-1111-1111-111111111111";
  const api = "22222222-2222-2222-2222-222222222222";

  it("uses Entra sign-in, without the Mock model, when Entra is configured", () => {
    const config = loadConfig({
      EDVEN_ENTRA_TENANT_ID: tenant,
      EDVEN_API_CLIENT_ID: api,
      HOST: "0.0.0.0",
      DATABASE_URL: "postgres://db/edven_ai",
    });
    expect(config.auth).toEqual({ type: "entra", tenantId: tenant, audience: api });
    expect(config.mockModel).toBe(false);
    expect(config.databaseUrl).toBe("postgres://db/edven_ai");
  });

  it("requires a real database outside dev mode, and allows the in-memory one in dev", () => {
    expect(() => loadConfig({ EDVEN_ENTRA_TENANT_ID: tenant, EDVEN_API_CLIENT_ID: api })).toThrow(/DATABASE_URL/);
    expect(loadConfig({ EDVEN_ENV: "dev" }).databaseUrl).toBeUndefined();
  });

  it.each([{ EDVEN_ENTRA_TENANT_ID: tenant }, { EDVEN_API_CLIENT_ID: api }, { EDVEN_ENTRA_TENANT_ID: "common", EDVEN_API_CLIENT_ID: api }])(
    "rejects incomplete or invalid Entra settings %j",
    (env) => {
      expect(() => loadConfig(env)).toThrow(/GUIDs/);
    },
  );

  it("offers Ollama models, which can call tools, only when listed", () => {
    expect(loadModels(loadConfig({ EDVEN_ENV: "dev" })).map(({ id }) => id)).toEqual(["mock"]);
    const config = loadConfig({ EDVEN_ENV: "dev", OLLAMA_MODELS: " qwen3:8b, llama4 ,", OLLAMA_URL: "http://gpu:11434/" });
    expect(config.ollama).toEqual({ url: "http://gpu:11434", models: ["qwen3:8b", "llama4"] });
    expect(loadModels(config).map(({ id, tools }) => `${id}:${tools}`)).toEqual([
      "qwen3:8b:true",
      "llama4:true",
      "mock:false",
    ]);
    expect(() => loadConfig({ EDVEN_ENV: "dev", OLLAMA_MODELS: "qwen3:8b", OLLAMA_URL: "not a url" })).toThrow(
      /OLLAMA_URL/,
    );
  });

  it("refuses to expose dev mode beyond localhost", () => {
    expect(() => loadConfig({ EDVEN_ENV: "dev", HOST: "0.0.0.0" })).toThrow(/localhost/);
  });

  it("parses dev identity roles", async () => {
    const config = loadConfig({ EDVEN_ENV: "dev", EDVEN_DEV_ROLES: "Manager, Engineer" });
    if (config.auth.type !== "dev") throw new Error("expected dev auth");
    const user = await devAuthenticate(config.auth.identity)({} as never);
    expect(user?.roles).toEqual(["Manager", "Engineer"]);
  });
});
