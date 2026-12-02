import type { AgentId, AgentInfo } from "@edven-ai/protocol";
import { type Tool, toToolInfo } from "./tools.ts";

/**
 * Every signed-in employee can use every agent. What each employee may see or do is decided per tool,
 * on the backend, when the tool runs.
 */
export interface Agent extends Omit<AgentInfo, "tools"> {
  systemPrompt: string;
  tools: Tool[];
}

const BASE_PROMPT = "You are edven-ai, Edvenswa's internal AI assistant, used from a terminal.";

export const AGENTS: Record<AgentId, Agent> = {
  general: {
    id: "general",
    name: "General",
    description: "General chat and company knowledge",
    available: true,
    tools: [],
    systemPrompt: `${BASE_PROMPT} You don't have access to company documents yet. If asked about Edvenswa-specific information, say so instead of guessing.`,
  },
  coding: {
    id: "coding",
    name: "Coding",
    description: "GitHub code search, analysis, and reviews",
    available: false,
    tools: [],
    systemPrompt: BASE_PROMPT,
  },
  emportal: {
    id: "emportal",
    name: "EmPortal",
    description: "Read-only workforce queries",
    available: false,
    tools: [],
    systemPrompt: BASE_PROMPT,
  },
};

export function toAgentInfo({ id, name, description, available, tools }: Agent): AgentInfo {
  return { id, name, description, available, tools: tools.map(toToolInfo) };
}
