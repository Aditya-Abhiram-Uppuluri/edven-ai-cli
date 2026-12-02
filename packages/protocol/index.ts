// Wire types shared by the CLI and backend. Types only: nothing here exists at runtime.

export type AgentId = "general" | "coding" | "emportal";

export interface ToolInfo {
  name: string;
  description: string;
  /** Write tools change something, so each call runs only after the employee approves it. */
  access: "read" | "write";
}

export interface AgentInfo {
  id: AgentId;
  name: string;
  description: string;
  /** False until the agent is built. Selecting it is refused by the backend. */
  available: boolean;
  tools: ToolInfo[];
}

export interface ModelInfo {
  id: string;
  name: string;
  /** Whether the model can call tools. An agent with tools needs a model that can. */
  tools: boolean;
}

export interface MeResponse {
  email: string;
  roles: string[];
  /** Every agent. Permissions apply per tool, not per agent. */
  agents: AgentInfo[];
  /** Only the models currently enabled on the backend. */
  models: ModelInfo[];
  defaultModel: string | null;
}

/** Send either message or approvals. */
export interface ChatRequest {
  agent: AgentId;
  model: string;
  /** The employee's next message. */
  message?: string;
  /** The employee's answer to every action in the last approval event, by action id. */
  approvals?: Record<string, boolean>;
  /** Omit to start a new conversation. Required with approvals. */
  conversationId?: string;
}

/** A change the agent wants to make. Nothing happens unless the employee approves it. */
export interface PendingAction {
  id: string;
  tool: string;
  /** Written by the backend from the checked input, never by the model. */
  description: string;
  input: unknown;
}

/** A stream ends with done, error, or approval. After approval, answer with a ChatRequest carrying approvals. */
export type ChatEvent =
  | { type: "start"; conversationId: string }
  | { type: "text"; text: string }
  | { type: "tool_start"; id: string; tool: string; description: string }
  | { type: "tool_end"; id: string; ok: boolean; error?: string }
  | { type: "approval"; actions: PendingAction[] }
  | { type: "done" }
  | { type: "error"; message: string };

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ConversationSummary {
  id: string;
  agent: AgentId;
  title: string;
  updatedAt: string;
}

export interface ConversationDetail extends ConversationSummary {
  messages: ChatMessage[];
}

export interface ApiError {
  error: string;
}
