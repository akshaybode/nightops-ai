import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getIncident } from '../src/incident.ts';
import { groupBatch } from '../src/ingestion/sentinel.ts';
import { parseEditorResult, type EditorMode } from '../src/repair/editor.ts';
import { RepairError, repairAttemptId, runRepair } from '../src/repair/pipeline.ts';
import { temporaryState } from './fixtures.ts';

const at = '2026-01-01T00:00:00.000Z';
const stamp = { at, pid: 1 };
const batchId = 'repair-batch';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

// Model a prior capture independently of the importer in the current snapshot.
const records = [{
  at, job: 'daily-import', requestId: '00000000-0000-4000-8000-000000000001',
  outcome: 'failed', publication: 'prior-unchanged', incidentId: 'B01',
  frame: 'sample/importer.ts#importPages', family: 'pagination', code: 'TypeError',
  pages: [{ rowCount: 2, cursor: 'next' }, { rowCount: 1, cursor: 'missing' }],
  facts: getIncident('B01').facts,
}];
const { fingerprint } = groupBatch(records).groups[0];
const childId = sha(JSON.stringify(['nightops-batch-child', 1, batchId, fingerprint]));
const attemptId = repairAttemptId(batchId, 'B01');

function save(dir: string, value: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(value);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ payload, checksum: sha(payload) }), { mode: 0o600 });
}

