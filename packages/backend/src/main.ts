import { buildApp } from "./app.ts";
import { createAuthenticate } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { type Db, migrate, openEmbedded, openPostgres } from "./db.ts";
import { loadModels } from "./models.ts";

let db: Db | undefined;
try {
  const config = loadConfig();
  db = config.databaseUrl ? await openPostgres(config.databaseUrl) : await openEmbedded();
  await migrate(db);
  const app = buildApp({
    authenticate: createAuthenticate(config.auth),
    db,
    models: loadModels(config),
    logger: { level: config.logLevel },
  });
  if (config.auth.type === "dev") {
    app.log.warn("Running in dev mode with a fake identity. Do not expose this server.");
  }
  if (!config.databaseUrl) {
    app.log.warn("No DATABASE_URL: using an in-memory database. Conversations are lost when the backend stops.");
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
      await app.close();
      await db?.close();
      process.exit(0);
    });
  }
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  await db?.close();
  process.exit(1);
}
