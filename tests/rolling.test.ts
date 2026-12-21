import assert from 'node:assert/strict';
import childProcess, { type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { captureRollingPass, type JobRecord } from '../src/ingestion/capture.ts';
import { runBatch, runRollingBatch } from '../src/ingestion/pipeline.ts';
import { groupBatch, type FailureGroup } from '../src/ingestion/sentinel.ts';
import { getIncident } from '../src/incident.ts';
import { requestFrom, runRolling } from '../src/rolling.ts';
import { initialClock, OvernightCadence } from '../src/rolling/cadence.ts';
import { initialRollingState, planRollingInvestigations, readRollingState, rollingProgress, type RollingState } from '../src/rolling/state.ts';
import { RunError, RunStore } from '../src/store.ts';
import { temporaryState } from './fixtures.ts';

const id = 'synthetic-rolling';
const epoch = Date.parse('2026-01-01T00:00:00.000Z');
const at = (offset = 0) => new Date(epoch + offset).toISOString();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const daily = 'daily-import';
const reconcile = 'reconcile-import';
const facts = getIncident('B05').facts;
const prefixPage = { rowCount: 2, cursor: 'next' };
const missingPages = [prefixPage, { rowCount: 1, cursor: 'missing' }];
const controlPages = [prefixPage, { rowCount: 1, cursor: 'end' }];
const inspect = { command: 'inspect', id } as const;
const resume = { command: 'resume', id } as const;
const inspectBatch = { command: 'inspect' } as const;
const error = (message: string) => (cause: unknown) => cause instanceof RunError && cause.message === message;

function quickState(): RollingState {
  return { ...initialRollingState(id), startedAt: at() };
}

function save(id: string, mode: 'start' | 'resume', value: unknown) {
  const store = new RunStore(id, mode, value);
  try { if (mode === 'resume') store.save(value); }
  finally { store.close(); }
}

const saved = (root: string, id: string) => readFileSync(join(root, id, 'state.json'), 'utf8');

function offlineChildren(t: TestContext, transcripts = new Map<string, string>()) {
  const calls: (readonly string[])[] = [];
  const inspectChild = (command: string, args: readonly string[] = []): SpawnSyncReturns<string> => {
    calls.push(args);
    const [entry, mode, childId] = args;
    assert.equal(command, process.execPath);
    assert.equal(entry, join(import.meta.dirname, '../src/cli.ts'));
    assert.equal(mode, 'inspect');
    assert.equal(args.length, 3);
    const stdout = transcripts.get(childId);
    assert.ok(stdout, 'only an explicitly seeded fixture child may be inspected');
    return { pid: 1, status: 0, stdout, stderr: '', signal: null, output: ['', stdout, ''] };
  };
  const mock = t.mock.method(childProcess, 'spawnSync', inspectChild);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

function captureIdentity({ requestId, at }: JobRecord) {
  return { requestId, at };
}

function assertOmittedCursor(record: JobRecord, job: JobRecord['job']) {
  const base = { ...captureIdentity(record), job, pages: missingPages };
  assert.deepEqual(record, record.outcome === 'succeeded'
    ? { ...base, outcome: 'succeeded', publication: 'published' }
    : { ...base, outcome: 'failed', publication: 'prior-unchanged', incidentId: 'B01',
      code: 'TypeError', family: 'pagination', frame: 'sample/importer.ts#importPages', facts: getIncident('B01').facts });
  return record.outcome;
}

function assertUpstream(record: JobRecord) {
  assert.deepEqual(record, { ...captureIdentity(record), job: daily, outcome: 'failed', publication: 'prior-unchanged', pages: [],
    incidentId: 'B05', code: 'UpstreamFetchError', family: 'upstream', frame: 'sample/importer.ts#importPages', facts });
}

function assertControl(record: JobRecord) {
  assert.deepEqual(record, { ...captureIdentity(record), job: daily, outcome: 'succeeded', publication: 'published', pages: controlPages });
}

test('actual schedule: omitted cursors first, late reconciliation at pass 4, ambiguous upstream at pass 6', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  const ids = new Set<string>();
  const outcomes = new Set<string>();
  const schedule = [[2, 0, 4], [2, 0, 4], [2, 0, 4], [3, 0, 3], [3, 0, 3], [3, 2, 1], [3, 2, 1]];
  for (const [index, [omitted, upstream, controls]] of schedule.entries()) {
    const records = await captureRollingPass(index + 1);
    assert.equal(records.length, 6);
    records.slice(0, omitted).forEach((record, slot) => outcomes.add(assertOmittedCursor(record, slot === 2 ? reconcile : daily)));
    records.slice(omitted, omitted + upstream).forEach(assertUpstream);
    const controlRecords = records.slice(omitted + upstream);
    assert.equal(controlRecords.length, controls);
    controlRecords.forEach(assertControl);
    records.forEach(record => {
      ids.add(record.requestId);
      assert.equal(record.at, at());
    });
  }
  assert.equal(ids.size, 42);
  assert.equal(outcomes.size, 1, 'omitted-cursor observations must agree on the current importer behavior');
  for (const pass of [0, 1.5, Number.NaN, 8]) {
    await assert.rejects(captureRollingPass(pass), { message: 'Invalid rolling pass' });
  }
});

test('planner skips finished fingerprints, reserves two calls per new group, and refuses uncertain or excessive work', () => {
  const finished = { fingerprint: 'daily-pagination', investigation: { state: 'finished' } } as const;
  const pending = { fingerprint: 'late-reconciliation', investigation: { state: 'pending' } } as const;
  const upstream = { fingerprint: 'ambiguous-upstream', investigation: { state: 'pending' } } as const;
  assert.deepEqual(planRollingInvestigations([finished, pending, upstream], 2), {
    pending: [pending, upstream], reason: null, next: pending.fingerprint,
  });
  assert.deepEqual(planRollingInvestigations([finished], 6), { pending: [], reason: null, next: undefined });
  for (const reserved of [-2, 0.5, 1, 6, 8, Number.NaN]) {
    assert.deepEqual(planRollingInvestigations([pending], reserved), {
      pending: [pending], reason: 'model-budget', next: undefined,
    });
  }
  for (const state of ['interrupted', 'failed'] as const) {
    const uncertain = { ...pending, investigation: { state } };
    assert.deepEqual(planRollingInvestigations([uncertain, upstream], 2), {
      pending: [uncertain, upstream], reason: 'unconfirmed-investigation', next: undefined,
    });
  }
});

// This fixture models the unfixed importer on either source revision. The schedule
// test above observes the real importer; only this ledger forces B01 failures.
async function syntheticFailures(pass: number): Promise<JobRecord[]> {
  const records = await captureRollingPass(pass);
  return records.map((record, slot): JobRecord => {
    const base = { job: record.job, requestId: `00000000-0000-4000-8000-${String(pass * 6 + slot).padStart(12, '0')}`,
      at: at((pass - 1) * 2_010), pages: record.pages };
    if (record.pages.at(-1)?.cursor !== 'missing') return { ...record, ...base };
    return { ...base, outcome: 'failed', publication: 'prior-unchanged', incidentId: 'B01',
      family: 'pagination', code: 'TypeError', frame: 'sample/importer.ts#importPages', facts: getIncident('B01').facts };
  });
}

type Batch = Awaited<ReturnType<typeof runRollingBatch>>;

function ledger(batchId: string, records: readonly JobRecord[], bindings: Batch['bindings'] = []) {
  return { schema: 1, kind: 'rolling-batch', id: batchId, records, bindings };
}

function receiptFixture(root: string, batchId: string, group: FailureGroup, offset: number) {
  const { fingerprint, incidentId } = group;
  const childId = sha256(JSON.stringify(['nightops-batch-child', 1, batchId, fingerprint]));
  const base = { runId: childId, incidentId, pid: 1 };
  const origin = JSON.stringify({ ...base, at: at(offset + 2), event: 'run_started' });
  const calls = ['detective', 'reviewer'].map((agentId, i) => JSON.stringify({ ...base, at: at(offset + 3 + i),
    event: 'agent_call_reserved', agentId, attempt: 1 }));
  const outcome = incidentId === 'B05' ? 'ambiguous_upstream' : 'supported_diagnosis';
  const finish = JSON.stringify({ ...base, at: at(offset + 5), event: 'finished', outcome });
  const transcript = `${[origin, ...calls, finish].join('\n')}\n`;
  const dir = join(root, batchId, childId);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'timeline.jsonl'), transcript, { mode: 0o600 });
  const binding: Batch['bindings'][number] = { fingerprint, childId, incidentId, intendedAt: at(offset + 1),
    started: sha256(origin), receipt: { outcome, digest: sha256(transcript) }, blocked: false };
  return { binding, transcript };
}

