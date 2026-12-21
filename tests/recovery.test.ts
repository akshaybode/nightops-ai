import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recover, type RecoveryServices } from '../src/repair/recovery.ts';
import { createRework, rework } from '../src/repair/rework.ts';
import { RunStore } from '../src/store.ts';
import { temporaryState } from './fixtures.ts';
import { priorPatchSha, ratingMetric, syntheticRatingFailure } from './recovery-fixture.ts';

const slot = 'b01-public-recovery';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const blocked = { ok: false, decision: 'blocked', outcome: 'recovery_blocked', releaseBlocked: true, humanReviewRequired: true };
const usage = { inputTokens: 12, outputTokens: 4, estimatedUsdMicros: 8, subscriptionCoveredUsdMicros: 8 };
type Proof = Awaited<ReturnType<ReturnType<typeof syntheticRatingFailure>['services']['gate']>>;

function disk() {
  return new RunStore(slot, 'inspect').read();
}

function setup(t: TestContext, gateKind: 'pass' | 'fail' = 'fail') {
  const root = temporaryState(t);
  const fixture = syntheticRatingFailure();
  const { batchId, headSha } = fixture;
  const original = fixture.services;
  const calls = { receipt: 0, draft: 0, gate: 0, rework: 0 };
  const services: RecoveryServices = {
    async receipt() { calls.receipt++; return original.receipt(); },
    async draft() { calls.draft++; return original.draft(); },
    async gate() {
      calls.gate++;
      const proof = await original.gate();
      if (gateKind === 'fail') return proof;
      const { error: _error, evidence: { github, sonar }, ...identity } = proof;
      return { ...identity, ok: true, outcome: 'automatic_gate_passed', decision: 'public_gate_verified', evidence: {
        github: { ...github, sonarConclusion: 'success' },
        sonar: { ...sonar, pullRequest: { ...sonar.pullRequest, status: 'OK', conditions: sonar.main.conditions } },
      } };
    },
    async rework() { calls.rework++; return original.rework(); },
  };
  return { ...fixture, root, services, calls, run: (options?: Parameters<typeof recover>[3]) => recover(batchId, headSha, services, options) };
}

// Drop a single acknowledgement write, after earlier writes used the real store.
function loseNextSave(t: TestContext) {
  return t.mock.method(RunStore.prototype, 'save', () => { throw new Error('simulated interrupted write'); }, { times: 1 });
}

test('a healthy gate is current once; replay rechecks identity but does not re-run it', async t => {
  const f = setup(t, 'pass');
  const first = await f.run();
  assert.partialDeepStrictEqual(first, { ok: true, decision: 'public_gate_verified', publicScan: 'current',
    retryConsumed: false, releaseBlocked: true, humanReviewRequired: true, scanAttempts: 1 });
  assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'historical_gate_only', replay: true, publicScan: 'historical',
    runKey: first.runKey, checkpointAt: first.checkpointAt, scanAttempts: 1, retryConsumed: false });
  assert.deepEqual(f.calls, { receipt: 2, draft: 2, gate: 1, rework: 0 });
});

test('resume from the durable draft checkpoint without waiting or repeating it', async t => {
  const f = setup(t, 'pass');
  const events: object[] = [];
  const paused = await f.run({ holdAfterDraft: true, emit(event) {
    events.push(event);
    throw new Error('stop at checkpoint, before the hold');
  } });
  assert.partialDeepStrictEqual(paused, blocked);
  assert.deepEqual(f.calls, { receipt: 1, draft: 1, gate: 0, rework: 0 });
  assert.equal(events.length, 1);
  assert.partialDeepStrictEqual(events[0], { event: 'draft_checkpointed', scanAttempts: 0 });
  assert.partialDeepStrictEqual(disk(), { gate: null, local: null });
  assert.partialDeepStrictEqual(await f.run(), { ok: true, checkpointAt: paused.checkpointAt, scanAttempts: 1 });
  assert.deepEqual(f.calls, { receipt: 2, draft: 2, gate: 1, rework: 0 });
});

