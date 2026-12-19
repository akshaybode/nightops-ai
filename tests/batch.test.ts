import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureBatch, type JobRecord } from '../src/ingestion/capture.ts';
import type { runBatch } from '../src/ingestion/pipeline.ts';
import { temporaryState } from './fixtures.ts';

const cli = fileURLToPath(new URL('../src/batch.ts', import.meta.url));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const statePath = (root: string, id: string) => join(root, id, 'state.json');
const saved = (root: string, id: string) => readFileSync(statePath(root, id), 'utf8');
const ledger = (text: string): { records: JobRecord[]; bindings: unknown[] } => JSON.parse(JSON.parse(text).payload);
const envelope = (value: unknown) => {
  const payload = JSON.stringify(value);
  return JSON.stringify({ payload, checksum: sha256(payload) });
};

function privateState(t: TestContext) {
  const previous = process.env.NIGHTOPS_STATE_DIR;
  try { return temporaryState(t); }
  finally {
    // The fixture registers cleanup; subprocesses get their own env, so restore it now.
    if (previous === undefined) delete process.env.NIGHTOPS_STATE_DIR;
    else process.env.NIGHTOPS_STATE_DIR = previous;
  }
}

type BatchReport = Awaited<ReturnType<typeof runBatch>>;
type BatchError = { ok: false; error: string };
type FixtureChild = { id: string; stdout: string };