async function seedFinalPass(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch + 12_070 });
  const root = temporaryState(t);
  const transcripts = new Map<string, string>();
  const calls = offlineChildren(t, transcripts);
  let state = quickState();
  const { batchId } = state;
  const bindings: Batch['bindings'] = [];
  const records: JobRecord[] = [];
  await runRollingBatch(batchId, { command: 'start' });
  for (let index = 0; index < 7; index++) {
    const offset = index * 2_010;
    const pass = await syntheticFailures(index + 1);
    records.push(...pass);
    for (const group of groupBatch(pass).groups.filter(item => !bindings.some(binding => binding.fingerprint === item.fingerprint))) {
      const { binding, transcript } = receiptFixture(root, batchId, group, offset);
      bindings.push(binding);
      transcripts.set(binding.childId, transcript);
    }
    save(batchId, 'resume', ledger(batchId, records, bindings));
    state = { ...state, activeAt: at(offset) };
    if (index === 6) break;
    const batch = await runRollingBatch(batchId, inspectBatch);
    const progress = rollingProgress(state, batch);
    assert.equal(progress.summary.status, 'ready');
    assert.ok(progress.activeSeal);
    state = { ...state, activeAt: null, completed: [...state.completed,
      { startedAt: at(offset), finishedAt: at(offset + 10), digest: progress.activeSeal }] };
  }
  save(id, 'start', state);
  calls.length = 0;
  return { root, state, calls, records, bindings };
}

