import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { validate, type Journal } from '../src/shift/ledger.ts';
import { runShift } from '../src/shift/runner.ts';
import { RunStore } from '../src/store.ts';
import { temporaryState } from './fixtures.ts';
import { mockShiftServices, simulateShift } from './shift-fixture.ts';

const id = 'synthetic-shift';
const runId = `shift-${id}`;
const start = { command: 'start', id, profile: 'rehearsal' } as const;
const resume = { command: 'resume', id } as const;
const inspect = { command: 'inspect', id } as const;
const exportReport = { command: 'export', id } as const;
const unsafe = /Unsafe or inconsistent shift evidence/;
const noWrites = { paidINR: 0, editorTurns: 0, gitWrites: 0, prsCreated: 0 };
const simulatedStop = new Error('synthetic stop before durable receipt');

async function stopBefore(t: TestContext, kind: Journal['events'][number]['kind'], run: () => Promise<unknown>, occurrence = 1) {
  const save = RunStore.prototype.save;
  const fault = t.mock.method(RunStore.prototype, 'save', function (this: RunStore, value: unknown) {
    if ((value as Journal).events.at(-1)?.kind === kind && --occurrence === 0) throw simulatedStop;
    save.call(this, value);
  });
  try { await assert.rejects(run, error => error === simulatedStop); }
  finally { fault.mock.restore(); }
}

for (const [profile, passes, cadence, duration, executions] of [
  ['rehearsal', 7, 300_000, 1_800_000, 42],
  ['overnight', 27, 900_000, 23_400_000, 162],
] as const) {
  test(`synthetic ${profile}: ${passes} passes in ${duration / 60_000} minutes with one investigation`, async t => {
    temporaryState(t);
    const { calls, services } = mockShiftServices();
    const result = await runShift({ ...start, profile }, services);
    const { state } = result;
    assert.equal(result.ok, true);
    assert.equal(state.status, 'completed');
    assert.equal(state.durationMs, duration);
    assert.equal(state.end?.elapsedMs, duration);
    assert.equal(Date.parse(state.end!.at) - Date.parse(state.start.at), duration);
    assert.equal(state.continuity.measuredMs, duration);
    assert.deepEqual(state.continuity.restarts, []);
    assert.deepEqual(calls.sleep, Array(passes - 1).fill(cadence));
    const indices = Array.from({ length: passes }, (_, i) => i);
    assert.deepEqual(calls.progress, indices);
    assert.deepEqual(state.passes.map(pass => pass.intent.elapsedMs), indices.map(i => i * cadence));
    assert.deepEqual(calls.batch.map(call => call.command), ['start', 'investigate', ...Array(passes - 1).fill('collect')]);
    assert.deepEqual(new Set(calls.batch.map(call => call.id)), new Set([state.batchId]));
    assert.equal(calls.review, 0);
    assert.equal(calls.report, 1);
    assert.equal(new Set(state.samples.map(sample => sample.id)).size, executions);
    assert.deepEqual(state.metrics, { added: 6, unique: executions, healthy: passes, failed: 5 * passes,
      alerts: 3, suppressedAlerts: 5 * passes - 3, suppressedReplays: 0 });
    assert.deepEqual(state.groups.map(group => [group.job, group.incidentId, group.count, group.suppressedAlerts, group.decision]), [
      ['daily-import', 'B01', 2 * passes, 2 * passes - 1, 'proof-required'],
      ['reconcile-import', 'B01', passes, passes - 1, 'proof-required'],
      ['daily-import', 'B05', 2 * passes, 2 * passes - 1, 'human-escalation'],
    ]);
    assert.equal(new Set(state.groups.map(group => group.fingerprint)).size, 3);
    assert.deepEqual(state.budget.caps, { batches: 1, passes, executions, modelStarts: 6, reviewChecks: 0,
      driftMs: 30_000, durationMs: duration + 120_000, ...noWrites });
    assert.deepEqual(state.budget.reserved, { batches: 1, passes, executions, modelStarts: 6, reviewChecks: 0 });
    assert.deepEqual(state.budget.actual, { executions, confirmedModelStarts: 6, modelStartsUncertain: false, ...noWrites });
  });
}

