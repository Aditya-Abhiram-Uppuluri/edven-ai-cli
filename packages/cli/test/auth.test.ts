import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AccountInfo, AuthenticationResult } from "@azure/msal-node";
import { InteractionRequiredAuthError } from "@azure/msal-node";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient, BackendError } from "../src/api.ts";
import { EntraSignIn, entraSettings, type MsalClient, SignInError } from "../src/auth.ts";

describe("ApiClient with a token", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A backend that accepts only the "fresh" token. */
  async function backend(seen: string[]): Promise<string> {
    server = createServer((request, response) => {
      seen.push(request.headers.authorization ?? "");
      const ok = request.headers.authorization === "Bearer fresh";
      response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      response.end(JSON.stringify(ok ? { email: "a" } : { error: "Sign in required." }));
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("sends a bearer token, and renews it once when the backend rejects it", async () => {
    const seen: string[] = [];
    const refreshes: boolean[] = [];
    const api = new ApiClient(await backend(seen), async (forceRefresh) => {
      refreshes.push(forceRefresh);
      return forceRefresh ? "fresh" : "stale";
    });
    expect(await api.me()).toEqual({ email: "a" });
    expect(seen).toEqual(["Bearer stale", "Bearer fresh"]);
    expect(refreshes).toEqual([false, true]);
  });

  it("gives up after one renewal", async () => {
    const seen: string[] = [];
    const api = new ApiClient(await backend(seen), async () => "revoked");
    await expect(api.me()).rejects.toThrow(BackendError);
    expect(seen).toHaveLength(2);
  });

  it("sends no Authorization header without a token source", async () => {
    const seen: string[] = [];
    await expect(new ApiClient(await backend(seen)).me()).rejects.toThrow("Sign in required.");
    expect(seen).toEqual([""]);
  });
});

const account = (id: string) => ({ homeAccountId: id, username: `${id}@edvenswa.com` }) as AccountInfo;
const result = (token: string, who = account("a")) => ({ accessToken: token, account: who }) as AuthenticationResult;

/** Records calls in order, like MSAL's PublicClientApplication with an in-memory cache. */
function fakeMsal({ accounts = [] as AccountInfo[], silent = async () => result("cached") } = {}) {
  const calls: string[] = [];
  const client: MsalClient = {
    getAllAccounts: async () => [...accounts],
    acquireTokenSilent: async (request) => {
      calls.push(`silent${request.forceRefresh ? ":force" : ""}`);
      return silent();
    },
    acquireTokenInteractive: async (request) => {
      calls.push(`interactive${request.prompt ? `:${request.prompt}` : ""}`);
      await request.openBrowser("https://login.microsoftonline.com/authorize");
      const who = account("b");
      if (!accounts.some(({ homeAccountId }) => homeAccountId === "b")) accounts.push(who);
      return result("interactive", who);
    },
    signOut: async ({ account: gone }) => {
      calls.push(`signOut:${gone.homeAccountId}`);
      accounts = accounts.filter(({ homeAccountId }) => homeAccountId !== gone.homeAccountId);
    },
  };
  return { client, calls, accounts: () => accounts };
}

const quiet = () => {};
const noBrowser = () => {};

describe("EntraSignIn", () => {
  it("uses the cached account silently, without opening a browser", async () => {
    const msal = fakeMsal({ accounts: [account("a")] });
    expect(await new EntraSignIn(msal.client, "scope", quiet, noBrowser).token()).toBe("cached");
    expect(msal.calls).toEqual(["silent"]);
  });

  it("passes forceRefresh through to MSAL", async () => {
    const msal = fakeMsal({ accounts: [account("a")] });
    await new EntraSignIn(msal.client, "scope", quiet, noBrowser).token(true);
    expect(msal.calls).toEqual(["silent:force"]);
  });

  it("signs in interactively when nobody is cached, and prints the sign-in URL as a fallback", async () => {
    const msal = fakeMsal();
    const lines: string[] = [];
    const opened: string[] = [];
    const token = await new EntraSignIn(msal.client, "scope", (line) => lines.push(line), (url) => opened.push(url)).token();
    expect(token).toBe("interactive");
    expect(opened).toEqual(["https://login.microsoftonline.com/authorize"]);
    expect(lines.join("\n")).toContain("https://login.microsoftonline.com/authorize");
  });

  it("signs in interactively only when MSAL says interaction is required", async () => {
    const msal = fakeMsal({
      accounts: [account("a")],
      silent: async () => {
        throw new InteractionRequiredAuthError("interaction_required", "test");
      },
    });
    expect(await new EntraSignIn(msal.client, "scope", quiet, noBrowser).token()).toBe("interactive");
    expect(msal.calls).toEqual(["silent", "interactive"]);
  });

  it("doesn't hide other silent failures behind a browser prompt", async () => {
    const msal = fakeMsal({
      accounts: [account("a")],
      silent: async () => {
        throw new Error("network down");
      },
    });
    await expect(new EntraSignIn(msal.client, "scope", quiet, noBrowser).token()).rejects.toThrow("network down");
    expect(msal.calls).toEqual(["silent"]);
  });

  it("reports interactive failures with Microsoft's error code", async () => {
    const msal = fakeMsal();
    msal.client.acquireTokenInteractive = async () => {
      throw new Error("AADSTS50105: The signed in user is not assigned to a role for the application.\nTrace ID: x");
    };
    const signIn = new EntraSignIn(msal.client, "scope", quiet, noBrowser);
    await expect(signIn.token()).rejects.toThrow(SignInError);
    await expect(signIn.token()).rejects.toThrow(/^Microsoft sign-in failed: AADSTS50105[^\n]*$/);
  });

  it("switches accounts with an account picker and forgets the previous account", async () => {
    const msal = fakeMsal({ accounts: [account("a")] });
    await new EntraSignIn(msal.client, "scope", quiet, noBrowser).switchAccount();
    expect(msal.calls).toEqual(["interactive:select_account", "signOut:a"]);
    expect(msal.accounts().map(({ homeAccountId }) => homeAccountId)).toEqual(["b"]);
  });

  it("signs every cached account out", async () => {
    const msal = fakeMsal({ accounts: [account("a"), account("b")] });
    await new EntraSignIn(msal.client, "scope", quiet, noBrowser).signOut();
    expect(msal.accounts()).toEqual([]);
  });
});

describe("entraSettings", () => {
  it("is off without a CLI client id", () => {
    expect(entraSettings({})).toBeUndefined();
  });

  it("requires the tenant and API scope with it", () => {
    expect(() => entraSettings({ EDVEN_CLI_CLIENT_ID: "c" })).toThrow(SignInError);
    expect(
      entraSettings({ EDVEN_CLI_CLIENT_ID: "c", EDVEN_ENTRA_TENANT_ID: "t", EDVEN_API_SCOPE: "api://x/access_as_user" }),
    ).toEqual({ clientId: "c", tenantId: "t", scope: "api://x/access_as_user" });
  });
});