function assertCompleted(summary: Awaited<ReturnType<typeof runRolling>>, records: readonly JobRecord[]) {
  assert.equal(summary.ok, true);
  assert.equal(summary.status, 'complete');
  assert.equal(summary.completedPasses, 7);
  assert.equal(summary.activePass, null);
  assert.equal(summary.finishedAt, at(12_070));
  assert.equal(summary.elapsedMs, 12_070);
  assert.equal(summary.timing, 'resumed');
  assert.deepEqual(summary.pending, []);
  assert.deepEqual(summary.totals, { jobs: 42, healthy: 20, failures: 22, newGroups: 3,
    repeatFailures: 19, reservedModelCalls: 6, modelCallBudget: 6 });
  assert.deepEqual(summary.passes.map(pass => pass.reservedModelCalls), [2, 0, 0, 2, 0, 2, 0]);
  assert.deepEqual(summary.passes.map(pass => pass.repeatFailures), [1, 2, 2, 2, 3, 4, 5]);
  assert.deepEqual(summary.passes.flatMap(pass => pass.jobs.map(job => job.requestId)), records.map(record => record.requestId));
  assert.deepEqual(summary.passes.flatMap(pass => pass.newGroups.map(group =>
    [pass.pass, group.job, group.incidentId, group.decision, group.outcome])), [
    [1, daily, 'B01', 'proof-required', 'supported_diagnosis'],
    [4, reconcile, 'B01', 'proof-required', 'supported_diagnosis'],
    [6, daily, 'B05', 'human-escalation', 'ambiguous_upstream'],
  ]);
}