test('restart after a lost review receipt; a lost report never reopens terminal work', async t => {
  const root = temporaryState(t);
  const { services, calls, advance } = mockShiftServices();
  await stopBefore(t, 'reviewed', () => runShift({ ...start, review: true }, services));
  const interrupted = (await runShift(inspect, services)).state;
  assert.equal(interrupted.status, 'running');
  assert.equal(interrupted.end, null);
  assert.equal(interrupted.passes.filter(pass => pass.end).length, 7);
  assert.equal(interrupted.investigation.receipt?.verified, true);
  assert.equal(interrupted.budget.reserved.reviewChecks, 1);
  assert.equal(interrupted.review.evidence, null);
  assert.equal(calls.review, 1);
  assert.equal(calls.report, 0);
  const batchCalls = structuredClone(calls.batch);
  advance(1_000);
  const lost = await runShift(resume, { ...services, report: () => {
    calls.report++;
    throw new Error('synthetic report dependency unavailable');
  } });
  assert.equal(lost.ok, false);
  assert.ok('reportUnavailable' in lost && lost.reportUnavailable);
  assert.equal(lost.state.status, 'completed');
  assert.deepEqual(lost.state.review.evidence, { status: 'unavailable' });
  assert.equal(lost.state.continuity.restarts[0]?.gapMs, 1_000);
  assert.equal(lost.state.continuity.measuredMs, 1_800_000);
  assert.deepEqual(lost.state.budget, interrupted.budget);

  const files = ['state.json', 'timeline.jsonl'].map(name => join(root, runId, name));
  const before = files.map(file => readFileSync(file, 'utf8'));
  assert.deepEqual(await runShift(inspect, services), { ok: true, state: lost.state });
  assert.deepEqual(await runShift(resume, services), { ok: true, state: lost.state });
  assert.equal(calls.report, 1);
  for (let i = 0; i < 2; i++) {
    const exported = await runShift(exportReport, services);
    assert.ok('reportPath' in exported && exported.reportPath);
    assert.equal(exported.reportPath, join(root, runId, 'synthetic-shift-report.json'));
    assert.equal(readFileSync(exported.reportPath, 'utf8'), JSON.stringify({ syntheticTestFixture: true, state: lost.state }));
    assert.deepEqual(exported.state, lost.state);
  }
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), before);
  assert.deepEqual(calls.batch, batchCalls);
  assert.equal(calls.review, 1);
  assert.equal(calls.report, 3);
});

for (const resolved of [true, false]) {
  test(`interrupted investigation: ${resolved ? 'adopt terminal evidence' : 'leave unresolved starts uncertain'}`, async t => {
    temporaryState(t);
    const { services, calls } = mockShiftServices();
    await stopBefore(t, 'investigated', () => runShift(start, services));
    const pending = (await runShift(inspect, services)).state;
    assert.equal(pending.status, 'running');
    assert.equal(pending.passes[0].end, null);
    assert.equal(pending.investigation.receipt, null);
    assert.equal(pending.budget.reserved.modelStarts, 6);
    assert.deepEqual(pending.budget.actual, { executions: 6, confirmedModelStarts: 0, modelStartsUncertain: true, ...noWrites });
    const result = await runShift(resume, { ...services, async batch(command, batchId, intent) {
      const observation = await services.batch(command, batchId, intent);
      if (!resolved && command === 'inspect') {
        observation.investigations[1] = { ...observation.investigations[1], state: 'interrupted', outcome: null };
      }
      return observation;
    } });
    assert.equal(result.ok, resolved);
    assert.equal(result.state.status, resolved ? 'completed' : 'failed');
    assert.equal(result.state.failure, resolved ? null : 'investigation_unverified');
    assert.equal(result.state.investigation.receipt?.verified, resolved);
    assert.equal(result.state.passes[0].durationMs, null);
    assert.equal(result.state.budget.reserved.modelStarts, 6);
    assert.deepEqual(result.state.budget.actual, { executions: 42, confirmedModelStarts: resolved ? 6 : 4,
      modelStartsUncertain: !resolved, ...noWrites });
    const operations = ['start', 'investigate', 'inspect', ...Array(6).fill('collect')];
    assert.deepEqual(calls.batch.map(call => call.command), operations);
    assert.deepEqual(await runShift(resume, services), { ok: resolved, state: result.state });
    assert.deepEqual(calls.batch.map(call => call.command), operations);
    assert.equal(calls.report, 1);
  });
}

