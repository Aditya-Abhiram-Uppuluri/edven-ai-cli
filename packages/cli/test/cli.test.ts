import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENTS } from "../../backend/src/agents.ts";
import { buildApp } from "../../backend/src/app.ts";
import type { User } from "../../backend/src/auth.ts";
import type { Db } from "../../backend/src/db.ts";
import { testDb } from "../../backend/test/helpers.ts";
import { streamMock } from "../../backend/src/providers/mock.ts";
import type { Model } from "../../backend/src/models.ts";
import { ProviderError } from "../../backend/src/providers/types.ts";
import type { Tool } from "../../backend/src/tools.ts";
import { assertSafeUrl, parseEvents } from "../src/api.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** Drives the real CLI process: one line of stdin at a time, end to end against a real backend. */
function runCli(baseUrl: string, input: string[], args: string[] = []) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, EDVEN_API_URL: baseUrl, NO_COLOR: "1", EDVEN_CLI_CLIENT_ID: "" },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdin.end(input.map((line) => `${line}\n`).join(""));
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe("edven-ai against a real backend", () => {
  const user: User = { id: "t:dev", email: "dev@edvenswa.local", roles: ["Engineer"] };
  let db: Db;
  let app: ReturnType<typeof buildApp>;
  const models = () => [
    { id: "mock", name: "Mock", tools: false, stream: streamMock },
    { id: "mock-2", name: "Second", tools: false, stream: streamMock },
    {
      id: "fails",
      name: "Fails",
      tools: false,
      stream: async function* () {
        yield "partial";
        throw new ProviderError("The model declined this request.");
      },
    },
  ];
  let url = "";

  beforeAll(async () => {
    db = await testDb();
    app = buildApp({ authenticate: async () => user, db, models: models() });
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it("shows who is signed in, chats with context, and exits", async () => {
    const { code, output } = await runCli(url, ["hello", "again", "/exit"]);
    expect(code).toBe(0);
    expect(output).toContain("Authenticated as: dev@edvenswa.local");
    expect(output).toContain("Active Agent: General");
    expect(output).toContain("[mock reply, turn 1] You said: hello");
    expect(output).toContain("[mock reply, turn 2] You said: again");
  });

  it("exits cleanly at end of input", async () => {
    expect((await runCli(url, ["hello"])).code).toBe(0);
  });

  it("starts over with /new", async () => {
    const { output } = await runCli(url, ["one", "/new", "two", "/exit"]);
    expect(output).toContain("[mock reply, turn 1] You said: two");
  });

  it("switches models by menu and by name", async () => {
    const menu = await runCli(url, ["/model", "2", "/exit"]);
    expect(menu.output).toContain("Active model: Second");
    const named = await runCli(url, ["/model mock-2", "/exit"]);
    expect(named.output).toContain("Active model: Second");
  });

  it("offers every agent and doesn't switch to unbuilt ones", async () => {
    const { output } = await runCli(url, ["/agent", "coding", "/tools", "/exit"]);
    expect(output).toContain("Coding");
    expect(output).toContain("EmPortal");
    expect(output).toContain("The Coding agent isn't available yet.");
    expect(output).toContain("The General agent has no tools yet.");
  });

  it("lists and reopens conversations", async () => {
    const { output } = await runCli(url, ["remember this", "/history", "/history 1", "next", "/exit"]);
    expect(output).toContain("1. remember this");
    expect(output).toContain("> remember this");
    expect(output).toContain("You said: next");
  });

  it("handles unknown commands and every README command", async () => {
    const { code, output } = await runCli(url, ["/nope", "/help", "/login", "/logout", "/exit"]);
    expect(code).toBe(0);
    expect(output).toContain("Unknown command: /nope");
    for (const command of ["login", "logout", "agent", "model", "new", "history", "tools", "help", "exit"]) {
      expect(output).toContain(`/${command}`);
    }
    expect(output).toContain("Microsoft sign-in isn't configured");
  });

  it("recovers when the first message of a conversation fails", async () => {
    const { code, output } = await runCli(url, ["/model fails", "hi", "/model mock", "again", "/exit"]);
    expect(code).toBe(0);
    expect(output).toContain("The model declined this request.");
    expect(output).toContain("[mock reply, turn 1] You said: again");
  });

  it("explains a backend that dies mid-reply", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/v1/me") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          email: "x", roles: [], defaultModel: "m", models: [{ id: "m", name: "M" }],
          agents: [{ id: "general", name: "General", description: "", available: true, tools: [] }],
        }));
        return;
      }
      response.write('data: {"type":"text","text":"partial"}\n\n', () => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { code, output } = await runCli(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ["hi", "/exit"],
    );
    server.close();
    expect(code).toBe(0);
    expect(output).toContain("Lost the connection");
  });

  it("explains an unreachable backend", async () => {
    const { code, output } = await runCli("http://127.0.0.1:9", []);
    expect(code).toBe(1);
    expect(output).toContain("Can't reach the backend");
  });

  it("prints its version", async () => {
    expect((await runCli(url, [], ["--version"])).output.trim()).toBe("0.1.0");
  });
});