test('resume confirms an already captured final pass once, without more capture or model reservations', async t => {
  const { root, state: { batchId }, calls, records, bindings } = await seedFinalPass(t);
  const childLedger = saved(root, batchId);
  const active = await runRolling(inspect);
  assert.equal(active.completedPasses, 6);
  assert.deepEqual(active.activePass, { pass: 7, startedAt: at(12_060) });
  assert.equal(active.finishedAt, null);
  const summary = await runRolling(resume);
  assertCompleted(summary, records);
  const sealed = saved(root, id);
  assert.deepEqual(await runRolling(resume), summary);
  assert.equal(saved(root, id), sealed);
  assert.equal(saved(root, batchId), childLedger);
  assert.deepEqual(calls.map(args => args.slice(1)), Array.from({ length: 3 }, () =>
    bindings.map(binding => ['inspect', binding.childId])).flat());
  const handoff = await runBatch('inspect', batchId);
  const upstream = handoff.incidents.find(group => group.incidentId === 'B05');
  assert.ok(upstream);
  assert.deepEqual(upstream.scope, { target: 'sample/importer.ts', editAllowed: false });
  assert.deepEqual(upstream.occurrenceIds, records.filter(record => record.outcome === 'failed' && record.incidentId === 'B05')
    .map(record => record.requestId));
  assert.equal(upstream.investigation.outcome, 'ambiguous_upstream');
  assert.equal(saved(root, batchId), childLedger);
});

test('rolling and ordinary batch commands respect kind and completed handoff boundaries', async t => {
  const root = temporaryState(t);
  const calls = offlineChildren(t);
  const { batchId } = quickState();
  await runRollingBatch(batchId, { command: 'start' });
  const capture = await runRollingBatch(batchId, { command: 'collect', pass: 1 });
  assert.equal(capture.report.metrics.added, 6);
  assert.equal(capture.report.metrics.suppressedReplays, 0);
  assert.deepEqual(capture.bindings, []);
  const original = saved(root, batchId);
  const lease = new RunStore(batchId, 'resume');
  try {
    for (const command of ['collect', 'replay', 'investigate'] as const) {
      await assert.rejects(runBatch(command, batchId), error('Command not allowed for this batch kind'));
    }
    await assert.rejects(runBatch('inspect', batchId), error('Rolling batch is not complete'));
  } finally { lease.close(); }
  assert.equal(saved(root, batchId), original);

  const ordinary = await runBatch('start', 'ordinary');
  const replay = await runBatch('replay', ordinary.id);
  assert.equal(replay.metrics.unique, 6);
  assert.equal(replay.metrics.suppressedReplays, 6);
  const ordinaryState = saved(root, ordinary.id);
  await assert.rejects(runRollingBatch(ordinary.id, inspectBatch), error('Command not allowed for this batch kind'));
  assert.equal(saved(root, ordinary.id), ordinaryState);
  assert.deepEqual(calls, []);
});

test('resume refuses missing capture evidence and an unconfirmed model reservation without retrying either', async t => {
  const root = temporaryState(t);
  const calls = offlineChildren(t);
  const state = { ...quickState(), activeAt: at() };
  const { batchId } = state;
  save(id, 'start', state);
  const parent = saved(root, id);
  await assert.rejects(runRolling(resume), { code: 'ENOENT' });
  assert.ok(!readdirSync(root).includes(batchId));

  await runRollingBatch(batchId, { command: 'start' });
  const empty = saved(root, batchId);
  const missing = await runRolling(resume);
  assert.deepEqual([missing.status, missing.reason, missing.completedPasses, missing.totals.jobs],
    ['blocked', 'unconfirmed-capture', 0, 0]);
  assert.equal(saved(root, batchId), empty);

  const records = await syntheticFailures(1);
  const fixture = receiptFixture(root, batchId, groupBatch(records).groups[0], 0);
  const binding = { ...fixture.binding, started: null, receipt: null };
  save(batchId, 'resume', ledger(batchId, records, [binding]));
  const reserved = saved(root, batchId);
  const uncertain = await runRolling(resume);
  assert.deepEqual([uncertain.status, uncertain.reason, uncertain.completedPasses, uncertain.totals.jobs],
    ['blocked', 'unconfirmed-investigation', 0, 6]);
  assert.equal(uncertain.totals.reservedModelCalls, 2);
  assert.deepEqual(uncertain.pending.map(group => [group.fingerprint, group.investigation]), [[binding.fingerprint, 'interrupted']]);
  assert.equal(saved(root, batchId), reserved);
  assert.equal(saved(root, id), parent);
  assert.deepEqual(calls, []);
});

