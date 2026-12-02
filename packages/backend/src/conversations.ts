import { randomUUID } from "node:crypto";
import type { AgentId, ConversationSummary } from "@edven-ai/protocol";
import type { User } from "./auth.ts";
import type { Db, Queryable } from "./db.ts";
import type { Entry, ToolResult } from "./providers/types.ts";

export interface Conversation {
  id: string;
  owner: string;
  agent: AgentId;
  title: string;
  updatedAt: string;
  transcript: Entry[];
}

/** Another request already recorded a result for this tool call. */
export class AlreadyRecorded extends Error {}

function toEntry({ role, content }: { role: Entry["role"]; content: Record<string, unknown> }): Entry {
  // Assistant entries saved before tools existed have no toolCalls.
  return (role === "assistant" ? { role, toolCalls: [], ...content } : { role, ...content }) as Entry;
}

/** Records the employee, so everything they own can reference them. */
export async function recordUser(db: Queryable, { id, email }: User): Promise<void> {
  await db.query(
    `insert into users (id, email) values ($1, $2)
     on conflict (id) do update set email = excluded.email, last_seen_at = now()`,
    [id, email],
  );
}

/** Stored in Postgres. Every read is scoped to the owner, so other users' conversations are never revealed. */
export class ConversationStore {
  #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async list(owner: string): Promise<ConversationSummary[]> {
    const rows = await this.#db.query<{ id: string; agent: AgentId; title: string; updated_at: Date }>(
      "select id, agent, title, updated_at from conversations where owner_id = $1 order by updated_at desc",
      [owner],
    );
    return rows.map(({ id, agent, title, updated_at }) => ({
      id,
      agent,
      title,
      updatedAt: new Date(updated_at).toISOString(),
    }));
  }

  async get(id: string, owner: string): Promise<Conversation | undefined> {
    const [row] = await this.#db.query<{ agent: AgentId; title: string; updated_at: Date }>(
      "select agent, title, updated_at from conversations where id = $1 and owner_id = $2",
      [id, owner],
    );
    if (!row) return undefined;
    const rows = await this.#db.query<{ role: Entry["role"]; content: Record<string, unknown> }>(
      "select role, content from messages where conversation_id = $1 order by seq",
      [id],
    );
    return {
      id,
      owner,
      agent: row.agent,
      title: row.title,
      updatedAt: new Date(row.updated_at).toISOString(),
      transcript: rows.map(toEntry),
    };
  }

  /** A new conversation. Nothing is stored until its first turn completes. */
  create(owner: string, agent: AgentId, firstMessage: string): Conversation {
    return {
      id: randomUUID(),
      owner,
      agent,
      title: firstMessage.slice(0, 60),
      updatedAt: new Date().toISOString(),
      transcript: [],
    };
  }

  /**
   * Adds entries to the end of the transcript. Throws AlreadyRecorded if one is a result for a tool call
   * that already has one.
   */
  async append(user: User, conversation: Conversation, entries: Entry[]): Promise<void> {
    try {
      await this.#db.transaction(async (tx) => {
        await recordUser(tx, user);
        // The conflict update locks the row, so concurrent requests in one conversation take turns here.
        const saved = await tx.query(
          `insert into conversations (id, owner_id, agent, title) values ($1, $2, $3, $4)
           on conflict (id) do update set updated_at = now() where conversations.owner_id = excluded.owner_id
           returning id`,
          [conversation.id, user.id, conversation.agent, conversation.title],
        );
        if (saved.length === 0) throw new Error("Conversation belongs to another user.");
        const [{ next }] = (await tx.query<{ next: number }>(
          "select coalesce(max(seq), 0) + 1 as next from messages where conversation_id = $1",
          [conversation.id],
        )) as [{ next: number }];
        for (const [index, { role, ...content }] of entries.entries()) {
          await tx.query("insert into messages (conversation_id, seq, role, content) values ($1, $2, $3, $4)", [
            conversation.id,
            next + index,
            role,
            JSON.stringify(content),
          ]);
        }
      });
    } catch (error) {
      if ((error as { constraint?: string }).constraint === "messages_one_result_per_call") {
        throw new AlreadyRecorded();
      }
      throw error;
    }
  }

  /** Replaces a tool call's recorded result, e.g. once a write recorded before it ran has finished. */
  async replaceResult(conversationId: string, { role, ...content }: ToolResult): Promise<void> {
    await this.#db.query(
      "update messages set content = $3 where conversation_id = $1 and role = $4 and content->>'callId' = $2",
      [conversationId, content.callId, JSON.stringify(content), role],
    );
  }
}

/** Metadata about what an employee did. Never prompts, replies, or file contents. */
export async function audit(db: Queryable, userId: string, action: string, details: object): Promise<void> {
  await db.query("insert into audit_log (user_id, action, details) values ($1, $2, $3)", [
    userId,
    action,
    JSON.stringify(details),
  ]);
}
