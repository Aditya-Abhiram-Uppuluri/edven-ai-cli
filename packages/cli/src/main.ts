#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BackendError } from "./api.ts";
import { createEntraSignIn, entraSettings, SignInError } from "./auth.ts";
import { runRepl } from "./repl.ts";

const USAGE = `Usage: edven-ai [options]

Options:
  --version   Print the version
  --help      Print this help

Environment:
  EDVEN_API_URL           Backend URL (default: http://127.0.0.1:8787)
  EDVEN_ENTRA_TENANT_ID   Microsoft Entra tenant id
  EDVEN_CLI_CLIENT_ID     edven-ai-cli app registration id (enables Microsoft sign-in)
  EDVEN_API_SCOPE         edven-ai-api delegated scope, e.g. api://<api-client-id>/access_as_user
`;

try {
  const { values } = parseArgs({
    options: { version: { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) {
    process.stdout.write(USAGE);
  } else if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
  } else {
    const settings = entraSettings();
    const print = (line: string) => process.stdout.write(`${line}\n`);
    const signIn = settings && (await createEntraSignIn(settings, print));
    await runRepl(process.env.EDVEN_API_URL || "http://127.0.0.1:8787", signIn);
  }
} catch (error) {
  if (error instanceof BackendError || error instanceof SignInError || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
    console.error((error as Error).message);
    process.exit(1);
  }
  throw error;
}
