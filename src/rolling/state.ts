import { createHash } from 'node:crypto';
import { jobsPerPass, rollingPassCount } from '../ingestion/capture.ts';
import { callsPerRollingGroup, rollingCallBudget, type runRollingBatch } from '../ingestion/pipeline.ts';
import { groupBatch } from '../ingestion/sentinel.ts';
import { requireRun } from '../store.ts';
import { clockToleranceMs, initialClock, intervalMs, maxLatenessMs, passWindowMs, pauseMs, plannedOffset, validBootId,
  watchdogMs, type Clock, type Profile } from './cadence.ts';

export { pauseMs } from './cadence.ts';

type Snapshot = Awaited<ReturnType<typeof runRollingBatch>>;
type Incident = Snapshot['report']['incidents'][number];
type PassSeal = { startedAt: string; finishedAt: string; digest: string };
export type RollingState = {
  schema: 2; kind: 'rolling'; id: string; batchId: string; startedAt: string;
  profile: Profile; resumed: boolean | null; clock: Clock | null;
  completed: PassSeal[]; activeAt: string | null;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
const elapsed = (start: string, end: string) => Date.parse(end) - Date.parse(start);
const utc = (value: unknown): value is string => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function shape(value: unknown, keys: readonly string[]) {
  requireRun(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid rolling state');
  const row = value as Record<string, unknown>;
  requireRun(Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)), 'Invalid rolling fields');
  return row;
}

const batchIdFor = (id: string) => digest(['nightops-rolling-batch', 1, id]);

export function initialRollingState(id: string, profile: Profile = 'quick'): RollingState {
  const batchId = batchIdFor(id);
  requireRun(batchId !== id, 'Rolling ID collides with the batch ID');
  const clock = profile === 'overnight' ? initialClock() : null;
  return { schema: 2, kind: 'rolling', id, batchId, startedAt: clock?.at ?? now(), profile, resumed: false,
    clock, completed: [], activeAt: null };
}

function readProfile(value: unknown): Record<string, unknown> {
  const fields = ['schema', 'kind', 'id', 'batchId', 'startedAt', 'completed', 'activeAt'];
  requireRun(value !== null && typeof value === 'object' && 'schema' in value, 'Invalid rolling state');
  // Only the historical schema has an implicit profile, and it was always quick.
  if (value.schema === 1) return { ...shape(value, fields), profile: 'quick', resumed: null, clock: null };
  const row = shape(value, [...fields, 'profile', 'resumed', 'clock']);
  requireRun(row.schema === 2, 'Invalid rolling schema');
  return row;
}

function readPassStart(profile: Profile, epoch: string, index: number, at: unknown, earliest: number) {
  requireRun(utc(at) && Date.parse(at) >= earliest, 'Invalid rolling pass start');
  if (profile === 'overnight') {
    const drift = elapsed(epoch, at) - plannedOffset(index + 1);
    requireRun(drift >= 0 && drift <= maxLatenessMs, 'Invalid overnight pass drift');
  }
  return at;
}

function readCompleted(passes: unknown[], profile: Profile, startedAt: string) {
  let earliest = Date.parse(startedAt);
  return passes.map((value, index): PassSeal => {
    const pass = shape(value, ['startedAt', 'finishedAt', 'digest']);
    const start = readPassStart(profile, startedAt, index, pass.startedAt, earliest);
    requireRun(utc(pass.finishedAt) && pass.finishedAt >= start &&
      typeof pass.digest === 'string' && pass.digest.length === 64 && !/[^a-f0-9]/.test(pass.digest),
    'Invalid completed rolling pass');
    if (profile === 'overnight') requireRun(elapsed(startedAt, pass.finishedAt) <= plannedOffset(index + 1) + passWindowMs,
      'Invalid overnight pass duration');
    earliest = Date.parse(pass.finishedAt) + (profile === 'quick' ? pauseMs : 0);
    return { startedAt: start, finishedAt: pass.finishedAt, digest: pass.digest };
  });
}