describe("edven-ai with an agent that has tools", () => {
  const created: string[] = [];
  const createIssue: Tool<{ title: string }> = {
    name: "create_issue",
    description: "Creates an issue",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    access: "write",
    describe: ({ title }) => `Create issue "${title}"`,
    run: async ({ title }) => {
      created.push(title);
      return `Created issue: ${title}`;
    },
  };
  const lookup: Tool<{ title: string }> = {
    ...createIssue,
    name: "find_issue",
    access: "read",
    describe: ({ title }) => `Finding "${title}"`,
    run: async () => "none found",
  };
  /** Looks for a duplicate, files the issue the user names, then reports what happened. */
  const model: Model = {
    id: "tooly",
    name: "Tooly",
    tools: true,
    stream: async function* ({ transcript }) {
      const last = transcript.at(-1);
      if (last?.role === "user") {
        yield "Checking first. ";
        yield { name: "find_issue", input: JSON.stringify({ title: last.text }) };
      } else if (last?.role === "tool" && last.output === "none found") {
        const title = transcript.findLast((entry) => entry.role === "user");
        yield { name: "create_issue", input: JSON.stringify({ title: title?.role === "user" ? title.text : "" }) };
      } else if (last?.role === "tool") {
        yield `Result: ${last.output}`;
      }
    },
  };
  let db: Db;
  let app: ReturnType<typeof buildApp>;
  let url = "";

  beforeAll(async () => {
    db = await testDb();
    const agents = { ...AGENTS, coding: { ...AGENTS.coding, available: true, tools: [lookup, createIssue] as Tool[] } };
    const user: User = { id: "t:tools", email: "tools@edvenswa.local", roles: [] };
    app = buildApp({ authenticate: async () => user, db, models: [model], agents });
    await app.listen({ host: "127.0.0.1", port: 0 });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it("shows tool activity, asks before a write, and runs it when approved", async () => {
    const { code, output } = await runCli(url, ["/agent coding", "/tools", "Fix login", "y", "/exit"]);
    expect(code).toBe(0);
    expect(output).toContain("create_issue - Creates an issue (asks you first)");
    expect(output).toContain('↳ Finding "Fix login"');
    expect(output).toContain("Approval needed:");
    expect(output).toContain('Create issue "Fix login"');
    expect(output).toContain('{"title":"Fix login"}');
    expect(output).toContain("Result: Created issue: Fix login");
    expect(created).toEqual(["Fix login"]);
  });

  it("doesn't run a write that isn't approved", async () => {
    const declined = await runCli(url, ["/agent coding", "Close stale PRs", "n", "/exit"]);
    expect(declined.output).toContain("Result: The employee declined this action");
    const unanswered = await runCli(url, ["/agent coding", "Delete branch"]);
    expect(unanswered.code).toBe(0);
    expect(unanswered.output).toContain("Not approved. Your next message will cancel it.");
    expect(created).toEqual(["Fix login"]);
  });
});

describe("assertSafeUrl", () => {
  it.each(["https://edven.example", "http://localhost:8787", "http://127.0.0.1:8787"])("allows %s", (url) => {
    expect(() => assertSafeUrl(url)).not.toThrow();
  });

  it.each(["http://edven.example", "ftp://localhost", "not a url"])("refuses %s", (url) => {
    expect(() => assertSafeUrl(url)).toThrow();
  });
});

describe("parseEvents", () => {
  it("reassembles frames split across chunks, including multi-byte text", async () => {
    const bytes = new TextEncoder().encode('data: {"type":"text","text":"héllo"}\n\ndata: {"type":"done"}\n\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const events = await Array.fromAsync(parseEvents(body));
    expect(events).toEqual([{ type: "text", text: "héllo" }, { type: "done" }]);
  });
});
