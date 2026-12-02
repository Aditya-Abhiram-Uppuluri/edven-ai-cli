import OpenAI from "openai";
import { ProviderError, type StreamModel, textMessages } from "./types.ts";

/** Text only for now: tool calling isn't built for GPT yet. */
export function createOpenAIProvider(apiKey: string): StreamModel {
  const client = new OpenAI({ apiKey });

  return async function* ({ model, system, transcript, signal }) {
    const stream = await client.responses.create(
      { model, instructions: system, input: textMessages(transcript), stream: true },
      { signal },
    );

    for await (const event of stream) {
      if (event.type === "response.output_text.delta") {
        yield event.delta;
      } else if (event.type === "response.refusal.done") {
        throw new ProviderError("The model declined this request.");
      } else if (event.type === "response.incomplete") {
        throw new ProviderError("The response was cut off before it finished.");
      } else if (event.type === "response.failed" || event.type === "error") {
        throw new Error(`OpenAI stream failed: ${event.type}`);
      }
    }
  };
}