for (const resolved of [true, false]) {
  test(`interrupted capture: ${resolved ? 'adopt once without new models' : 'do not recreate missing evidence'}`, async t => {
    temporaryState(t);
    const { services, calls } = mockShiftServices();
    await stopBefore(t, 'captured', () => runShift(start, services));
    const pending = (await runShift(inspect, services)).state;
    assert.equal(pending.status, 'running');
    assert.equal(pending.passes[0].capture, null);
    assert.equal(pending.budget.reserved.executions, 6);
    assert.equal(pending.budget.actual.executions, 0);
    const result = await runShift(resume, { ...services, async batch(command, batchId, intent) {
      const observation = await services.batch(command, batchId, intent);
      return !resolved && command === 'inspect' ? { ...observation, samples: [] } : observation;
    } });
    assert.equal(result.ok, false);
    assert.equal(result.state.status, 'failed');
    assert.equal(result.state.failure, resolved ? 'investigation_unverified' : 'capture_unverified');
    assert.deepEqual(calls.batch.map(call => call.command), ['start', 'inspect', ...Array(resolved ? 6 : 0).fill('collect')]);
    assert.equal(result.state.budget.reserved.executions, resolved ? 42 : 6);
    assert.equal(result.state.budget.reserved.modelStarts, 0);
    assert.deepEqual(result.state.budget.actual, { executions: resolved ? 42 : 0, confirmedModelStarts: 0,
      modelStartsUncertain: false, ...noWrites });
  });
}

for (const operation of ['collect', 'inspect'] as const) {
  for (const fault of ['none', 'changed-child', 'changed-outcome', 'missing', 'failed'] as const) {
    test(`verified investigations on ${operation}: ${fault}`, async t => {
      temporaryState(t);
      const { services, calls, advance } = mockShiftServices();
      const recovery = operation === 'inspect';
      if (recovery) {
        await stopBefore(t, 'captured', () => runShift(start, services), 2);
        advance(1_000);
      }
      const result = await runShift(recovery ? resume : start, { ...services, async batch(command, batchId, intent) {
        const observation = await services.batch(command, batchId, intent);
        if (command === operation) {
          const children = observation.investigations;
          if (fault === 'changed-child') children[0].childId = children[1].childId;
          if (fault === 'changed-outcome') children[0].outcome = 'unsupported_evidence';
          if (fault === 'missing') children.pop();
          if (fault === 'failed') children[0] = { ...children[0], state: 'failed', outcome: null };
        }
        return observation;
      } });
      const { state } = result;
      assert.equal(state.investigation.receipt?.verified, true);
      assert.equal(state.investigation.receipt?.results[0].outcome, 'supported_diagnosis');
      assert.equal(state.budget.reserved.modelStarts, 6);
      assert.equal(state.budget.actual.confirmedModelStarts, 6);
      const operations = recovery ? ['start', 'investigate', 'collect', 'inspect'] : ['start', 'investigate', 'collect'];
      if (fault === 'none') {
        assert.equal(result.ok, true);
        assert.equal(state.status, 'completed');
        assert.equal(state.budget.actual.executions, 42);
        assert.equal(state.continuity.measuredMs, recovery ? 1_799_000 : 1_800_000);
        assert.equal(state.passes[1].durationMs, recovery ? null : 0);
        operations.push(...Array(5).fill('collect'));
      } else {
        assert.equal(result.ok, false);
        assert.equal(state.failure, 'capture_unverified');
        assert.equal(state.budget.reserved.executions, 12);
        assert.equal(state.budget.actual.executions, 6);
        assert.equal(state.passes[1].capture, null);
        assert.equal(state.passes[1].end, null);
      }
      assert.deepEqual(calls.batch.map(call => call.command), operations);
    });
  }
}

