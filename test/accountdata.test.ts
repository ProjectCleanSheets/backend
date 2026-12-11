import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { OWNED_ROWS } from '../lib/accountdata';

// Account deletion and the test profile reset must wipe every table a migration
// creates; a new table that is missing here would outlive its user.
test('every table the migrations create is wiped with its user', () => {
  const dir = join(__dirname, '..', 'supabase', 'migrations');
  const created = new Set<string>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql'))) {
    for (const m of readFileSync(join(dir, file), 'utf8').matchAll(/create table (?:if not exists )?(?:public\.)?(\w+)/gi)) {
      created.add(m[1]);
    }
  }
  assert.ok(created.size > 0);
  assert.deepEqual([...created].sort(), OWNED_ROWS.map((r) => r.table).sort());
});

test('the users row is wiped last, after the rows that point at it', () => {
  assert.equal(OWNED_ROWS[OWNED_ROWS.length - 1].table, 'users');
});
