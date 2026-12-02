import { randomUUID } from "node:crypto";
import type { User } from "../src/auth.ts";
import { type Db, migrate, openEmbedded } from "../src/db.ts";

/** A migrated in-memory Postgres. Share one per test file: each takes about half a second to start. */
export async function testDb(): Promise<Db> {
  const db = await openEmbedded();
  await migrate(db);
  return db;
}

/** A user no other test has seen, so tests sharing a database stay independent. */
export function newEmployee(roles: string[] = []): User {
  const id = `t:${randomUUID()}`;
  return { id, email: `${id.slice(2, 10)}@edvenswa.local`, roles };
}