test('restart wall-clock rollback keeps the raw interruption but cannot complete the shift', async t => {
  const root = temporaryState(t);
  const { services, calls, advance } = mockShiftServices();
  await stopBefore(t, 'ended', () => runShift(start, services));
  const previous = (await runShift(inspect, services)).state;
  const operations = structuredClone(calls.batch);
  advance(0, -1);
  const result = await runShift(resume, services);
  assert.equal(result.state.failure, 'schedule_limit');
  assert.deepEqual(result.state.budget, previous.budget);
  assert.deepEqual(calls.batch, operations);
  assert.equal(result.state.continuity.measuredMs, previous.continuity.measuredMs);
  const [restart] = result.state.continuity.restarts;
  assert.equal(restart.gapMs, -1);
  assert.equal(Date.parse(restart.mark.at), Date.parse(previous.last.at) - 1);
  assert.deepEqual((await runShift(inspect, services)).state, result.state);

  const { payload } = JSON.parse(readFileSync(join(root, runId, 'state.json'), 'utf8')) as { payload: string };
  const journal = JSON.parse(payload) as Journal;
  assert.throws(() => validate({ ...journal, events: [...journal.events.slice(0, -1),
    { kind: 'ended', failure: null, mark: restart.mark }] }, id), unsafe);
  // Even another restart that restores the original clock cannot erase the first one.
  const recovered = { ...restart.mark, at: previous.last.at };
  assert.throws(() => validate({ ...journal, events: [...journal.events.slice(0, -1),
    { kind: 'restarted', mark: recovered }, { kind: 'ended', failure: null, mark: recovered }] }, id), unsafe);
});

test('the ledger rejects completion after a pre-start restart even when its recorded gap is zero', async t => {
  const root = temporaryState(t);
  await simulateShift(id, 'rehearsal', false);
  const { payload } = JSON.parse(readFileSync(join(root, runId, 'state.json'), 'utf8')) as { payload: string };
  const journal = JSON.parse(payload) as Journal;
  const index = journal.events.findIndex(event => event.kind === 'pass_finished');
  const mark = { ...journal.events[index].mark, at: new Date(Date.parse(journal.events[0].mark.at) - 1).toISOString() };
  journal.events[index].mark = mark;
  journal.events.splice(index + 1, 0, { kind: 'restarted', mark });
  const interrupted = validate({ ...journal, events: journal.events.slice(0, index + 2) }, id);
  assert.equal(interrupted.continuity.restarts[0].gapMs, 0);
  assert.equal(interrupted.continuity.restarts[0].mark.at, mark.at);
  assert.throws(() => validate(journal, id), unsafe);
});

for (const [label, monoOffset, wallOffset, completes] of [
  ['latest allowed slot', 30_000, 30_000, true],
  ['missed slot by 1ms', 30_001, 30_001, false],
  ['backward wall clock', 0, -300_001, false],
  ['forward wall jump without measured time', -300_000, 30_000, false],
  ['slightly early timer', -5, -5, true],
] as const) {
  test(`synthetic clock: ${label}`, async t => {
    temporaryState(t);
    const { services, calls, advance } = mockShiftServices();
    let first = true;
    const result = await runShift(start, { ...services, async sleep(ms) {
      if (!first) return services.sleep(ms);
      first = false;
      calls.sleep.push(ms);
      advance(ms + monoOffset, ms + wallOffset);
    } });
    assert.equal(result.ok, completes);
    assert.equal(result.state.failure, completes ? null : 'schedule_limit');
    if (completes) {
      assert.equal(result.state.passes[1].driftMs, monoOffset === -5 ? 1 : monoOffset);
      assert.equal(result.state.end?.elapsedMs, 1_800_000);
      if (monoOffset === -5) assert.equal(calls.sleep[1], 6);
    } else {
      assert.deepEqual(calls.batch.map(call => call.command), ['start', 'investigate']);
      assert.deepEqual(calls.sleep, [300_000]);
      assert.equal(result.state.status, 'failed');
      assert.equal(result.state.budget.caps.passes, 7);
      assert.equal(result.state.budget.reserved.passes, 1);
      assert.equal(result.state.budget.actual.executions, 6);
      assert.equal(result.state.continuity.measuredMs, 300_000 + monoOffset);
    }
  });
}