function offline(t: TestContext, root: string, transcript?: string, expectedInspects = 0) {
  const blocked = () => { throw new Error('unexpected offline repair test side effect'); };
  const exec = t.mock.method(childProcess, 'execFileSync', blocked);
  const spawn = t.mock.method(childProcess, 'spawn', blocked);
  const fetch = t.mock.method(globalThis, 'fetch', blocked);
  const inspect = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (!transcript || command !== process.execPath || options?.env?.NIGHTOPS_STATE_DIR !== join(root, batchId) ||
        !Array.isArray(args) || args.length !== 3 || args[0] !== cli || args[1] !== 'inspect' || args[2] !== childId) {
      return blocked();
    }
    return { pid: 1, output: [null, transcript, ''], status: 0, signal: null, stdout: transcript, stderr: '' };
  });
  syncBuiltinESMExports();
  t.after(() => {
    try {
      for (const method of [exec, spawn, fetch]) assert.equal(method.mock.callCount(), 0);
      assert.equal(inspect.mock.callCount(), expectedInspects);
      assert.ok(inspect.mock.calls.every(call => !call.error));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

function seedBatch(root: string, outcome?: 'unsupported_evidence' | 'supported_diagnosis') {
  const dir = join(root, batchId);
  const bindings = [];
  let transcript: string | undefined;
  if (outcome) {
    const event = { ...stamp, runId: childId, incidentId: 'B01' };
    const origin = JSON.stringify({ ...event, event: 'run_started' });
    transcript = `${origin}\n${JSON.stringify({ ...event, event: 'finished', outcome })}\n`;
    const child = join(dir, childId);
    mkdirSync(child, { recursive: true, mode: 0o700 });
    writeFileSync(join(child, 'timeline.jsonl'), transcript, { mode: 0o600 });
    bindings.push({ fingerprint, childId, incidentId: 'B01', intendedAt: at, started: sha(origin),
      receipt: { digest: sha(transcript), outcome }, blocked: false });
  }
  save(dir, { schema: 1, kind: 'batch', id: batchId, records, bindings });
  return transcript;
}

function refusal(stage: string, code: string) {
  return (error: unknown) => error instanceof RepairError && error.stage === stage && error.code === code;
}

test('repair refuses B05 and invalid IDs before creating state or running an editor', async t => {
  const root = temporaryState(t);
  offline(t, root);
  await assert.rejects(runRepair('start', batchId, 'B05'), refusal('evidence', 'repair_scope_refused'));
  for (const id of ['', '../escape', 'bad/id', 'id\n', 'a'.repeat(65)]) {
    await assert.rejects(runRepair('start', id, 'B01'), refusal('input', 'invalid_usage'));
  }
  assert.deepEqual(readdirSync(root), []);
});

for (const outcome of [undefined, 'unsupported_evidence'] as const) {
  test(`repair refuses ${outcome ?? 'uninvestigated'} B01 evidence without creating an attempt`, async t => {
    const root = temporaryState(t);
    offline(t, root, seedBatch(root, outcome), outcome ? 1 : 0);
    const before = readFileSync(join(root, batchId, 'state.json'));
    await assert.rejects(runRepair('start', batchId, 'B01'), refusal('evidence', 'unsupported_repair_evidence'));
    assert.deepEqual(readdirSync(root), [batchId]);
    assert.deepEqual(readFileSync(join(root, batchId, 'state.json')), before);
  });
}

function editorReceipt(mode: EditorMode) {
  const calls = mode === 'ask' ? 0 : 1;
  return parseEditorResult({ status: 'succeeded', timedOut: false, cancelled: false, exitCode: 0,
    stdout: JSON.stringify({ session_id: 'sess_a1b2', exit_code: 0, final_text: 'NIGHTOPS_READY',
      outcome: { status: 'completed' }, approval_bypass: false, sandbox_degraded: false,
      permissions: { mode: 'fail-on-ask', denied: 0 }, tools: { calls, successes: calls, errors: 0, denials: 0 },
      usage: { turn: { input_tokens: 12, output_tokens: 4, estimated_usd_micros: 8, subscription_covered_usd_micros: 8 } },
    }),
  }, mode);
}

function checkpointState() {
  const base = { baseSha: 'a'.repeat(40), sourceSha: sha('original'), oracleSha: sha('oracle') };
  const red = { stage: 'red', status: 'expected-failure', files: 1, tests: 4, suites: 0,
    pass: 3, fail: 1, cancelled: 0, skipped: 0, todo: 0, durationMs: 25,
    oracleDigest: sha(`tests/regression/pagination.test.ts\0${base.oracleSha}\n`) };
  const state = { schema: 1, kind: 'repair', attemptId, batchId, incidentId: 'B01',
    proof: { fingerprint, childId }, started: stamp, failure: null,
    entries: [
      ['prepare', base], ['red', red], ['ask_intent', null], ['ask_receipt', editorReceipt('ask')],
      ['ask_checked', { sourceSha: base.sourceSha }], ['build_intent', null],
      ['build_receipt', editorReceipt('build')], ['edit_checkpointed', { sourceSha: sha('edited') }],
    ].map(([step, receipt]) => ({ ...stamp, step, receipt })),
  };
  return { state, base };
}

test('inspect accepts strict checkpoint receipts and counts intents, not model calls', async t => {
  const root = temporaryState(t);
  offline(t, root, seedBatch(root, 'supported_diagnosis'), 4);
  const { state, base } = checkpointState();
  const dir = join(root, attemptId);
  save(dir, state);
  const report = await runRepair('inspect', batchId, 'B01');
  assert.equal(report.ok, true);
  assert.equal(report.stage, 'candidate');
  assert.equal(report.editorIntents, 2);
  assert.equal(Object.hasOwn(report, 'modelCalls'), false);
  assert.deepEqual(report.editorUsage, { knownTotals: {
    inputTokens: '24', outputTokens: '8', estimatedUsdMicros: '16', subscriptionCoveredUsdMicros: '16',
  }, unknownIntents: 0 });

  for (const [step, receipt] of [
    ['prepare', { ...base, extra: true }], ['build_receipt', { ...editorReceipt('build'), patchCalls: 0 }],
    ['edit_checkpointed', { sourceSha: base.sourceSha }],
  ]) {
    save(dir, { ...state, entries: state.entries.map(entry => entry.step === step ? { ...entry, receipt } : entry) });
    await assert.rejects(runRepair('inspect', batchId, 'B01'), refusal('storage', 'invalid_repair_state'));
  }
});

test('N04a offline: rejected build usage contributes exact totals and resume leaves the failed attempt unchanged', async t => {
  const root = temporaryState(t);
  offline(t, root, seedBatch(root, 'supported_diagnosis'), 2);
  const dir = join(root, attemptId);
  const { state } = checkpointState();
  const failure = { ...stamp, stage: 'build_receipt', code: 'editor_tools', usage: {
    inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 5, estimatedUsdMicros: 9, subscriptionCoveredUsdMicros: 2,
  } };
  save(dir, { ...state, entries: state.entries.slice(0, 6), failure });
  const before = readFileSync(join(dir, 'state.json'));
  const report = await runRepair('inspect', batchId, 'B01');
  assert.equal(report.ok, false);
  assert.equal(report.error, 'editor_tools');
  assert.deepEqual(report.failure, failure);
  assert.equal(report.editorIntents, 2);
  assert.deepEqual(report.editorUsage, { knownTotals: {
    inputTokens: '9007199254741003', outputTokens: '9', estimatedUsdMicros: '17', subscriptionCoveredUsdMicros: '10',
  }, unknownIntents: 0 });
  assert.deepEqual(await runRepair('resume', batchId, 'B01'), report);
  assert.deepEqual(readFileSync(join(dir, 'state.json')), before);
  assert.deepEqual(readdirSync(dir), ['state.json']);
});

test('N04a offline: interrupted intent, legacy failure and explicit unknown never retry a missing receipt', async t => {
  const root = temporaryState(t);
  offline(t, root, seedBatch(root, 'supported_diagnosis'), 3);
  const dir = join(root, attemptId);
  const { state } = checkpointState();
  const legacy = { ...stamp, stage: 'ask_receipt', code: 'editor_timeout' };
  for (const failure of [null, legacy, { ...legacy, usage: null }]) {
    save(dir, { ...state, entries: state.entries.slice(0, 3), failure });
    const before = readFileSync(join(dir, 'state.json'));
    const report = await runRepair('resume', batchId, 'B01');
    assert.equal(report.ok, false);
    assert.equal(report.error, failure?.code ?? 'pre_checkpoint_state_not_resumable');
    assert.deepEqual(report.failure, failure);
    assert.equal(report.editorIntents, 1);
    assert.deepEqual(report.editorUsage, { knownTotals: null, unknownIntents: 1 });
    assert.deepEqual(readFileSync(join(dir, 'state.json')), before);
    assert.deepEqual(readdirSync(dir), ['state.json']);
  }
});

test('N04a offline: terminal failure after the edit checkpoint does not restart verification', async t => {
  const root = temporaryState(t);
  offline(t, root, seedBatch(root, 'supported_diagnosis'), 1);
  const dir = join(root, attemptId);
  const { state } = checkpointState();
  const failure = { ...stamp, stage: 'candidate', code: 'candidate_failed' };
  save(dir, { ...state, failure });
  const before = readFileSync(join(dir, 'state.json'));
  const report = await runRepair('resume', batchId, 'B01');
  assert.equal(report.ok, false);
  assert.deepEqual(report.failure, failure);
  assert.equal(report.editorUsage.unknownIntents, 0);
  assert.deepEqual(readFileSync(join(dir, 'state.json')), before);
  assert.deepEqual(readdirSync(dir), ['state.json']);
});

test('N04a offline: tampered usage fails schema checks even with a recomputed checksum', async t => {
  const root = temporaryState(t);
  offline(t, root, seedBatch(root, 'supported_diagnosis'), 5);
  const dir = join(root, attemptId);
  const { state } = checkpointState();
  const { usage } = editorReceipt('build');
  for (const invalid of [
    { inputTokens: 12 }, { ...usage, outputTokens: -1 }, { ...usage, estimatedUsdMicros: Number.MAX_SAFE_INTEGER + 1 },
    { ...usage, stdout: '/private/synthetic-path' },
  ]) {
    save(dir, { ...state, entries: state.entries.slice(0, 6),
      failure: { ...stamp, stage: 'build_receipt', code: 'editor_tools', usage: invalid } });
    await assert.rejects(runRepair('inspect', batchId, 'B01'), refusal('storage', 'invalid_repair_state'));
  }
  save(dir, { ...state, failure: { ...stamp, stage: 'candidate', code: 'candidate_failed', usage } });
  await assert.rejects(runRepair('inspect', batchId, 'B01'), refusal('storage', 'invalid_repair_state'));
});