function readClock(input: unknown, state: Omit<RollingState, 'clock'>): Clock | null {
  if (state.profile === 'quick') {
    requireRun(input === null, 'Unexpected quick rolling clock');
    return null;
  }
  const { at, observedMs, bootId, originMonoMs } = shape(input, ['at', 'observedMs', 'bootId', 'originMonoMs']);
  requireRun(validBootId(bootId) && typeof originMonoMs === 'number' && Number.isSafeInteger(originMonoMs) &&
    originMonoMs >= 0, 'Invalid overnight clock origin');
  const last = state.completed.at(-1)?.finishedAt ?? state.startedAt;
  const startedPasses = state.completed.length + Number(state.activeAt !== null);
  requireRun(utc(at) && at >= (state.activeAt ?? last) && typeof observedMs === 'number' &&
    Number.isSafeInteger(observedMs) && observedMs >= plannedOffset(Math.max(1, startedPasses)), 'Invalid overnight clock checkpoint');
  const wallMs = elapsed(state.startedAt, at);
  requireRun(Math.max(wallMs, observedMs) <= watchdogMs && observedMs <= wallMs + clockToleranceMs,
    'Invalid overnight elapsed time');
  if (state.completed.length === rollingPassCount) requireRun(at === last, 'Invalid overnight completion clock');
  return { at, observedMs, bootId, originMonoMs };
}

export function readRollingState(value: unknown, id: string): RollingState {
  const row = readProfile(value);
  const { batchId, startedAt, profile, resumed } = row;
  requireRun(row.kind === 'rolling' && row.id === id && batchId === batchIdFor(id) && batchId !== id && utc(startedAt) &&
    Array.isArray(row.completed) && row.completed.length <= rollingPassCount, 'Invalid rolling progress');
  requireRun(profile === 'quick' || profile === 'overnight', 'Invalid rolling profile');
  requireRun(typeof resumed === 'boolean' || (profile === 'quick' && resumed === null), 'Invalid rolling history');
  const completed = readCompleted(row.completed, profile, startedAt);
  const last = completed.at(-1);
  const earliest = last ? Date.parse(last.finishedAt) + (profile === 'quick' ? pauseMs : 0) : Date.parse(startedAt);
  const activeAt = row.activeAt === null ? null : readPassStart(profile, startedAt, completed.length, row.activeAt, earliest);
  requireRun(activeAt === null || completed.length < rollingPassCount, 'Invalid rolling pass intent');
  const identity = { schema: 2, kind: 'rolling', id, batchId, startedAt, profile, resumed, completed, activeAt } as const;
  return { ...identity, clock: readClock(row.clock, identity) };
}

export function planRollingInvestigations<T extends Pick<Incident, 'fingerprint' | 'investigation'>>(
  incidents: readonly T[], reserved: number,
) {
  const pending = incidents.filter(incident => incident.investigation.state !== 'finished');
  const reason = pending.some(incident => incident.investigation.state !== 'pending') ? 'unconfirmed-investigation' :
    !Number.isInteger(reserved) || reserved < 0 || reserved % callsPerRollingGroup !== 0 ||
    reserved + pending.length * callsPerRollingGroup > rollingCallBudget ? 'model-budget' : null;
  return { pending, reason, next: reason ? undefined : pending[0]?.fingerprint };
}

function passDrift(state: RollingState, pass: number, startedAt: string) {
  if (state.profile === 'quick') return {};
  const offset = plannedOffset(pass);
  return { plannedAt: new Date(Date.parse(state.startedAt) + offset).toISOString(),
    driftMs: elapsed(state.startedAt, startedAt) - offset };
}