for (const [beforeReview, duringReview, reviewChecks, failure] of [
  [90_000, 30_000, 1, null],
  [90_000, 30_001, 1, 'schedule_limit'],
  [90_001, 0, 0, 'schedule_limit'],
] as const) {
  test(`synthetic deadline: ${beforeReview}ms before review and ${duringReview}ms during review`, async t => {
    temporaryState(t);
    const { services, calls, advance } = mockShiftServices();
    const result = await runShift({ ...start, review: true }, { ...services,
      progress(pass) {
        services.progress(pass);
        if (pass.index === 6) advance(beforeReview);
      },
      async review() { advance(duringReview); return services.review(); },
    });
    assert.equal(result.ok, failure === null);
    assert.equal(result.state.status, failure ? 'failed' : 'completed');
    assert.equal(result.state.failure, failure);
    assert.equal(result.state.end?.elapsedMs, 1_800_000 + beforeReview + duringReview);
    assert.equal(calls.review, reviewChecks);
    assert.equal(result.state.budget.caps.reviewChecks, 1);
    assert.equal(result.state.budget.reserved.reviewChecks, reviewChecks);
    assert.equal(result.state.review.evidence?.status ?? null, reviewChecks ? 'available' : null);
    assert.equal(result.state.budget.actual.executions, 42);
  });
}

test('the ledger orders first and last seen within a group without reordering captured samples', async () => {
  const intent = { at: '2026-01-01T00:00:00.000Z', pid: process.pid, elapsedMs: 0, sessionMs: 0 };
  const firstSeen = '2026-01-01T00:00:00.001Z';
  const lastSeen = '2026-01-01T00:00:00.002Z';
  const capture = { ...intent, at: lastSeen, elapsedMs: 2, sessionMs: 2 };
  const { samples } = await mockShiftServices().services.batch('start', 'synthetic-batch', intent);
  const occurrences = samples.filter(sample => sample.group === 0);
  occurrences[0].at = lastSeen;
  occurrences[1].at = firstSeen;
  const journal: Journal = { schema: 1, id, profile: 'rehearsal', reviewOptIn: false, events: [
    { kind: 'started', mark: intent }, { kind: 'capture_reserved', mark: intent }, { kind: 'captured', mark: capture, samples },
  ] };
  const state = validate(journal, id);
  assert.deepEqual(state.groups.map(g => [g.count, g.suppressedAlerts, g.firstSeen, g.lastSeen]), [
    [2, 1, firstSeen, lastSeen], [1, 0, intent.at, intent.at], [2, 1, intent.at, intent.at],
  ]);
  assert.deepEqual(state.samples.filter(sample => sample.group === 0).map(sample => sample.at), [lastSeen, firstSeen]);
});

test('malformed capture samples spend the reservation but earn no execution receipts', async t => {
  temporaryState(t);
  for (const fault of ['duplicate', 'bad-id', 'bad-time', 'bad-digest', 'bad-group', 'extra-key', 'changed-prior']) {
    const { services, calls } = mockShiftServices();
    const prior = fault === 'changed-prior';
    const result = await runShift({ ...start, id: `synthetic-${fault}` }, { ...services, async batch(command, batchId, intent) {
      const observation = await services.batch(command, batchId, intent);
      const { samples } = observation;
      if (command === 'start' && !prior) {
        const first = samples[0];
        if (fault === 'duplicate') samples[1].id = first.id;
        if (fault === 'bad-id') first.id = '../outside';
        if (fault === 'bad-time') first.at = '2025-12-31T23:59:59.999Z';
        if (fault === 'bad-digest') first.digest = 'not-a-digest';
        if (fault === 'bad-group') first.group = 0;
        if (fault === 'extra-key') Object.assign(first, { extra: 'synthetic canary' });
      }
      if (command === 'collect' && prior) samples[0].digest = '0'.repeat(64);
      return observation;
    } });
    assert.equal(result.ok, false, fault);
    assert.equal(result.state.status, 'failed', fault);
    assert.equal(result.state.failure, 'capture_unverified', fault);
    assert.equal(result.state.passes.at(-1)?.end, null, fault);
    assert.equal(result.state.passes.at(-1)?.capture, null, fault);
    assert.equal(result.state.budget.reserved.executions, prior ? 12 : 6, fault);
    assert.equal(result.state.budget.reserved.modelStarts, prior ? 6 : 0, fault);
    assert.deepEqual(result.state.budget.actual, { executions: prior ? 6 : 0, confirmedModelStarts: prior ? 6 : 0,
      modelStartsUncertain: false, ...noWrites }, fault);
    assert.deepEqual(calls.batch.map(call => call.command), prior ? ['start', 'investigate', 'collect'] : ['start'], fault);
  }
});

