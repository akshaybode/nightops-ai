import { createHash } from 'node:crypto';
import { requireRun } from '../store.ts';

export const profiles = {
  rehearsal: { cadenceMs: 300_000, passes: 7, label: 'Rehearsal' },
  overnight: { cadenceMs: 900_000, passes: 27, label: 'Overnight' },
} as const;
export type Profile = keyof typeof profiles;
export const driftMs = 30_000;
export const tailMs = 120_000;
export const batchSize = 6;
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const batchIdFor = (id: string) => `shift-batch-${hash(['shift', 1, id]).slice(0, 52)}`;
export const validId = (id: unknown): id is string => typeof id === 'string' && id.length <= 58 &&
  /^[A-Za-z0-9]/.test(id) && !/[^A-Za-z0-9_-]/.test(id);
export const isProfile = (value: unknown): value is Profile => value === 'rehearsal' || value === 'overnight';
export function check(ok: unknown): asserts ok { requireRun(ok, 'Unsafe or inconsistent shift evidence'); }
export function shape(value: unknown, ...keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
const integer = (value: unknown, min = 0) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && value.length === 64;
const utc = (value: unknown) => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export const groups = [
  { job: 'daily-import', incidentId: 'B01', perPass: 2, clues: ['missing_final_cursor', 'type_error', 'prior_batch_unchanged'] },
  { job: 'reconcile-import', incidentId: 'B01', perPass: 1, clues: ['missing_final_cursor', 'type_error', 'prior_batch_unchanged'] },
  { job: 'daily-import', incidentId: 'B05', perPass: 2, clues: ['generic_fetch_failure', 'missing_status_and_timing'] },
] as const;
export const fingerprint = (index: number) => {
  const { job, incidentId } = groups[index];
  return hash([1, 'nightops-ai', job, 'sample/importer.ts#importPages',
    ...(incidentId === 'B01' ? ['pagination', 'TypeError'] : ['upstream', 'UpstreamFetchError'])]);
};
export const childIdFor = (id: string, group: number) => hash(['nightops-batch-child', 1, id, fingerprint(group)]);

export type Sample = { id: string; at: string; group: number | null; digest: string };
export type Investigation = { state: 'pending' | 'failed' | 'interrupted' | 'finished';
  outcome: 'supported_diagnosis' | 'ambiguous_upstream' | 'unsupported_evidence' | null; childId: string | null };
export const priorHead = '8f52b3d0fdb265473f888847344d0e2e5292b9d3';
type TestCounts = { pass: number; fail: number };
export type PriorReview = { status: 'available'; pr: 1; head: typeof priorHead; base: string; runId: number;
  sonar: 'OK' | 'ERROR'; gate: 'passed' | 'blocked'; releaseBlocked: true; missingCoverage?: true;
  red: TestCounts; green: TestCounts; suite: TestCounts & { files: number; suites: number } } | { status: 'unavailable' };
export type Mark = { at: string; pid: number; elapsedMs: number; sessionMs: number };
export const restartRolledBack = (startAt: string, restart: { mark: Mark; gapMs: number }) =>
  restart.gapMs < 0 || restart.mark.at < startAt;
type Failure = 'capture_unverified' | 'schedule_limit' | 'investigation_unverified';
export type Event = ({ kind: 'started' | 'restarted' | 'capture_reserved' | 'investigation_reserved' | 'review_reserved' | 'pass_finished' } |
  { kind: 'captured'; samples: Sample[] } | { kind: 'investigated'; results: Investigation[]; verified: boolean } |
  { kind: 'reviewed'; evidence: PriorReview } | { kind: 'ended'; failure: Failure | null }) & { mark: Mark };
export type Journal = { schema: 1; id: string; profile: Profile; reviewOptIn: boolean; events: Event[] };
type Pass = { index: number; targetMs: number; intent: Mark; capture: { mark: Mark; samples: Sample[] } | null; end: Mark | null;
  durationMs: number | null; driftMs: number; metrics: { added: number; unique: number; healthy: number; failed: number;
    alerts: number; suppressedAlerts: number; suppressedReplays: 0 } | null };

export function safeReview(input: unknown): PriorReview {
  try {
    const missing = !!input && Object.hasOwn(input, 'missingCoverage');
    shape(input, 'status', 'pr', 'head', 'base', 'runId', 'sonar', 'gate', 'releaseBlocked',
      ...(missing ? ['missingCoverage'] : []), 'red', 'green', 'suite');
    const { status, pr, head, base, runId, sonar, gate, releaseBlocked, missingCoverage, red, green, suite } = input;
    shape(red, 'pass', 'fail');
    shape(green, 'pass', 'fail');
    shape(suite, 'pass', 'fail', 'files', 'suites');
    check(status === 'available' && pr === 1 && head === priorHead && typeof base === 'string' &&
      base.length === 40 && !/[^a-f0-9]/.test(base) && base !== head && integer(runId, 1) &&
      (sonar === 'OK' || sonar === 'ERROR') && (gate === 'blocked' || (gate === 'passed' && sonar === 'OK' && !missing)) &&
      releaseBlocked === true && (!missing || missingCoverage === true) && red.pass === 3 && red.fail === 1 &&
      green.pass === 4 && green.fail === 0 && integer(suite.pass, 33) && suite.fail === 0 &&
      integer(suite.files, 1) && Number(suite.files) <= Number(suite.pass) && integer(suite.suites));
    return { status, pr, head, base, runId: Number(runId), sonar, gate, releaseBlocked,
      ...(missing ? { missingCoverage: true as const } : {}), red: { pass: red.pass, fail: red.fail },
      green: { pass: green.pass, fail: green.fail },
      suite: { pass: Number(suite.pass), fail: suite.fail, files: Number(suite.files), suites: Number(suite.suites) } };
  } catch { return { status: 'unavailable' }; }
}

export function validate(input: unknown, id: string) {
  shape(input, 'schema', 'id', 'profile', 'reviewOptIn', 'events');
  check(input.schema === 1 && validId(id) && input.id === id && isProfile(input.profile) &&
    typeof input.reviewOptIn === 'boolean' && Array.isArray(input.events));
  const journal = input as Journal;
  const profile = profiles[journal.profile];
  const durationMs = (profile.passes - 1) * profile.cadenceMs;
  check(journal.events.length >= 1 && journal.events.length <= profile.passes * 3 + 23);
  const batchId = batchIdFor(id);
  const passes: Pass[] = [];
  const samples: Sample[] = [];
  const seen = new Set<string>();
  const restarts: { mark: Mark; gapMs: number; previousPid: number }[] = [];
  let investigationIntent: Mark | null = null;
  let investigation: Extract<Event, { kind: 'investigated' }> | null = null;
  let reviewIntent: Mark | null = null;
  let review: PriorReview | null = null;
  let terminal: Extract<Event, { kind: 'ended' }> | null = null;
  let start: Mark | undefined;
  let last: Mark | undefined;
  let segment: Mark | undefined;
  let passSegment: Mark | undefined;
  let measuredMs = 0;
  let betweenPasses: number | null = null;
  const gaps: (number | null)[] = [];
  for (const event of journal.events) {
    check(event && !terminal);
    const { mark, kind } = event;
    shape(mark, 'at', 'pid', 'elapsedMs', 'sessionMs');
    check(utc(mark.at) && integer(mark.pid, 1) && integer(mark.elapsedMs) && integer(mark.sessionMs) &&
      (kind === 'started') === !last);
    const extra = kind === 'captured' ? ['samples'] : kind === 'investigated' ? ['results', 'verified'] :
      kind === 'reviewed' ? ['evidence'] : kind === 'ended' ? ['failure'] : [];
    shape(event, 'kind', 'mark', ...extra);
    if (kind === 'started') {
      check(mark.elapsedMs === 0 && mark.sessionMs === 0);
      segment = start = mark;
    } else if (kind === 'restarted') {
      check(start && last && restarts.length < 16 && mark.sessionMs === 0 && mark.elapsedMs ===
        Math.max(last.elapsedMs, Date.parse(mark.at) - Date.parse(start.at)));
      restarts.push({ mark, gapMs: Date.parse(mark.at) - Date.parse(last.at), previousPid: last.pid });
      segment = mark;
      betweenPasses = null;
    } else {
      check(segment && last && mark.pid === segment.pid && mark.sessionMs >= last.sessionMs &&
        mark.elapsedMs === segment.elapsedMs + mark.sessionMs);
      measuredMs += mark.sessionMs - last.sessionMs;
    }
    const pass = passes.at(-1);
    const allPasses = passes.length === profile.passes && !!pass?.end;
    const within = (limit: number) => {
      check(start && segment);
      const wall = Date.parse(mark.at) - Date.parse(start.at);
      // A later segment cannot hide an earlier restart that went backward.
      const startAt = start.at;
      return !restarts.some(restart => restartRolledBack(startAt, restart)) &&
        mark.elapsedMs <= limit && wall >= 0 && wall <= limit && (!last || mark.at >= last.at) &&
        Math.abs(wall - mark.elapsedMs) <= driftMs &&
        Math.abs(Date.parse(mark.at) - Date.parse(segment.at) - mark.sessionMs) <= driftMs;
    };
    switch (kind) {
      case 'started': case 'restarted': break;
      case 'capture_reserved': {
        const index = passes.length;
        const targetMs = index * profile.cadenceMs;
        check(index < profile.passes && (!pass || pass.end) && mark.elapsedMs >= targetMs && within(targetMs + driftMs));
        gaps.push(betweenPasses === null ? null : mark.sessionMs - betweenPasses);
        passSegment = segment;
        passes.push({ index, targetMs, intent: mark, capture: null, end: null, metrics: null, durationMs: null,
          driftMs: mark.elapsedMs - targetMs });
        break;
      }
      case 'captured': {
        check(pass && !pass.capture && Array.isArray(event.samples) && event.samples.length === batchSize);
        const counts = [0, 0, 0, 0];
        for (const sample of event.samples) {
          shape(sample, 'id', 'at', 'group', 'digest');
          check(typeof sample.id === 'string' && sample.id.length === 36 &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sample.id) &&
            !seen.has(sample.id) && utc(sample.at) && sample.at >= pass.intent.at && sample.at <= mark.at && hex(sample.digest));
          const g = sample.group;
          check(g === null || g === 0 || g === 1 || g === 2);
          counts[g ?? 3]++;
          seen.add(sample.id);
          samples.push(sample);
        }
        check(counts[3] === 1 && groups.every((group, i) => counts[i] === group.perPass));
        pass.capture = { mark, samples: event.samples };
        const failures = samples.filter(sample => sample.group !== null);
        const alerts = new Set(failures.map(sample => sample.group)).size;
        pass.metrics = { added: event.samples.length, unique: samples.length, healthy: samples.length - failures.length,
          failed: failures.length, alerts, suppressedAlerts: failures.length - alerts, suppressedReplays: 0 };
        break;
      }
      case 'investigation_reserved':
        check(!investigationIntent && pass?.index === 0 && pass.capture && !pass.end && segment === start && within(driftMs));
        investigationIntent = mark;
        break;
      case 'investigated':
        check(investigationIntent && !investigation && pass?.index === 0 && !pass.end && Array.isArray(event.results) &&
          event.results.length === groups.length && typeof event.verified === 'boolean');
        for (const [i, result] of event.results.entries()) {
          shape(result, 'state', 'outcome', 'childId');
          check(result.state === 'pending' || result.state === 'interrupted' || result.state === 'failed' || result.state === 'finished');
          check(result.childId === (result.state === 'pending' ? null : childIdFor(batchId, i)));
          check(result.state === 'finished' ? result.outcome === 'unsupported_evidence' ||
            result.outcome === (i === 2 ? 'ambiguous_upstream' : 'supported_diagnosis') : result.outcome === null);
        }
        check(!event.verified || event.results.every(result => result.state === 'finished'));
        investigation = event;
        break;
      case 'pass_finished':
        check(pass?.capture && !pass.end && (!investigationIntent || investigation));
        pass.end = mark;
        pass.durationMs = passSegment === segment ? mark.sessionMs - pass.intent.sessionMs : null;
        betweenPasses = mark.sessionMs;
        break;
      case 'review_reserved':
        check(journal.reviewOptIn && !reviewIntent && allPasses && within(durationMs + tailMs - driftMs));
        reviewIntent = mark;
        break;
      case 'reviewed': {
        check(reviewIntent && !review);
        const safe = safeReview(event.evidence);
        check(JSON.stringify(safe) === JSON.stringify(event.evidence));
        review = safe;
        break;
      }
      case 'ended':
        check(event.failure === 'capture_unverified' ? pass && !pass.capture : event.failure === 'schedule_limit' ||
          (allPasses && (!journal.reviewOptIn || review) && (investigation?.verified ? event.failure === null :
            event.failure === 'investigation_unverified')));
        if (event.failure === null || event.failure === 'investigation_unverified') {
          check(mark.elapsedMs >= durationMs && within(durationMs + tailMs));
        }
        terminal = event;
        break;
      default: check(false);
    }
    last = mark;
  }
  check(start && last);
  const lastPass = passes.at(-1);
  const dossiers = groups.map((group, i) => {
    const occurrences = samples.filter(sample => sample.group === i).map(sample => sample.at)
      .sort((left, right) => Date.parse(left) - Date.parse(right));
    const result = investigation?.results[i] ?? { state: 'pending', outcome: null, childId: null } as const;
    const decision = i === 2 ? 'human-escalation' : result.outcome === 'supported_diagnosis' ? 'proof-required' : 'human-review';
    const reason = i === 2 ? 'upstream_cause_not_distinguished' : result.outcome === 'supported_diagnosis' ?
      'cursor_diagnosis_no_verified_fix' : 'insufficient_investigation_evidence';
    return { ...group, fingerprint: fingerprint(i), firstSeen: occurrences[0] ?? null, lastSeen: occurrences.at(-1) ?? null,
      count: occurrences.length, suppressedAlerts: Math.max(0, occurrences.length - 1), decision, reason,
      escalation: i === 2 ? 'request_source_status_and_timing' : 'require_trusted_reproduction_and_review', investigation: result };
  });
  return {
    id, schema: 1 as const, profile: journal.profile, label: profile.label, batchId, durationMs, cadenceMs: profile.cadenceMs,
    status: terminal ? terminal.failure ? 'failed' : 'completed' : 'running', failure: terminal?.failure ?? null,
    start, end: terminal?.mark ?? null, last, passes, samples, groups: dossiers, metrics: passes.findLast(pass => pass.metrics)?.metrics ?? null,
    budget: { caps: { batches: 1, passes: profile.passes, executions: profile.passes * batchSize, modelStarts: 6,
      reviewChecks: journal.reviewOptIn ? 1 : 0, paidINR: 0, editorTurns: 0, gitWrites: 0, prsCreated: 0,
      driftMs, durationMs: durationMs + tailMs },
    reserved: { batches: passes.length ? 1 : 0, passes: passes.length, executions: passes.length * batchSize,
      modelStarts: investigationIntent ? 6 : 0, reviewChecks: reviewIntent ? 1 : 0 },
    actual: { executions: samples.length, confirmedModelStarts: (investigation?.results.filter(r => r.state === 'finished').length ?? 0) * 2,
      modelStartsUncertain: !!investigationIntent && !investigation?.verified, paidINR: 0, editorTurns: 0, gitWrites: 0, prsCreated: 0 } },
    investigation: { intent: investigationIntent, receipt: investigation, neverResumeModels: true },
    review: { optedIn: journal.reviewOptIn, intent: reviewIntent, evidence: review, provenance: 'prior B01 PR 1 only' },
    continuity: { evidenceOnly: true, rehearsal: journal.profile === 'rehearsal', measuredMs, restarts, betweenPassGapsMs: gaps,
      firstPassAt: passes[0]?.intent.at ?? null, lastPassAt: lastPass?.end?.at ?? null },
  } as const;
}
