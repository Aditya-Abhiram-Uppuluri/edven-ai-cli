import { isIP } from "node:net";

export interface Config {
  host: string;
  port: number;
  logLevel: string;
  auth:
    | { type: "entra"; tenantId: string; audience: string }
    | { type: "dev"; identity: { email: string; roles: string[] } };
  anthropicApiKey?: string;
  openaiApiKey?: string;
  mockModel: boolean;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/**
 * Fails closed: Microsoft Entra sign-in when ENTRA_TENANT_ID is set, otherwise the fake identity,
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
  if (env.ENTRA_TENANT_ID || env.ENTRA_API_CLIENT_ID) {
    const tenantId = env.ENTRA_TENANT_ID ?? "";
    const audience = env.ENTRA_API_CLIENT_ID ?? "";
    if (!GUID.test(tenantId) || !GUID.test(audience)) {
      throw new Error("ENTRA_TENANT_ID and ENTRA_API_CLIENT_ID must both be set to GUIDs.");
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
      "Set ENTRA_TENANT_ID and ENTRA_API_CLIENT_ID for Microsoft sign-in, or EDVEN_ENV=dev to run locally with a fake identity.",
    );
  }

  return {
    host,
    port,
    logLevel: env.LOG_LEVEL || "info",
    auth,
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    openaiApiKey: env.OPENAI_API_KEY || undefined,
    mockModel: dev,
  };
}