test('unsafe shift IDs are rejected before creating state or calling services', async t => {
  const root = temporaryState(t);
  const { calls, services } = mockShiftServices();
  for (const invalid of ['', '../outside', 'a/b', 'a\\b', '.hidden', 'id\n', 'a'.repeat(59)]) {
    await assert.rejects(runShift({ ...start, id: invalid }, services), unsafe);
  }
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(calls.batch, []);
  assert.equal(calls.review + calls.report, 0);
});

test('store refuses competing writers and corrupt timelines but repairs a torn suffix', async t => {
  const root = temporaryState(t);
  const state = await simulateShift(id);
  const { calls, services } = mockShiftServices();
  const timeline = join(root, runId, 'timeline.jsonl');
  const original = readFileSync(timeline, 'utf8');
  const lease = new RunStore(runId, 'resume');
  try {
    assert.deepEqual((await runShift(inspect, services)).state, state);
    await assert.rejects(runShift(resume, services), /Run is busy/);
    await assert.rejects(runShift(exportReport, services), /Run is busy/);
    assert.equal(readFileSync(timeline, 'utf8'), original);
  } finally { lease.close(); }

  writeFileSync(timeline, original.slice(0, -10));
  assert.deepEqual((await runShift(resume, services)).state, state);
  assert.equal(readFileSync(timeline, 'utf8'), original);
  const corrupt = `${original}{"kind":"synthetic-corruption"}\n`;
  writeFileSync(timeline, corrupt);
  await assert.rejects(runShift(resume, services), /Corrupt or stale timeline/);
  await assert.rejects(runShift(exportReport, services), /Corrupt or stale timeline/);
  assert.equal(readFileSync(timeline, 'utf8'), corrupt);
  assert.deepEqual(calls.batch, []);
  assert.equal(calls.review + calls.report, 0);
});

test('checksum and journal validation reject tampered state without granting completion or spend', async t => {
  const root = temporaryState(t);
  await simulateShift(id);
  const { calls, services } = mockShiftServices();
  const path = join(root, runId, 'state.json');
  const original = readFileSync(path, 'utf8');
  const envelope = JSON.parse(original) as { checksum: string; payload: string };
  const journal = JSON.parse(envelope.payload) as Journal;
  const tampered = JSON.stringify({ ...envelope, payload: JSON.stringify({ ...journal, id: 'synthetic-tamper' }) });
  writeFileSync(path, tampered);
  await assert.rejects(runShift(inspect, services), /Corrupt run state checksum/);
  await assert.rejects(runShift(resume, services), /Corrupt run state checksum/);
  assert.equal(readFileSync(path, 'utf8'), tampered);

  writeFileSync(path, original);
  const unearned = structuredClone(journal);
  const receipt = unearned.events.find(event => event.kind === 'investigated');
  assert.ok(receipt?.kind === 'investigated');
  receipt.results[0] = { ...receipt.results[0], state: 'interrupted', outcome: null };
  for (const invalid of [{ ...journal, events: [journal.events[0], journal.events.at(-1)] }, unearned]) {
    const store = new RunStore(runId, 'resume');
    try { store.save(invalid); } finally { store.close(); }
    const saved = readFileSync(path, 'utf8');
    await assert.rejects(runShift(inspect, services), unsafe);
    await assert.rejects(runShift(resume, services), unsafe);
    assert.equal(readFileSync(path, 'utf8'), saved);
  }
  assert.deepEqual(calls.batch, []);
  assert.equal(calls.review + calls.report, 0);
});
