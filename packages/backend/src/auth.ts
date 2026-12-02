import type { FastifyRequest } from "fastify";
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Config } from "./config.ts";

export interface User {
  /** Stable employee id: `${tid}:${oid}`. Email can change; this can't. */
  id: string;
  email: string;
  roles: string[];
}

/** A valid sign-in that isn't allowed to use edven-ai. Its message is shown to the user with a 403. */
export class AccessDenied extends Error {}

/**
 * Runs before every /v1 route. Returns null to reject with a 401, or throws AccessDenied for a 403.
 */
export type Authenticate = (request: FastifyRequest) => Promise<User | null>;

export function devAuthenticate(identity: { email: string; roles: string[] }): Authenticate {
  const user: User = { id: `dev:${identity.email}`, ...identity };
  return async () => user;
}

export const API_SCOPE = "access_as_user";

export interface EntraOptions {
  tenantId: string;
  /** The edven-ai-api app registration's client id: the `aud` of its v2 access tokens. */
  audience: string;
  /** Signing keys. Defaults to the tenant's published keys; tests pass local ones. */
  keys?: JWTVerifyGetKey;
}

/** Validates Microsoft Entra v2 access tokens issued to edven-ai-api for its access_as_user scope. */
export function entraAuthenticate({ tenantId, audience, keys }: EntraOptions): Authenticate {
  const getKey =
    keys ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`));
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;

  return async (request) => {
    const match = /^Bearer ([\w.-]+)$/.exec(request.headers.authorization ?? "");
    if (!match?.[1]) return null;

    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(match[1], getKey, {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "tid", "oid"],
      }));
    } catch (error) {
      request.log.info({ reason: (error as Error).name }, "rejected access token");
      return null;
    }

    if (claims.tid !== tenantId || typeof claims.oid !== "string") return null;

    // Delegated user tokens carry scp; app-only tokens don't, and must never act as an employee.
    const scopes = typeof claims.scp === "string" ? claims.scp.split(" ") : [];
    if (!scopes.includes(API_SCOPE)) {
      throw new AccessDenied("Your sign-in doesn't grant access to edven-ai. Sign in again.");
    }

    // acct is an optional claim on edven-ai-api tokens: 0 for members, 1 for guests. Missing fails closed.
    if (claims.acct !== 0) {
      if (claims.acct === undefined) {
        request.log.error("access token has no acct claim: add it as an optional claim on edven-ai-api");
      }
      throw new AccessDenied("Guest accounts can't use edven-ai.");
    }

    const email = [claims.preferred_username, claims.email, claims.upn].find(
      (value): value is string => typeof value === "string",
    );
    return {
      id: `${claims.tid}:${claims.oid}`,
      email: email ?? claims.oid,
      roles: Array.isArray(claims.roles) ? claims.roles.filter((role) => typeof role === "string") : [],
    };
  };
}

export function createAuthenticate(auth: Config["auth"]): Authenticate {
  return auth.type === "entra" ? entraAuthenticate(auth) : devAuthenticate(auth.identity);
}
