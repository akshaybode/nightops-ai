import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importPages } from '../../sample/importer.ts';
import type { Page } from '../../sample/importer.ts';

async function importedIds(...pages: Page[]): Promise<string[]> {
  const publication = { rows: [{ id: 'prior' }] };
  const queue = [...pages];
  await importPages(async () => queue.shift() ?? null, publication);
  return publication.rows.map(row => row.id);
}

const first: Page = { rows: [{ id: 'a' }, { id: 'b' }], nextCursor: 'second' };
const final: Page = { rows: [{ id: 'c' }], nextCursor: null };

test('zero pages replace the prior batch with an empty batch', async () => {
  assert.deepEqual(await importedIds(), []);
});

test('one page with an explicit end publishes exactly its rows', async () => {
  assert.deepEqual(await importedIds(final), ['c']);
});

test('two pages with an explicit end publish every ID once in order', async () => {
  assert.deepEqual(await importedIds(first, final), ['a', 'b', 'c']);
});

test('two pages with an omitted final cursor publish every ID once in order', async () => {
  assert.deepEqual(await importedIds(first, { rows: [{ id: 'c' }] }), ['a', 'b', 'c']);
});