test('schedule validation rejects a misplaced control and a ledger ahead of intent', async t => {
  const root = temporaryState(t);
  const calls = offlineChildren(t);
  const state = quickState();
  save(id, 'start', state);
  const records = await syntheticFailures(1);
  const { batchId } = state;
  const reordered = [records[2], records[1], records[0], ...records.slice(3)];
  save(batchId, 'start', ledger(batchId, reordered));
  const misplaced = saved(root, batchId);
  await assert.rejects(runRolling(resume), error('Unexpected rolling capture'));
  assert.equal(saved(root, batchId), misplaced);
  save(batchId, 'resume', ledger(batchId, records));
  const ahead = saved(root, batchId);
  await assert.rejects(runRolling(resume), error('Rolling ledger and progress disagree'));
  assert.equal(saved(root, batchId), ahead);
  assert.deepEqual(calls, []);
});

test('resume does not credit a changed pass seal or an altered terminal timeline', async t => {
  const { root, state, bindings } = await seedFinalPass(t);
  const { batchId } = state;
  const child = saved(root, batchId);
  const [first, ...rest] = state.completed;
  save(id, 'resume', { ...state, completed: [{ ...first, digest: '0'.repeat(64) }, ...rest] });
  const changed = saved(root, id);
  await assert.rejects(runRolling(resume), error('Completed rolling pass changed'));
  assert.equal(saved(root, id), changed);

  save(id, 'resume', state);
  const upstream = bindings.find(binding => binding.incidentId === 'B05');
  assert.ok(upstream);
  const timeline = join(root, batchId, upstream.childId, 'timeline.jsonl');
  const original = readFileSync(timeline, 'utf8');
  const tampered = original.replace('"pid":1', '"pid":2');
  assert.notEqual(tampered, original);
  writeFileSync(timeline, tampered);
  const parent = saved(root, id);
  const blocked = await runRolling(resume);
  assert.deepEqual([blocked.ok, blocked.status, blocked.reason, blocked.completedPasses, blocked.finishedAt],
    [false, 'blocked', 'unconfirmed-investigation', 6, null]);
  assert.equal(blocked.totals.reservedModelCalls, 6);
  assert.deepEqual(blocked.pending.map(group => [group.fingerprint, group.investigation]), [[upstream.fingerprint, 'failed']]);
  await assert.rejects(runBatch('inspect', batchId), error('Rolling completion receipts could not be verified'));
  assert.equal(saved(root, id), parent);
  assert.equal(saved(root, batchId), child);
  assert.equal(readFileSync(timeline, 'utf8'), tampered);
});

