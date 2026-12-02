import { styleText } from "node:util";
import type { AgentInfo, ChatRequest, MeResponse, PendingAction } from "@edven-ai/protocol";
import { type ApiClient, BackendError } from "./api.ts";
import type { EntraSignIn } from "./auth.ts";

export interface Io {
  write(text: string): void;
  /** Resolves to undefined at end of input. */
  readLine(prompt: string): Promise<string | undefined>;
  /** Called with a function to run on Ctrl-C while a reply streams. */
  onInterrupt(handler: (() => void) | null): void;
}

export const dim = (text: string) => styleText("dim", text);
export const bold = (text: string) => styleText("bold", text);
export const red = (text: string) => styleText("red", text);

export class Session {
  readonly api: ApiClient;
  readonly io: Io;
  /** Undefined when Microsoft sign-in isn't configured and the backend runs with its dev identity. */
  readonly signIn: EntraSignIn | undefined;
  me!: MeResponse;
  agent!: AgentInfo;
  model!: string | null;
  conversationId: string | undefined;
  running = true;

  constructor(api: ApiClient, io: Io, me: MeResponse, signIn?: EntraSignIn) {
    this.api = api;
    this.io = io;
    this.signIn = signIn;
    this.useIdentity(me);
  }

  /** Starts fresh as the given user: their agents, models, and a new conversation. */
  useIdentity(me: MeResponse): void {
    const general = me.agents.find(({ id }) => id === "general");
    if (!general) throw new Error("The backend didn't offer the General agent.");
    this.me = me;
    this.agent = general;
    this.model = me.defaultModel;
    this.conversationId = undefined;
  }

  print(line = ""): void {
    this.io.write(`${line}\n`);
  }

  modelName(): string {
    return this.me.models.find(({ id }) => id === this.model)?.name ?? "none available";
  }

  async send(message: string): Promise<void> {
    if (!this.model) {
      this.print(red("No models are available. Set a provider API key on the backend."));
      return;
    }
    let request: ChatRequest = {
      agent: this.agent.id,
      model: this.model,
      message,
      ...(this.conversationId ? { conversationId: this.conversationId } : {}),
    };
    for (;;) {
      const actions = await this.#stream(request);
      if (!actions || !this.conversationId) return;
      const approvals = await this.#approve(actions);
      if (!approvals) return;
      request = { agent: this.agent.id, model: this.model, approvals, conversationId: this.conversationId };
    }
  }

  /** Streams one request. Returns the actions waiting for approval, if the agent asked for any. */
  async #stream(request: ChatRequest): Promise<PendingAction[] | undefined> {
    const abort = new AbortController();
    this.io.onInterrupt(() => abort.abort());
    let startedId: string | undefined;
    let midLine = false;
    const endLine = () => {
      if (midLine) this.print();
      midLine = false;
    };
    try {
      for await (const event of this.api.chat(request, abort.signal)) {
        if (event.type === "start") {
          startedId = event.conversationId;
        } else if (event.type === "text") {
          this.io.write(event.text);
          midLine = !event.text.endsWith("\n");
        } else if (event.type === "tool_start") {
          endLine();
          this.print(dim(`↳ ${event.description}`));
        } else if (event.type === "tool_end") {
          if (!event.ok) this.print(red(`  ${event.error ?? "Failed."}`));
        } else if (event.type === "error") {
          endLine();
          this.print(red(event.message));
        } else {
          // The backend saves a request's work only when it ends well, so only now does the id exist there.
          this.conversationId = startedId;
          if (event.type === "approval") {
            endLine();
            return event.actions;
          }
          this.print();
        }
      }
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        this.print(dim("\n(cancelled)"));
      } else {
        if (error instanceof BackendError) endLine();
        throw error;
      }
    } finally {
      this.io.onInterrupt(null);
    }
    return undefined;
  }

  /** Asks about each action. Undefined if input ended before every action had an answer. */
  async #approve(actions: PendingAction[]): Promise<Record<string, boolean> | undefined> {
    this.print(bold(actions.length === 1 ? "Approval needed:" : `Approval needed for ${actions.length} actions:`));
    const approvals: Record<string, boolean> = {};
    for (const { id, description, input } of actions) {
      const json = JSON.stringify(input);
      this.print(`  ${description}`);
      this.print(dim(`  ${json.length > 500 ? `${json.slice(0, 500)}…` : json}`));
      const answer = await this.io.readLine("  Approve? [y/N] ");
      if (answer === undefined) {
        this.print(dim("Not approved. Your next message will cancel it."));
        return undefined;
      }
      approvals[id] = /^y(es)?$/i.test(answer.trim());
    }
    return approvals;
  }
}
