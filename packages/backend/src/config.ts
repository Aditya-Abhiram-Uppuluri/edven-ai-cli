import { isIP } from "node:net";

export interface Config {
  host: string;
  port: number;
  logLevel: string;
  auth:
    | { type: "entra"; tenantId: string; audience: string }
    | { type: "dev"; identity: { email: string; roles: string[] } };
  /** Unset only in dev mode, which then uses an in-memory embedded database. */
  databaseUrl?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  /** Open models served by Ollama, which can call tools. */
  ollama?: { url: string; models: string[] };
  mockModel: boolean;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/**
 * Fails closed: Microsoft Entra sign-in when EDVEN_ENTRA_TENANT_ID is set, otherwise the fake identity,
 * which only ever runs in explicit dev mode on loopback.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dev = env.EDVEN_ENV === "dev";
  const host = env.HOST || "127.0.0.1";
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  let auth: Config["auth"];
  if (env.EDVEN_ENTRA_TENANT_ID || env.EDVEN_API_CLIENT_ID) {
    const tenantId = env.EDVEN_ENTRA_TENANT_ID ?? "";
    const audience = env.EDVEN_API_CLIENT_ID ?? "";
    if (!GUID.test(tenantId) || !GUID.test(audience)) {
      throw new Error("EDVEN_ENTRA_TENANT_ID and EDVEN_API_CLIENT_ID must both be set to GUIDs.");
    }
    auth = { type: "entra", tenantId, audience };
  } else if (dev) {
    if (!isLoopback(host)) {
      throw new Error(`EDVEN_ENV=dev must bind to localhost, not ${host}: dev mode has no real authentication.`);
    }
    auth = {
      type: "dev",
      identity: {
        email: env.EDVEN_DEV_EMAIL || "dev@edvenswa.local",
        roles: (env.EDVEN_DEV_ROLES ?? "Engineer,Manager")
          .split(",")
          .map((role) => role.trim())
          .filter(Boolean),
      },
    };
  } else {
    throw new Error(
      "Set EDVEN_ENTRA_TENANT_ID and EDVEN_API_CLIENT_ID for Microsoft sign-in, or EDVEN_ENV=dev to run locally with a fake identity.",
    );
  }

  const ollamaModels = (env.OLLAMA_MODELS ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const ollamaUrl = env.OLLAMA_URL || "http://127.0.0.1:11434";
  if (ollamaModels.length > 0 && !URL.canParse(ollamaUrl)) {
    throw new Error(`Invalid OLLAMA_URL: ${ollamaUrl}`);
  }

  const databaseUrl = env.DATABASE_URL || undefined;
  if (!databaseUrl && !dev) {
    throw new Error("Set DATABASE_URL to the Postgres database, e.g. postgres://localhost/edven_ai.");
  }

  return {
    host,
    port,
    logLevel: env.LOG_LEVEL || "info",
    auth,
    ...(databaseUrl ? { databaseUrl } : {}),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    openaiApiKey: env.OPENAI_API_KEY || undefined,
    ...(ollamaModels.length > 0 ? { ollama: { url: ollamaUrl.replace(/\/+$/, ""), models: ollamaModels } } : {}),
    mockModel: dev,
  };
}
