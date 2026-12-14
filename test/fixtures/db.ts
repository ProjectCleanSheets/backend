import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

// A real Postgres (PGlite, in memory) with every migration applied in order, for tests
// of the schema and of the SQL functions the backend calls.

const MIGRATIONS = join(__dirname, '..', '..', 'supabase', 'migrations');

export interface TestDb {
  pg: PGlite;
  rows<T>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T>(sql: string, params?: unknown[]): Promise<T>;
  refused(sql: string, params: unknown[], why: RegExp): Promise<void>;
  newUser(subject: string): Promise<string>;
}

export async function openTestDb(): Promise<TestDb> {
  const pg = new PGlite();
  // Supabase's roles, which the migrations grant to.
  await pg.exec('create role anon; create role authenticated; create role service_role;');
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    await pg.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  const rows = async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows;
  const one = async <T>(sql: string, params: unknown[] = []) => (await rows<T>(sql, params))[0];
  return {
    pg,
    rows,
    one,
    refused: async (sql, params, why) => {
      await assert.rejects(pg.query(sql, params), why);
    },
    newUser: async (subject) =>
      (await one<{ id: string }>(
        `insert into users (auth_provider, provider_subject) values ('test', $1) returning id`, [subject])).id,
  };
}
