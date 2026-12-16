import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

// The app generates its client from this file at build time, and the generator
// refuses a document whose operations name a security scheme that isn't declared.
describe('openapi.json', () => {
  const doc = JSON.parse(readFileSync(join(__dirname, '../openapi.json'), 'utf8'));
  const schemes = new Set(Object.keys(doc.components?.securitySchemes ?? {}));

  test('every security requirement names a declared scheme', () => {
    const requirements: [string, Record<string, unknown>[]][] = [['(top level)', doc.security ?? []]];
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, { security?: Record<string, unknown>[] }>>)) {
      for (const [method, op] of Object.entries(item)) {
        if (op && typeof op === 'object' && op.security) requirements.push([`${method} ${path}`, op.security]);
      }
    }
    for (const [where, list] of requirements) {
      for (const requirement of list) {
        for (const name of Object.keys(requirement)) assert.ok(schemes.has(name), `${where} names "${name}"`);
      }
    }
  });
});
