import { Ajv, type ValidateFunction } from "ajv";
import type { ToolInfo } from "@edven-ai/protocol";
import type { User } from "./auth.ts";

export interface ToolContext {
  user: User;
  signal: AbortSignal;
}

/**
 * Something an agent can do. The backend checks the input against the schema and asks authorize before
 * every call, and runs a write tool only after the employee approves that exact call.
 */
export interface Tool<Input = Record<string, unknown>> {
  name: string;
  /** Tells the model when and how to use the tool. */
  description: string;
  /** JSON Schema for the input: sent to the model, and checked before every call. */
  inputSchema: object;
  access: ToolInfo["access"];
  /** What this call does, in words the employee can check before approving it. */
  describe(input: Input): string;
  /**
   * Per-tool authorization. Throw ToolDenied if this employee may not make this call.
   * Checked before a write is offered for approval, and again before it runs.
   */
  authorize?(input: Input, context: ToolContext): Promise<void>;
  /** Returns text for the model. Throw ToolError for failures the employee and the model may read. */
  run(input: Input, context: ToolContext): Promise<string>;
}

/** Its message is safe to show to the employee and the model. */
export class ToolError extends Error {}

/** This employee may not make this call. */
export class ToolDenied extends ToolError {}

export function toToolInfo({ name, description, access }: Tool): ToolInfo {
  return { name, description, access };
}

const ajv = new Ajv({ allErrors: true });
const validators = new WeakMap<Tool, ValidateFunction>();

/** Parses and checks the model's input. Throws ToolError saying what is wrong, so the model can correct it. */
export function parseInput(tool: Tool, json: string): Record<string, unknown> {
  let input: unknown;
  try {
    input = JSON.parse(json || "{}");
  } catch {
    throw new ToolError("The input isn't valid JSON.");
  }
  let validate = validators.get(tool);
  if (!validate) {
    validate = ajv.compile(tool.inputSchema);
    validators.set(tool, validate);
  }
  if (!validate(input)) {
    throw new ToolError(`Invalid input: ${ajv.errorsText(validate.errors, { dataVar: "input" })}.`);
  }
  return input as Record<string, unknown>;
}