test('only one recovery holds the lease, and an interrupted gate can resume once', async t => {
  const f = setup(t, 'pass');
  const gate = f.services.gate;
  let rival: unknown;
  let intent: unknown;
  f.services.gate = async (...args) => {
    rival = await f.run();
    intent = disk();
    loseNextSave(t);
    return gate(...args);
  };
  const interrupted = await f.run();
  assert.partialDeepStrictEqual(rival, { ...blocked, error: 'recovery_store_unavailable' });
  assert.partialDeepStrictEqual(interrupted, { ...blocked, error: 'recovery_checkpoint_failed', scanAttempts: 1 });
  assert.partialDeepStrictEqual(intent, { scans: [{ pid: process.pid }], gate: null, local: null });
  assert.deepEqual(disk(), intent);
  f.services.gate = gate;
  assert.partialDeepStrictEqual(await f.run(), { ok: true, scanAttempts: 2, checkpointAt: interrupted.checkpointAt });
  assert.deepEqual(f.calls, { receipt: 3, draft: 3, gate: 2, rework: 0 });
});

test('two interrupted scans exhaust the read budget', async t => {
  const f = setup(t, 'pass');
  const gate = f.services.gate;
  f.services.gate = async (...args) => {
    loseNextSave(t);
    return gate(...args);
  };
  for (const scanAttempts of [1, 2]) {
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'recovery_checkpoint_failed', scanAttempts });
  }
  assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'gate_read_budget_exhausted', scanAttempts: 2 });
  assert.equal(f.calls.gate, 2);
  assert.equal(f.calls.rework, 0);
});

test('one verified PR rating failure reserves the retry before rework and replays only the local patch', async t => {
  const f = setup(t);
  const text = 'synthetic corrective patch\n';
  const patchSha = sha(text);
  const path = `${slot}/retry.patch`;
  let reservation: unknown;
  const edit = t.mock.fn(async (dir: string, _prior: string, _metric: string) => {
    reservation = disk();
    writeFileSync(join(dir, 'retry.patch'), text, { mode: 0o600, flag: 'wx' });
    return { ok: true, patchSha, usage };
  });
  f.services.rework = edit;
  const hasPatch = { ...blocked, error: 'local_rework_requires_review', metric: ratingMetric, retryConsumed: true,
    gateVerdict: 'actionable', localPatch: { path, sha256: patchSha }, usage };
  assert.partialDeepStrictEqual(await f.run(), { ...hasPatch, replay: false, publicScan: 'current' });
  assert.partialDeepStrictEqual(reservation, { scans: [{ pid: process.pid }], gate: { verdict: 'actionable', metric: ratingMetric }, local: null });
  assert.partialDeepStrictEqual(await f.run(), { ...hasPatch, replay: true, publicScan: 'historical' });
  assert.deepEqual(readdirSync(join(f.root, slot)).sort(), ['retry.patch', 'state.json']);
  assert.equal(readFileSync(join(f.root, path), 'utf8'), text);
  writeFileSync(join(f.root, path), 'altered');
  assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'local_patch_invalid', retryConsumed: true, localPatch: null });
  assert.deepEqual(edit.mock.calls.map(call => call.arguments), [[join(f.root, slot), priorPatchSha, ratingMetric]]);
  assert.equal(f.calls.gate, 1);
});

for (const failure of ['exception', 'unknown usage', 'lost acknowledgement'] as const) {
  test(`rework ${failure} consumes the retry across replay`, async t => {
    const f = setup(t);
    f.services.rework = async () => {
      f.calls.rework++;
      if (failure === 'lost acknowledgement') loseNextSave(t);
      if (failure === 'exception') throw new Error('synthetic editor failure');
      return { ok: false, error: 'synthetic failure', usage: null };
    };
    const lost = failure === 'lost acknowledgement';
    const error = lost ? 'retry_interrupted_or_reply_lost' : 'rework_failed';
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: lost ? 'recovery_checkpoint_failed' : error });
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error, replay: true, retryConsumed: true, usage: null, localPatch: null });
    assert.equal(f.calls.gate, 1);
    assert.equal(f.calls.rework, 1);
  });
}

