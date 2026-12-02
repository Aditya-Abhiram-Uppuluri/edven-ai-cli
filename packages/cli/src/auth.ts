import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AccountInfo,
  type AuthenticationResult,
  InteractionRequiredAuthError,
  PublicClientApplication,
} from "@azure/msal-node";
import { DataProtectionScope, PersistenceCachePlugin, PersistenceCreator } from "@azure/msal-node-extensions";

/** Its message is safe to show to the user. */
export class SignInError extends Error {}

export interface EntraSettings {
  tenantId: string;
  /** The edven-ai-cli app registration (public client; no secret). */
  clientId: string;
  /** The edven-ai-api delegated scope, e.g. api://<api-client-id>/access_as_user. */
  scope: string;
}

/** Microsoft sign-in is on when EDVEN_CLI_CLIENT_ID is set. Otherwise the CLI talks to a dev backend without a token. */
export function entraSettings(env: NodeJS.ProcessEnv = process.env): EntraSettings | undefined {
  if (!env.EDVEN_CLI_CLIENT_ID) return undefined;
  const { EDVEN_ENTRA_TENANT_ID: tenantId, EDVEN_CLI_CLIENT_ID: clientId, EDVEN_API_SCOPE: scope } = env;
  if (!tenantId || !scope) {
    throw new SignInError("Set EDVEN_ENTRA_TENANT_ID and EDVEN_API_SCOPE along with EDVEN_CLI_CLIENT_ID.");
  }
  return { tenantId, clientId, scope };
}

/** The parts of MSAL's PublicClientApplication this module uses, so tests can stand in for it. */
export type MsalClient = Pick<
  PublicClientApplication,
  "getAllAccounts" | "acquireTokenSilent" | "acquireTokenInteractive" | "signOut"
>;

export class EntraSignIn {
  #client: MsalClient;
  #scopes: string[];
  #print: (line: string) => void;
  #openBrowser: (url: string) => void;

  constructor(client: MsalClient, scope: string, print: (line: string) => void, openBrowser = openInBrowser) {
    this.#client = client;
    this.#scopes = [scope];
    this.#print = print;
    this.#openBrowser = openBrowser;
  }

  /** An access token for the backend: from the cache, silently renewed, or by signing in only when required. */
  async token(forceRefresh = false): Promise<string> {
    const [account] = await this.#client.getAllAccounts();
    if (account) {
      try {
        const result = await this.#client.acquireTokenSilent({ account, scopes: this.#scopes, forceRefresh });
        return result.accessToken;
      } catch (error) {
        if (!(error instanceof InteractionRequiredAuthError)) throw error;
      }
    }
    return (await this.#interactive()).accessToken;
  }

  /** Signs in again, letting the user pick an account, and forgets any other cached account. */
  async switchAccount(): Promise<void> {
    const result = await this.#interactive("select_account");
    for (const account of await this.#client.getAllAccounts()) {
      if (account.homeAccountId !== result.account?.homeAccountId) await this.#forget(account);
    }
  }

  /** Removes every cached account and token from this machine. */
  async signOut(): Promise<void> {
    for (const account of await this.#client.getAllAccounts()) await this.#forget(account);
  }

  #forget(account: AccountInfo): Promise<void> {
    return this.#client.signOut({ account });
  }

  async #interactive(prompt?: string): Promise<AuthenticationResult> {
    this.#print("Opening your browser to sign in with your Edvenswa Microsoft account...");
    try {
      return await this.#client.acquireTokenInteractive({
        scopes: this.#scopes,
        ...(prompt ? { prompt } : {}),
        openBrowser: async (url) => {
          this.#print(`If your browser didn't open, visit:\n${url}`);
          this.#openBrowser(url);
        },
        successTemplate: "Signed in to edven-ai. You can close this tab and return to your terminal.",
        errorTemplate: "edven-ai sign-in failed. Return to your terminal for details.",
      });
    } catch (error) {
      // MSAL messages carry the AADSTS code (e.g. AADSTS50105: not assigned to the app), which is what users and IT need.
      throw new SignInError(`Microsoft sign-in failed: ${(error as Error).message.split("\n")[0]}`);
    }
  }
}

/** A sign-in whose tokens persist in the OS credential store (Keychain, DPAPI, or libsecret), never in plain text. */
export async function createEntraSignIn(settings: EntraSettings, print: (line: string) => void): Promise<EntraSignIn> {
  const directory = join(homedir(), ".edven-ai");
  let cachePlugin: PersistenceCachePlugin;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const persistence = await PersistenceCreator.createPersistence({
      cachePath: join(directory, "msal-cache.json"),
      dataProtectionScope: DataProtectionScope.CurrentUser,
      serviceName: "edven-ai",
      accountName: "msal-token-cache",
      usePlaintextFileOnLinux: false,
    });
    cachePlugin = new PersistenceCachePlugin(persistence);
  } catch (error) {
    throw new SignInError(
      `Can't use this computer's secure credential store to keep you signed in: ${(error as Error).message}`,
    );
  }
  const client = new PublicClientApplication({
    auth: {
      clientId: settings.clientId,
      authority: `https://login.microsoftonline.com/${settings.tenantId}`,
    },
    cache: { cachePlugin },
  });
  return new EntraSignIn(client, settings.scope, print);
}

function openInBrowser(url: string): void {
  if (!url.startsWith("https://")) return;
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {}); // The printed URL is the fallback.
  child.unref();
}