function callBatch(root: string, status: 0 | 1, args: string[], fixtureChild?: FixtureChild) {
  // Labeled investigator dependency: only inspect of an explicitly seeded child
  // may return a fixture transcript. No actual investigator can start or resume.
  const preload = 'data:text/javascript,' + encodeURIComponent(`
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const fixture = ${JSON.stringify(fixtureChild ?? null)};
    const block = () => {
      process.stderr.write('unexpected batch test side effect\\n');
      throw new Error('batch test is offline');
    };
    globalThis.fetch = block;
    childProcess.spawnSync = (command, args, options) => {
      if (!fixture || command !== process.execPath || args?.length !== 3 ||
          !args[0].endsWith('/src/cli.ts') || args[1] !== 'inspect' || args[2] !== fixture.id ||
          options?.env?.NIGHTOPS_STATE_DIR !== ${JSON.stringify(join(root, 'batch'))}) return block();
      return { status: 0, stdout: fixture.stdout, stderr: '', signal: null };
    };
    syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, ['--no-warnings', '--import', preload, cli, ...args], {
    env: { NIGHTOPS_STATE_DIR: root }, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /unexpected batch test side effect/);
  assert.equal(result.status, status, result.stderr || result.stdout);
  const reply: BatchReport | BatchError = JSON.parse(result.stdout || result.stderr);
  assert.equal(reply.ok, status === 0);
  return reply;
}

function batch(root: string, status: 0 | 1, args: string[], fixtureChild?: FixtureChild) {
  const reply = callBatch(root, status, args, fixtureChild);
  assert.ok('incidents' in reply && Array.isArray(reply.incidents), 'expected a batch report');
  assert.equal(reply.command, args[0]);
  assert.equal(reply.id, args[1]);
  return reply;
}

function batchError(root: string, args: string[]) {
  const reply = callBatch(root, 1, args);
  assert.ok('error' in reply && typeof reply.error === 'string', 'expected a CLI error');
  return reply;
}

const upstream = (incidents: BatchReport['incidents']) => {
  const candidates = incidents.filter(incident => incident.incidentId === 'B05');
  assert.equal(candidates.length, 1);
  return candidates[0];
};

function assertAmbiguous(incident: ReturnType<typeof upstream>) {
  assert.deepEqual(incident.scope, { target: 'sample/importer.ts', editAllowed: false });
  assert.equal(incident.decision, 'human-escalation');
  assert.match(incident.missingFacts?.join(' ') ?? '', /status.*elapsed time/);
  assert.match(incident.action, /source owner/);
}

test('batch persists real executions; collect suppresses repeats and replay adds no occurrences', async t => {
  const root = privateState(t);
  const sample = await captureBatch();
  const count = sample.length;
  const failed = sample.filter(record => record.outcome === 'failed').length;
  const start = batch(root, 0, ['start', 'batch']);
  const original = saved(root, 'batch');
  const ids = new Set(ledger(original).records.map(record => record.requestId));
  assert.equal(ids.size, count);
  const first = upstream(start.incidents);
  assertAmbiguous(first);
  assert.deepEqual(first.signature, {
    frame: 'sample/importer.ts#importPages', family: 'upstream', code: 'UpstreamFetchError',
  });
  assert.deepEqual(first.investigation, { state: 'pending' });
  assert.equal(first.count, 2);
  assert.equal(first.suppressedAlerts, 1);
  assert.equal(new Set(first.occurrenceIds).size, 2);

  const inspect = batch(root, 0, ['inspect', 'batch']);
  assert.deepEqual(inspect.incidents, start.incidents);
  assert.deepEqual(inspect.metrics, { ...start.metrics, added: 0 });
  assert.equal(saved(root, 'batch'), original);
  const collect = batch(root, 0, ['collect', 'batch']);
  for (const [times, report] of [[1, start], [2, collect]] as const) {
    assert.deepEqual(report.metrics, {
      added: count, unique: count * times, healthy: (count - failed) * times,
      failed: failed * times, alerts: report.incidents.length,
      suppressedAlerts: failed * times - report.incidents.length, suppressedReplays: 0,
    });
  }
  const collected = batch(root, 0, ['inspect', 'batch']);
  assert.deepEqual(collected.metrics, { ...collect.metrics, added: 0 });
  assert.deepEqual(collected.incidents, collect.incidents);
  const snapshot = saved(root, 'batch');
  const allIds = new Set(ledger(snapshot).records.map(record => record.requestId));
  assert.equal(allIds.size, count * 2);
  assert.ok([...ids].every(id => allIds.has(id)));
  assert.deepEqual(collected.incidents.map(incident => incident.fingerprint).sort(),
    start.incidents.map(incident => incident.fingerprint).sort());
  const next = upstream(collected.incidents);
  assertAmbiguous(next);
  assert.equal(next.fingerprint, first.fingerprint);
  assert.equal(next.count, 4);
  assert.equal(next.suppressedAlerts, 3);
  assert.equal(new Set(next.occurrenceIds).size, 4);
  assert.ok(first.occurrenceIds.every(id => next.occurrenceIds.includes(id)));
  const replay = batch(root, 0, ['replay', 'batch']);
  assert.deepEqual(replay.metrics, { ...collected.metrics, suppressedReplays: count * 2 });
  assert.deepEqual(replay.incidents, collected.incidents);
  assert.equal(saved(root, 'batch'), snapshot);
  batchError(root, ['start', 'batch']);
  assert.equal(saved(root, 'batch'), snapshot);
});

test('batch rejects invalid IDs before creating state', t => {
  const root = privateState(t);
  for (const id of ['', `../${basename(root)}/escape`, 'a/b', 'a\\b', 'id\n', 'a'.repeat(65)]) {
    assert.match(batchError(root, ['start', id]).error, /^Usage:/);
  }
  assert.deepEqual(readdirSync(root), []);
});

test('batch rejects malformed and conflicting saved data without rewriting it', t => {
  const root = privateState(t);
  batch(root, 0, ['start', 'batch']);
  const original = saved(root, 'batch');
  const valid = ledger(original);
  const { records } = valid;
  const [first] = records;
  const conflict = { ...first, job: first.job === 'daily-import' ? 'reconcile-import' : 'daily-import' };
  for (const invalid of [
    '{broken-json',
    JSON.stringify({ ...JSON.parse(original), checksum: '0'.repeat(64) }),
    envelope({ ...valid, records: {} }),
    envelope({ ...valid, records: [...records, first] }),
    envelope({ ...valid, records: [...records, conflict] }),
    envelope({ ...valid, records: [{ ...records[0], note: 'synthetic-private-canary' }, ...records.slice(1)] }),
  ]) {
    writeFileSync(statePath(root, 'batch'), invalid);
    for (const command of ['inspect', 'collect']) {
      const reply = batchError(root, [command, 'batch']);
      assert.match(reply.error, /^Batch stopped;/);
      assert.doesNotMatch(JSON.stringify(reply), /synthetic-private-canary/);
      assert.equal(saved(root, 'batch'), invalid);
    }
  }
});

test('labeled terminal investigator fixture: B05 stays ambiguous and is not relaunched', async t => {
  const root = privateState(t);
  const group = upstream(batch(root, 0, ['start', 'batch']).incidents);
  const valid = ledger(saved(root, 'batch'));
  const childId = sha256(JSON.stringify(['nightops-batch-child', 1, 'batch', group.fingerprint]));
  const at = '2026-01-01T00:00:00.000Z';
  const event = { at, pid: 1, runId: childId, incidentId: 'B05' };
  const origin = JSON.stringify({ ...event, event: 'run_started' });
  const outcome = 'ambiguous_upstream';
  const transcript = `${origin}\n${JSON.stringify({ ...event, event: 'finished', outcome })}\n`;
  const dir = join(root, 'batch', childId);
  mkdirSync(dir, { mode: 0o700 });
  const timeline = join(dir, 'timeline.jsonl');
  writeFileSync(timeline, transcript, { mode: 0o600 });
  const receipt = { digest: sha256(transcript), outcome };
  const binding = { fingerprint: group.fingerprint, childId, incidentId: 'B05', intendedAt: at,
    started: sha256(origin), receipt, blocked: false };
  const fixture = { ...valid, records: valid.records.filter(record => group.occurrenceIds.includes(record.requestId)) };
  const seed = (value: unknown) => writeFileSync(statePath(root, 'batch'), envelope({ ...fixture, bindings: [value] }));
  const fixtureChild = { id: childId, stdout: transcript };
  seed(binding);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = batch(root, 0, ['investigate', 'batch'], fixtureChild);
    assert.deepEqual(result.metrics, {
      added: 0, unique: group.count, healthy: 0, failed: group.count, alerts: 1,
      suppressedAlerts: group.suppressedAlerts, suppressedReplays: 0,
    });
    const incident = upstream(result.incidents);
    assertAmbiguous(incident);
    assert.deepEqual(incident.investigation, { state: 'finished', outcome, childId });
    assert.deepEqual(ledger(saved(root, 'batch')).bindings, [binding]);
    assert.equal(readFileSync(timeline, 'utf8'), transcript);
  }
  seed({ ...binding, receipt: { ...receipt, outcome: 'supported_diagnosis' } });
  assert.match(batchError(root, ['inspect', 'batch']).error, /^Batch stopped;/);

  await t.test('a tampered child timeline fails safely without reinvestigation', () => {
    seed(binding);
    const snapshot = saved(root, 'batch');
    const tampered = transcript.replace('"pid":1', '"pid":2');
    assert.notEqual(tampered, transcript);
    writeFileSync(timeline, tampered);
    const result = batch(root, 1, ['investigate', 'batch'], fixtureChild);
    const incident = upstream(result.incidents);
    assertAmbiguous(incident);
    assert.deepEqual(incident.investigation, { state: 'failed', childId });
    assert.match(incident.investigationAction ?? '', /Do not recreate a missing child/);
    assert.equal(saved(root, 'batch'), snapshot);
    assert.equal(readFileSync(timeline, 'utf8'), tampered);
  });
});
