import type { AgentId, ChatEvent, ChatRequest, ConversationSummary, MeResponse } from "@edven-ai/protocol";
import Fastify, { type FastifyServerOptions } from "fastify";
import { type Agent, AGENTS, toAgentInfo } from "./agents.ts";
import { AccessDenied, type Authenticate, type User } from "./auth.ts";
import { audit, type Conversation, ConversationStore, recordUser } from "./conversations.ts";
import type { Db } from "./db.ts";
import type { Model } from "./models.ts";
import { ProviderError, textMessages } from "./providers/types.ts";
import { pendingCalls, runTurn, TurnError } from "./turn.ts";

declare module "fastify" {
  interface FastifyRequest {
    user: User;
  }
}

interface AppOptions {
  authenticate: Authenticate;
  /** Migrated and ready. */
  db: Db;
  models: Model[];
  agents?: Record<AgentId, Agent>;
  logger?: FastifyServerOptions["logger"];
}

const chatBodySchema = {
  type: "object",
  required: ["agent", "model"],
  additionalProperties: false,
  properties: {
    agent: { type: "string", enum: Object.keys(AGENTS) },
    model: { type: "string", maxLength: 100 },
    message: { type: "string", minLength: 1, maxLength: 200_000 },
    approvals: { type: "object", minProperties: 1, maxProperties: 100, additionalProperties: { type: "boolean" } },
    conversationId: { type: "string", maxLength: 100 },
  },
  // Either a message, or answers to the pending actions of an existing conversation.
  oneOf: [{ required: ["message"] }, { required: ["approvals"] }],
  dependencies: { approvals: ["conversationId"] },
};

function summarize({ id, agent, title, updatedAt }: Conversation): ConversationSummary {
  return { id, agent, title, updatedAt };
}

export function buildApp({ authenticate, db, models, agents = AGENTS, logger = false }: AppOptions) {
  const app = Fastify({ logger, bodyLimit: 1024 * 1024 });
  const conversations = new ConversationStore(db);

  app.get("/health", async () => ({ status: "ok" }));

  app.register(async (v1) => {
    v1.decorateRequest("user", undefined as unknown as User);
    v1.addHook("preHandler", async (request, reply) => {
      let user: User | null;
      try {
        user = await authenticate(request);
      } catch (error) {
        if (error instanceof AccessDenied) return reply.code(403).send({ error: error.message });
        throw error;
      }
      if (!user) return reply.code(401).send({ error: "Sign in required." });
      request.user = user;
    });

    v1.get("/me", async (request): Promise<MeResponse> => {
      await recordUser(db, request.user);
      const { email, roles } = request.user;
      return {
        email,
        roles,
        agents: Object.values(agents).map(toAgentInfo),
        models: models.map(({ id, name, tools }) => ({ id, name, tools })),
        defaultModel: models[0]?.id ?? null,
      };
    });

    v1.get("/conversations", async (request) => conversations.list(request.user.id));

    v1.get<{ Params: { id: string } }>("/conversations/:id", async (request, reply) => {
      const conversation = await conversations.get(request.params.id, request.user.id);
      if (!conversation) return reply.code(404).send({ error: "Conversation not found." });
      return { ...summarize(conversation), messages: textMessages(conversation.transcript) };
    });

    v1.post<{ Body: ChatRequest }>(
      "/chat",
      { schema: { body: chatBodySchema } },
      async (request, reply) => {
        const { model: modelId, message, approvals, conversationId } = request.body;
        const agent = agents[request.body.agent];

        if (!agent.available) {
          return reply.code(409).send({ error: `The ${agent.name} agent isn't available yet.` });
        }
        const model = models.find(({ id }) => id === modelId);
        if (!model) {
          return reply.code(400).send({ error: `Model not available: ${modelId}` });
        }
        if (agent.tools.length > 0 && !model.tools) {
          const error = `${model.name} can't use tools, which the ${agent.name} agent needs. Choose another model.`;
          return reply.code(400).send({ error });
        }

        let conversation: Conversation;
        if (conversationId) {
          const existing = await conversations.get(conversationId, request.user.id);
          if (!existing) return reply.code(404).send({ error: "Conversation not found." });
          // One agent per conversation, so one agent's context can't carry into another's.
          if (existing.agent !== agent.id) {
            return reply.code(409).send({ error: "This conversation belongs to a different agent." });
          }
          conversation = existing;
        } else {
          conversation = conversations.create(request.user.id, agent.id, message ?? "");
        }
        if (approvals) {
          const waiting = pendingCalls(conversation.transcript).map(({ id }) => id);
          if (waiting.length === 0) {
            return reply.code(409).send({ error: "Nothing in this conversation is waiting for approval." });
          }
          const answered = Object.keys(approvals);
          if (answered.length !== waiting.length || !waiting.every((id) => Object.hasOwn(approvals, id))) {
            return reply.code(400).send({ error: "Answer every action that is waiting for approval." });
          }
        }

        // Tool calls are audited as they happen, before anything else in the turn is saved.
        await recordUser(db, request.user);
        const abort = new AbortController();
        reply.raw.on("close", () => abort.abort());

        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "x-accel-buffering": "no",
        });
        const send = (event: ChatEvent) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);

        send({ type: "start", conversationId: conversation.id });
        try {
          const end = await runTurn(
            {
              user: request.user,
              agent,
              model,
              conversation,
              store: conversations,
              db,
              signal: abort.signal,
              emit: send,
              log: request.log,
            },
            approvals ? { approvals } : { message: message ?? "" },
          );
          // Metadata only: prompts and replies may hold employee data, so they stay out of logs.
          const details = { agent: agent.id, model: model.id, conversation: conversation.id };
          await audit(db, request.user.id, "chat", details);
          request.log.info({ user: request.user.id, ...details, end: end.type }, "chat completed");
          send(end);
        } catch (error) {
          if (!abort.signal.aborted) {
            const { name, status } = error as { name?: string; status?: number };
            request.log.error({ errorName: name, status, model: model.id }, "chat failed");
            send({
              type: "error",
              message:
                error instanceof ProviderError || error instanceof TurnError
                  ? error.message
                  : "The model request failed. Please try again.",
            });
          }
        }
        reply.raw.end();
      },
    );
  }, { prefix: "/v1" });

  return app;
}
