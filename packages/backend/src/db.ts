import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export interface Queryable {
  /** One statement, with $1-style parameters. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Runs fn in one transaction: committed if it resolves, rolled back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A Postgres server, e.g. postgres://localhost/edven_ai. */
export async function openPostgres(connectionString: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString, max: 10 });
  await pool.query("select 1"); // Fail at startup, not on the first request.
  const query = async <T>(client: pg.Pool | pg.PoolClient, sql: string, params?: unknown[]) =>
    (await client.query(sql, params)).rows as T[];
  return {
    query: (sql, params) => query(pool, sql, params),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn({ query: (sql, params) => query(client, sql, params) });
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Postgres compiled to WebAssembly, in this process and in memory: for tests and dev mode only. */
export async function openEmbedded(): Promise<Db> {
  const db = await PGlite.create();
  return {
    query: async (sql, params) => (await db.query(sql, params)).rows as never[],
    transaction: (fn) => db.transaction((tx) => fn({ query: async (sql, params) => (await tx.query(sql, params)).rows as never[] })),
    close: () => db.close(),
  };
}

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/**
 * Applies migrations/*.sql in name order, each at most once, in one transaction.
 * The advisory lock stops two backends starting together from both applying them.
 */
export async function migrate(db: Db): Promise<void> {
  const files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
  await db.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock(5727968)");
    await tx.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const applied = new Set(
      (await tx.query<{ name: string }>("select name from schema_migrations")).map(({ name }) => name),
    );
    for (const name of files.filter((file) => !applied.has(file))) {
      const sql = await readFile(new URL(name, MIGRATIONS), "utf8");
      // One statement per query, so the same runner works on both drivers.
      for (const statement of sql.split(/;\s*$/m).map((part) => part.trim()).filter(Boolean)) {
        await tx.query(statement);
      }
      await tx.query("insert into schema_migrations (name) values ($1)", [name]);
    }
  });
}