for (const damage of ['malformed JSON', 'checksum mismatch', 'invalid schema'] as const) {
  test(`recovery rejects ${damage} without replacing the checkpoint`, async t => {
    const f = setup(t, 'pass');
    assert.equal((await f.run()).ok, true);
    const path = join(f.root, slot, 'state.json');
    const state = disk() as object;
    const altered = JSON.stringify({ ...state, schema: 2 });
    if (damage === 'malformed JSON') writeFileSync(path, '{');
    if (damage === 'checksum mismatch') writeFileSync(path, JSON.stringify({ checksum: sha(JSON.stringify(state)), payload: altered }));
    if (damage === 'invalid schema') writeFileSync(path, JSON.stringify({ checksum: sha(altered), payload: altered }));
    const bytes = readFileSync(path);
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'recovery_state_rejected' });
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(f.calls.gate, 1);
    assert.equal(f.calls.rework, 0);
  });
}

test('receipt, draft or base drift and a different batch/head cannot mint a second retry', async t => {
  const f = setup(t);
  assert.partialDeepStrictEqual(await f.run(), { ...blocked, retryConsumed: true });
  const before = disk();
  const { receipt, draft } = f.services;
  const newHead = 'f'.repeat(40);
  const attempts = [
    { receipt: async () => ({ ...await receipt(f.batchId), patch: { sha256: '3'.repeat(64) } }) },
    { draft: async () => ({ ...await draft(f.headSha), pr: 74 }) },
    { draft: async () => ({ ...await draft(f.headSha), baseSha: '4'.repeat(40) }) },
    { receipt: async () => ({ ...await receipt(f.batchId), attemptId: '5'.repeat(64) }),
      draft: async () => ({ ...await draft(f.headSha), headSha: newHead }) },
  ];
  for (const [i, changes] of attempts.entries()) {
    const duplicate = i === attempts.length - 1;
    assert.partialDeepStrictEqual(await recover(duplicate ? 'other-batch' : f.batchId, duplicate ? newHead : f.headSha,
      { ...f.services, ...changes }), { ...blocked, error: i === 2 ? 'local_base_rejected' : 'recovery_state_rejected' });
    assert.deepEqual(disk(), before);
  }
  assert.equal(f.calls.gate, 1);
  assert.equal(f.calls.rework, 1);
});

test('recovery requires local prepare base proof before reserving any scan or retry', async t => {
  const f = setup(t);
  const original = await f.services.receipt(f.batchId);
  for (const baseSha of [undefined, '4'.repeat(40)]) {
    f.services.receipt = async () => ({ ...original, baseSha });
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'local_base_rejected' });
  }
  assert.deepEqual(readdirSync(f.root), []);
  assert.deepEqual(f.calls, { receipt: 1, draft: 1, gate: 0, rework: 0 });
});

