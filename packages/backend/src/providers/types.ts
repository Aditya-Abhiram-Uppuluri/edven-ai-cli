import type { ChatMessage } from "@edven-ai/protocol";

/** One entry of a conversation, as stored and as given to models. */
export type Entry =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[] }
  | ToolResult;

export interface ToolCall {
  /** Assigned by the backend, not the model. */
  id: string;
  name: string;
  /** JSON text, as the model wrote it. */
  input: string;
}

export interface ToolResult {
  role: "tool";
  callId: string;
  output: string;
  isError: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export interface StreamRequest {
  model: string;
  system: string;
  transcript: Entry[];
  /** Empty unless the agent has tools and the model can call them. */
  tools: ToolSpec[];
  signal: AbortSignal;
}

/** A tool the model asks to call. */
export interface ToolRequest {
  name: string;
  input: string;
}

/**
 * Yields response text as it arrives, then any tools the model asks to call.
 * Throws ProviderError for failures the user should read.
 */
export type StreamModel = (request: StreamRequest) => AsyncIterable<string | ToolRequest>;

/** Its message is safe to show to users. Any other error is logged and reported generically. */
export class ProviderError extends Error {}

/** The conversation's text, for models that don't call tools. */
export function textMessages(transcript: Entry[]): ChatMessage[] {
  return transcript.flatMap((entry) =>
    entry.role === "tool" || !entry.text ? [] : [{ role: entry.role, content: entry.text }],
  );
}