test('short and overnight profiles report distinct timing and validate their own pass boundaries', async t => {
  temporaryState(t);
  const quick = quickState();
  const batch = await runRollingBatch(quick.batchId, { command: 'start' });
  const short = rollingProgress(quick, batch).summary;
  assert.equal(short.profile, 'quick');
  assert.equal(short.timing, 'continuous');
  assert.equal(short.pauseMs, 2_000);
  assert.equal(short.intervalMs, undefined);
  assert.equal(short.observedMs, undefined);
  const legacy = { schema: 1, kind: quick.kind, id, batchId: quick.batchId, startedAt: at(), completed: [], activeAt: null };
  assert.equal(rollingProgress(readRollingState(legacy, id), batch).summary.timing, 'unknown');

  const clock = { at: at(), bootId: '00000000-0000-4000-8000-000000000001', originMonoMs: 1_000, observedMs: 0 };
  const overnight = readRollingState({ ...quick, profile: 'overnight', clock, resumed: true }, id);
  const long = rollingProgress(overnight, batch).summary;
  assert.equal(long.profile, 'overnight');
  assert.equal(long.timing, 'resumed');
  assert.equal(long.pauseMs, undefined);
  assert.deepEqual([long.plannedPasses, long.intervalMs, long.watchdogMs, long.observedMs], [7, 3_900_000, 24_300_000, 0]);
  assert.throws(() => readRollingState({ ...quick, clock }, id), error('Unexpected quick rolling clock'));
  assert.throws(() => readRollingState({ ...overnight, clock: null }, id), error('Invalid rolling state'));

  const completed = [{ startedAt: at(), finishedAt: at(10), digest: 'a'.repeat(64) }];
  assert.throws(() => readRollingState({ ...quick, completed, activeAt: at(2_009) }, id), error('Invalid rolling pass start'));
  assert.equal(readRollingState({ ...quick, completed, activeAt: at(2_010) }, id).activeAt, at(2_010));
  assert.throws(() => readRollingState({ ...overnight, completed, activeAt: at(3_899_999) }, id), error('Invalid overnight pass drift'));
  const activeClock = { ...clock, at: at(3_900_000), observedMs: 3_900_000 };
  assert.throws(() => readRollingState({ ...overnight, completed, activeAt: activeClock.at, clock: { ...activeClock, observedMs: 0 } }, id),
    error('Invalid overnight clock checkpoint'));
});

test('overnight cadence rejects lost observation time, changed clocks, and exhausted budgets without sleeping', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch });
  let offset = 0;
  t.mock.method(process.hrtime, 'bigint', () => BigInt(1_000 + offset) * 1_000_000n);
  const clock = initialClock();
  const continuous = new OvernightCadence(clock.at, clock);
  const unexpectedWait = () => assert.fail('this boundary should resolve before scheduling a timer');
  assert.deepEqual(await continuous.waitForStart(1, unexpectedWait), clock);

  offset = 3_900_000;
  t.mock.timers.setTime(epoch + offset);
  assert.deepEqual(await continuous.waitForStart(2, unexpectedWait), { ...clock, at: at(offset), observedMs: offset });
  const resumed = new OvernightCadence(clock.at, clock);
  await assert.rejects(resumed.waitForStart(2, unexpectedWait), { code: 'overnight-start-deadline-missed' });
  assert.throws(() => continuous.checkWork(2, 900_001), { code: 'overnight-pass-budget-exhausted' });
  assert.equal(continuous.checkWork(2, 900_000).observedMs, offset);

  t.mock.timers.setTime(epoch + offset - 1);
  assert.throws(() => continuous.checkWork(2), { code: 'overnight-clock-changed' });
  offset = 24_300_000;
  t.mock.timers.setTime(epoch + offset);
  assert.throws(() => continuous.checkTotal(1), { code: 'overnight-watchdog-exhausted' });
});

test('CLI parser accepts the documented rolling forms and rejects invalid IDs, profiles and extra arguments', () => {
  const longestId = `A${'a_-'.repeat(21)}`;
  assert.deepEqual(requestFrom(['start', longestId]), { command: 'start', id: longestId, profile: 'quick' });
  assert.deepEqual(requestFrom(['start', id, 'overnight']), { command: 'start', id, profile: 'overnight' });
  assert.deepEqual(requestFrom(['inspect', id]), inspect);
  assert.deepEqual(requestFrom(['resume', id]), resume);
  for (const args of [[], ['start'], ['start', ''], ['start', '-run'], ['start', '../run'], ['inspect', 'run\n'],
    ['resume', `${longestId}x`], ['collect', id], ['start', id, 'quick'], ['start', id, 'overnight', '--extra'],
    ['resume', id, 'overnight'], ['inspect', id, 'overnight']]) {
    assert.equal(requestFrom(args), undefined, JSON.stringify(args));
  }
});
