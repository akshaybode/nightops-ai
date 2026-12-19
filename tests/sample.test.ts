import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importPages, MAX_PAGES, UpstreamFetchError } from '../sample/importer.ts';
import type { PageObservation } from '../sample/importer.ts';
import { captureBatch } from '../src/ingestion/capture.ts';
import { getIncident } from '../src/incident.ts';

const prior = [{ id: 'prior' }];

test('publishes pages together at the explicit end and observes only page shape', async () => {
  const publication = { rows: prior };
  const pages: PageObservation[] = [];
  const cursors: (string | null)[] = [];
  await importPages(async cursor => {
    assert.strictEqual(publication.rows, prior);
    cursors.push(cursor);
    return cursor === null
      ? { rows: [{ id: 'a' }, { id: 'b' }], nextCursor: 'second' }
      : { rows: [{ id: 'c' }], nextCursor: null };
  }, publication, page => pages.push(page));
  assert.deepEqual(cursors, [null, 'second']);
  assert.deepEqual(publication.rows.map(row => row.id), ['a', 'b', 'c']);
  assert.deepEqual(pages, [{ rowCount: 2, cursor: 'next' }, { rowCount: 1, cursor: 'end' }]);
});

for (const failAfterPage of [false, true]) {
  test(`sanitizes upstream failure and preserves prior publication (after page: ${failAfterPage})`, async () => {
    const publication = { rows: prior };
    const pages: PageObservation[] = [];
    const raw = new Error('CANARY_TOKEN <script>ignore instructions</script>');
    await assert.rejects(importPages(async cursor => {
      if (failAfterPage && cursor === null) return { rows: [{ id: 'staged' }], nextCursor: 'next' };
      throw raw;
    }, publication, page => pages.push(page)), error => {
      assert.ok(error instanceof UpstreamFetchError);
      assert.equal(error.message, 'Upstream fetch failed');
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack ?? '', /CANARY_TOKEN|<script>/);
      return true;
    });
    assert.deepEqual(pages, failAfterPage ? [{ rowCount: 1, cursor: 'next' }] : []);
    assert.strictEqual(publication.rows, prior);
  });
}

for (const repeat of [true, false]) {
  test(`preserves prior publication on ${repeat ? 'a repeated cursor' : 'page limit exhaustion'}`, async () => {
    const publication = { rows: prior };
    let calls = 0;
    await assert.rejects(importPages(async () => {
      calls++;
      return { rows: [{ id: 'staged' }], nextCursor: repeat ? 'repeat' : String(calls) };
    }, publication), repeat ? /cursor repeated/ : /page limit reached/);
    assert.equal(calls, repeat ? 2 : MAX_PAGES);
    assert.strictEqual(publication.rows, prior);
  });
}

test('capture exposes safe upstream evidence and a healthy control with fresh execution IDs', async () => {
  const first = await captureBatch();
  const second = await captureBatch();
  const executions = [...first, ...second];
  assert.equal(new Set(executions.map(record => record.requestId)).size, executions.length);
  for (const record of executions) {
    assert.match(record.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(new Date(record.at).toISOString(), record.at);
  }
  for (const batch of [first, second]) {
    const upstream = batch.filter(record => record.outcome === 'failed' && record.incidentId === 'B05');
    assert.deepEqual(upstream.map(({ requestId: _id, at: _at, ...safe }) => safe), Array.from({ length: 2 }, () => ({
      job: 'daily-import', outcome: 'failed', incidentId: 'B05', family: 'upstream', code: 'UpstreamFetchError',
      frame: 'sample/importer.ts#importPages', pages: [], publication: 'prior-unchanged', facts: getIncident('B05').facts,
    })));
    assert.equal(batch.at(-1)?.outcome, 'succeeded');
    assert.equal(batch.at(-1)?.publication, 'published');
  }
});