const nonActionable: [string, (p: Proof) => unknown, string?][] = [
  ['mixed branch', p => { p.evidence.sonar.pullRequest.branch = 'codex/b01-cursor'; return p; }],
  ['wrong head SHA', p => { p.headSha = 'c'.repeat(40); return p; }],
  ['wrong patch', p => { p.evidence.github.patchSha = '3'.repeat(64); return p; }],
  ['wrong PR', p => { p.evidence.sonar.pullRequest.key = '74'; return p; }],
  ['wrong base', p => { p.evidence.sonar.main.revision = 'c'.repeat(40); return p; }],
  ['missing evidence', ({ evidence: _evidence, ...p }) => p],
  ['request timeout', () => ({ ok: false, error: 'request_timeout' })],
  ['gate exception', () => { throw new Error('synthetic timeout'); }],
  ['duplicate metric', p => {
    const { conditions } = p.evidence.sonar.pullRequest;
    conditions.push({ ...conditions[0] });
    return p;
  }, 'quality_gate_failed'],
  ['main failure', p => {
    const { main } = p.evidence.sonar;
    main.status = 'ERROR';
    Object.assign(main.conditions[0], { status: 'ERROR', actual: 2 });
    return p;
  }, 'quality_gate_failed'],
  ['coverage failure alongside rating', p => {
    p.evidence.sonar.pullRequest.conditions.push({ metricKey: 'new_coverage', status: 'ERROR', comparator: 'LT', threshold: 80, actual: 79 });
    return p;
  }, 'quality_gate_failed'],
  ['ignored conditions', p => { p.evidence.sonar.pullRequest.ignoredConditions = true; return p; }, 'quality_gate_failed'],
];

for (const [label, change, error = 'public_gate_unverified'] of nonActionable) {
  test(`recovery does not rework on ${label}`, async t => {
    const f = setup(t);
    f.services.gate = async () => { f.calls.gate++; return change(await syntheticRatingFailure().services.gate()); };
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error, retryConsumed: false });
    assert.partialDeepStrictEqual(await f.run(), { ...blocked, error, retryConsumed: false, replay: true });
    assert.equal(f.calls.gate, 1);
    assert.equal(f.calls.rework, 0);
  });
}

test('ambiguous draft reconciliation cannot reserve a scan or retry', async t => {
  const f = setup(t);
  f.services.draft = async () => { throw new Error('pr_rejected: ambiguous draft'); };
  assert.partialDeepStrictEqual(await f.run(), { ...blocked, error: 'draft_rejected' });
  assert.deepEqual(readdirSync(f.root), []);
  assert.equal(f.calls.gate, 0);
  assert.equal(f.calls.rework, 0);
});

test('production rework and its dependency seam reject unapproved inputs before preparation', async t => {
  const dir = temporaryState(t);
  const unexpected = t.mock.fn((): never => { throw new Error('unexpected rework dependency'); });
  const offline = createRework({ prepare: unexpected, verify: unexpected, runEditor: unexpected, checkEdit: unexpected, candidate: unexpected });
  for (const execute of [rework, offline]) {
    assert.deepEqual(await execute(dir, '3'.repeat(64), ratingMetric), { ok: false, error: 'rework_prior_refused', usage: null });
    for (const metric of ['new_coverage', '__proto__']) {
      assert.deepEqual(await execute(dir, priorPatchSha, metric), { ok: false, error: 'rework_metric_refused', usage: null });
    }
  }
  assert.equal(unexpected.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir), []);
});

test('rework stops before the editor when the red proof uses a different oracle', async t => {
  const dir = temporaryState(t);
  const prepare = t.mock.fn((_base: string, _edit: string) => ({
    baseSha: 'b'.repeat(40), sourceSha: sha('source'), oracleSha: sha('oracle'),
  }));
  const verify = t.mock.fn((_root: string, stage: string) => ({ stage, status: 'expected-failure',
    files: 1, tests: 4, suites: 0, pass: 3, fail: 1, cancelled: 0, skipped: 0, todo: 0,
    oracleDigest: sha('different oracle'), durationMs: 1 }));
  const unexpected = t.mock.fn((): never => { throw new Error('unexpected rework dependency'); });
  const offline = createRework({ prepare, verify, runEditor: unexpected, checkEdit: unexpected, candidate: unexpected });
  assert.deepEqual(await offline(dir, priorPatchSha, ratingMetric), { ok: false, error: 'rework_red_failed', usage: null });
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(verify.mock.calls.map(call => call.arguments), [[prepare.mock.calls[0].arguments[0], 'red']]);
  assert.equal(unexpected.mock.callCount(), 0);
  assert.deepEqual(readdirSync(dir), []);
});
