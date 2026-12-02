import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { entraAuthenticate } from "../src/auth.ts";
import type { Db } from "../src/db.ts";
import { streamMock } from "../src/providers/mock.ts";
import { testDb } from "./helpers.ts";

// Real signature checks against locally generated keys, standing in for the tenant's published keys.
const tenant = "11111111-1111-1111-1111-111111111111";
const api = "22222222-2222-2222-2222-222222222222";
const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let sign: (claims: JWTPayload, options?: { key?: Key }) => Promise<string>;
let app: ReturnType<typeof buildApp>;
let wrongKey: Key;
let db: Db;
afterAll(() => db.close());

beforeAll(async () => {
  db = await testDb();
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  sign = (claims, { key = privateKey } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(key);
  wrongKey = other.privateKey;
  app = buildApp({
    authenticate: entraAuthenticate({ tenantId: tenant, audience: api, keys: createLocalJWKSet({ keys: [jwk] }) }),
    db,
    models: [{ id: "mock", name: "Mock", tools: false, stream: streamMock }],
  });
});

const now = () => Math.floor(Date.now() / 1000);
const valid = (overrides: JWTPayload = {}): JWTPayload => ({
  iss: issuer,
  aud: api,
  tid: tenant,
  oid: "33333333-3333-3333-3333-333333333333",
  scp: "access_as_user",
  acct: 0,
  preferred_username: "alice@edvenswa.com",
  roles: ["Engineer"],
  iat: now(),
  nbf: now(),
  exp: now() + 3600,
  ...overrides,
});

const me = (token?: string) =>
  app.inject({ url: "/v1/me", headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("Entra access tokens", () => {
  it("accepts a valid employee token and identifies the user by tid and oid", async () => {
    const response = await me(await sign(valid()));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ email: "alice@edvenswa.com", roles: ["Engineer"] });
  });

  it("rejects a missing or malformed Authorization header", async () => {
    expect((await me()).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/me", headers: { authorization: "Basic abc" } })).statusCode).toBe(401);
  });

  it.each([
    ["another audience", { aud: "44444444-4444-4444-4444-444444444444" }],
    ["another issuer", { iss: "https://login.microsoftonline.com/common/v2.0" }],
    ["a v1 issuer", { iss: `https://sts.windows.net/${tenant}/` }],
    ["another tenant id", { tid: "55555555-5555-5555-5555-555555555555" }],
    ["an expired token", { exp: now() - 3600, iat: now() - 7200, nbf: now() - 7200 }],
    ["a token not yet valid", { nbf: now() + 3600 }],
    ["no oid", { oid: undefined }],
  ])("returns 401 for %s", async (_name, overrides) => {
    expect((await me(await sign(valid(overrides)))).statusCode).toBe(401);
  });

  it("returns 401 for a token signed by an unknown key", async () => {
    expect((await me(await sign(valid(), { key: wrongKey }))).statusCode).toBe(401);
  });

  it("returns 401 for an unsigned token", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(valid())).toString("base64url");
    expect((await me(`${header}.${body}.`)).statusCode).toBe(401);
  });

  it.each([
    ["no delegated scope (app-only token)", { scp: undefined, roles: ["Engineer"] }, /doesn't grant access/],
    ["a different scope", { scp: "User.Read" }, /doesn't grant access/],
    ["a guest", { acct: 1 }, /Guest/],
    ["no acct claim", { acct: undefined }, /Guest/],
  ])("returns 403 for %s", async (_name, overrides, message) => {
    const response = await me(await sign(valid(overrides)));
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toMatch(message);
  });

  it("keeps conversations per oid, even when the email is shared", async () => {
    const chat = async (token: string, conversationId?: string) =>
      app.inject({
        method: "POST",
        url: "/v1/chat",
        headers: { authorization: `Bearer ${token}` },
        payload: { agent: "general", model: "mock", message: "hi", ...(conversationId ? { conversationId } : {}) },
      });
    const alice = await sign(valid());
    const first = (await chat(alice)).payload.split("\n\n")[0] ?? "";
    const { conversationId } = JSON.parse(first.replace("data: ", ""));

    const impostor = await sign(valid({ oid: "66666666-6666-6666-6666-666666666666" }));
    expect((await chat(impostor, conversationId)).statusCode).toBe(404);
    expect((await chat(alice, conversationId)).statusCode).toBe(200);
  });
});
