import type { ModelInfo } from "@edven-ai/protocol";
import type { Config } from "./config.ts";
import { createAnthropicProvider } from "./providers/anthropic.ts";
import { streamMock } from "./providers/mock.ts";
import { createOpenAIProvider } from "./providers/openai.ts";
import { createOpenAICompatibleProvider } from "./providers/openai-compatible.ts";
import type { StreamModel } from "./providers/types.ts";

export interface Model extends ModelInfo {
  stream: StreamModel;
}

/** The server-side allowlist. The first entry is the default. Clients can't request anything else. */
export function loadModels(config: Config): Model[] {
  const models: Model[] = [];
  if (config.anthropicApiKey) {
    const stream = createAnthropicProvider(config.anthropicApiKey);
    models.push(
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tools: false, stream },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", tools: false, stream },
    );
  }
  if (config.openaiApiKey) {
    const stream = createOpenAIProvider(config.openaiApiKey);
    models.push({ id: "gpt-5.3-chat-latest", name: "GPT-5.3", tools: false, stream });
  }
  if (config.ollama) {
    const stream = createOpenAICompatibleProvider(`${config.ollama.url}/v1`);
    for (const id of config.ollama.models) models.push({ id, name: `${id} (Ollama)`, tools: true, stream });
  }
  if (config.mockModel) {
    models.push({ id: "mock", name: "Mock (dev only)", tools: false, stream: streamMock });
  }
  return models;
}