function describePass(state: RollingState, batch: Snapshot, seen: Set<string>, index: number) {
  const saved = state.completed[index];
  const startedAt = saved?.startedAt ?? state.activeAt;
  const finishedAt = saved?.finishedAt ?? null;
  const records = batch.records.slice(index * jobsPerPass, (index + 1) * jobsPerPass);
  const lastAt = records[records.length - 1].at;
  requireRun(startedAt && records.every((record, i) => record.at >= (records[i - 1]?.at ?? startedAt)) &&
    (!finishedAt || lastAt <= finishedAt), 'Invalid rolling capture timestamps');
  const { groups, totals } = groupBatch(records);
  const newGroups = groups.filter(group => !seen.has(group.fingerprint));
  newGroups.forEach(group => seen.add(group.fingerprint));
  const bindings = newGroups.map(group => batch.bindings.find(binding => binding.fingerprint === group.fingerprint));
  requireRun(bindings.every(binding => !binding || (binding.intendedAt >= lastAt &&
    (!finishedAt || binding.intendedAt <= finishedAt))), 'Invalid rolling investigation timestamps');
  const seal = digest([records, bindings.map(binding => [binding?.fingerprint, binding?.receipt?.digest])]);
  if (saved) requireRun(bindings.every(binding => binding?.receipt) && saved.digest === seal, 'Completed rolling pass changed');
  const pass = index + 1;
  return { seal, pass: {
    pass, startedAt, finishedAt, ...passDrift(state, pass, startedAt), elapsedMs: elapsed(startedAt, finishedAt ?? lastAt),
    jobCount: totals.unique, failures: totals.failed, repeatFailures: totals.failed - newGroups.length,
    reservedModelCalls: bindings.filter(Boolean).length * callsPerRollingGroup,
    jobs: records.map(record => ({ job: record.job, requestId: record.requestId, at: record.at, outcome: record.outcome,
      ...(record.outcome === 'failed' ? { incidentId: record.incidentId, code: record.code } : {}) })),
    newGroups: newGroups.map(group => {
      const incident = batch.report.incidents.find(item => item.fingerprint === group.fingerprint);
      requireRun(incident, 'Missing rolling incident');
      return publicIncident(incident);
    }),
  } };
}

function describeCadence(state: RollingState) {
  const timing = state.resumed === null ? 'unknown' : state.resumed ? 'resumed' : 'continuous';
  const common = { profile: state.profile, timing, plannedPasses: rollingPassCount };
  if (state.profile === 'quick') return { ...common, exercise: 'Short live late-arrival exercise (not overnight)', pauseMs };
  return { ...common, exercise: 'Live overnight late-arrival exercise', intervalMs, maxLatenessMs, passWindowMs, watchdogMs,
    observedMs: state.clock?.observedMs };
}

export function rollingProgress(state: RollingState, batch: Snapshot) {
  const done = state.completed.length;
  const captured = batch.records.length / jobsPerPass;
  requireRun(batch.report.id === state.batchId && Number.isInteger(captured) && captured >= done &&
    captured <= done + Number(state.activeAt !== null), 'Rolling ledger and progress disagree');
  const seen = new Set<string>();
  const passes = Array.from({ length: captured }, (_, index) => describePass(state, batch, seen, index));
  const reservedModelCalls = batch.bindings.length * callsPerRollingGroup;
  const plan = planRollingInvestigations(batch.report.incidents, reservedModelCalls);
  const reason = state.activeAt && captured === done ? 'unconfirmed-capture' :
    !batch.report.ok ? 'unconfirmed-investigation' : plan.reason;
  const status = reason ? 'blocked' : done === rollingPassCount ? 'complete' : 'ready';
  const finishedAt = status === 'complete' ? state.completed[done - 1].finishedAt : null;
  const lastAt = finishedAt ?? (state.activeAt ? batch.records.at(-1)?.at : undefined);
  return {
    next: reason ? undefined : plan.next,
    activeSeal: captured > done ? passes.at(-1)?.seal : undefined,
    summary: {
      ok: !reason, status, reason, id: state.id, batchId: state.batchId,
      ...describeCadence(state),
      startedAt: state.startedAt, finishedAt,
      elapsedMs: elapsed(state.startedAt, [state.startedAt, state.activeAt, lastAt, state.completed.at(-1)?.finishedAt, state.clock?.at]
        .reduce<string>((latest, at) => at && at > latest ? at : latest, state.startedAt)),
      completedPasses: done, activePass: state.activeAt ? { pass: done + 1, startedAt: state.activeAt } : null,
      passes: passes.map(row => row.pass), pending: plan.pending.map(publicIncident),
      totals: { jobs: batch.report.metrics.unique, healthy: batch.report.metrics.healthy, failures: batch.report.metrics.failed,
        newGroups: batch.report.metrics.alerts, repeatFailures: batch.report.metrics.suppressedAlerts,
        reservedModelCalls, modelCallBudget: rollingCallBudget },
    },
  };
}

function publicIncident(incident: Incident) {
  return { fingerprint: incident.fingerprint, incidentId: incident.incidentId, job: incident.job, code: incident.signature.code,
    decision: incident.decision, investigation: incident.investigation.state, outcome: incident.investigation.outcome };
}
