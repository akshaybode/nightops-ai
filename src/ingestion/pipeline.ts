import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireRun, RunStore } from '../store.ts';
import { captureBatch, captureRollingPass, jobsPerPass, rollingCapturePlan, rollingPassCount, type JobRecord } from './capture.ts';
import { groupBatch, type FailureGroup, type SentinelResult } from './sentinel.ts';

type Command = 'start' | 'collect' | 'replay' | 'inspect' | 'investigate';
type Outcome = 'supported_diagnosis' | 'ambiguous_upstream' | 'unsupported_evidence';
type Receipt = { digest: string; outcome: Outcome };
type Binding = {
  fingerprint: string;
  childId: string;
  incidentId: FailureGroup['incidentId'];
  intendedAt: string;
  started: string | null;
  receipt: Receipt | null;
  blocked: boolean;
};
type Ledger = { schema: 1; kind: 'batch' | 'rolling-batch'; id: string; records: readonly JobRecord[]; bindings: Binding[] };
type RollingOperation = { command: 'start' | 'inspect' } | { command: 'collect'; pass: number } |
  { command: 'investigate'; pass: number; fingerprint: string };
export const callsPerRollingGroup = 2;
export const rollingCallBudget = 6;
type Child = { started: string; receipt: Receipt | null };
type Investigation = { state: 'pending' | 'interrupted' | 'failed' | 'finished'; outcome?: Outcome; childId?: string };

// Replay passes both copies through the sentinel, which caps input at 512 records.
const maxRecords = 256;
const inspectTimeoutMs = 10_000;
const launchTimeoutMs = 180_000;
// Rolling steps may inspect every previously reserved investigation, then launch
// and inspect one child. Reserve the full bound before starting a timed step.
export const rollingReadBudgetMs = (rollingCallBudget / callsPerRollingGroup) * inspectTimeoutMs + 5_000;
export const rollingCollectBudgetMs = 2 * rollingReadBudgetMs;
export const rollingInvestigationBudgetMs = rollingReadBudgetMs + launchTimeoutMs + inspectTimeoutMs;
const maxOutput = 32 * 1024;
const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const childId = (id: string, fingerprint: string) => digest(JSON.stringify(['nightops-batch-child', 1, id, fingerprint]));
const hex = (input: unknown): input is string => typeof input === 'string' && input.length === 64 && /^[a-f0-9]+$/.test(input);
const utc = (input: unknown): input is string => typeof input === 'string' && input.length === 24 &&
  Number.isFinite(Date.parse(input)) && new Date(input).toISOString() === input;
const outcome = (value: unknown): value is Outcome => value === 'supported_diagnosis' ||
  value === 'ambiguous_upstream' || value === 'unsupported_evidence';

function object(value: unknown): Record<string, unknown> {
  requireRun(value !== null && typeof value === 'object' && !Array.isArray(value), 'Invalid batch state');
  return value as Record<string, unknown>;
}

function shape(value: unknown, keys: readonly string[]) {
  const row = object(value);
  requireRun(Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)), 'Invalid batch fields');
  return row;
}

// The sentinel sorts by timestamp/UUID. Keep execution order in the rolling ledger
// so that six consecutive records identify a pass even when timestamps tie.
function inCaptureOrder(input: readonly unknown[], grouped: SentinelResult): JobRecord[] {
  const byId = new Map(grouped.records.map(record => [record.requestId, record]));
  return input.map(value => {
    const id = object(value).requestId;
    const record = typeof id === 'string' ? byId.get(id) : undefined;
    requireRun(record, 'Missing rolling occurrence');
    return record;
  });
}

function captureSlot(record: JobRecord) {
  if (record.outcome === 'unclassified') return null;
  if (record.outcome === 'failed') return `${record.job}:${record.incidentId === 'B01' ? 'missing' : 'B05'}`;
  return `${record.job}:${record.pages.at(-1)?.cursor}`;
}

function checkPass(records: readonly JobRecord[], pass: number) {
  const { reconciliation, upstream, controls } = rollingCapturePlan(pass);
  // The schedule selects omitted-cursor inputs, not a required failure outcome.
  const expected = ['daily-import:missing', 'daily-import:missing',
    ...(reconciliation ? ['reconcile-import:missing'] : []),
    ...(upstream ? ['daily-import:B05', 'daily-import:B05'] : []),
    ...Array.from({ length: controls }, () => 'daily-import:end')];
  requireRun(records.length === jobsPerPass && records.every((record, i) => captureSlot(record) === expected[i]),
    'Unexpected rolling capture');
}

function readBinding(input: unknown, id: string, groups: ReadonlyMap<string, FailureGroup>): Binding {
  const row = shape(input, ['fingerprint', 'childId', 'incidentId', 'intendedAt', 'started', 'receipt', 'blocked']);
  const { fingerprint, intendedAt, started, blocked } = row;
  requireRun(hex(fingerprint) && utc(intendedAt) && (started === null || hex(started)) &&
    typeof blocked === 'boolean', 'Invalid child binding');
  const group = groups.get(fingerprint);
  const expected = childId(id, fingerprint);
  requireRun(group && row.incidentId === group.incidentId && row.childId === expected, 'Conflicting child binding');
  let receipt: Receipt | null = null;
  if (row.receipt !== null) {
    const saved = shape(row.receipt, ['digest', 'outcome']);
    requireRun(started && !blocked && hex(saved.digest) && outcome(saved.outcome) &&
      compatible(group.incidentId, saved.outcome), 'Invalid investigation receipt');
    receipt = { digest: saved.digest, outcome: saved.outcome };
  }
  return { fingerprint, childId: expected, incidentId: group.incidentId, intendedAt, started, receipt, blocked };
}

function checkRollingLimits(records: readonly JobRecord[], bindings: readonly Binding[]) {
  requireRun(records.length <= rollingPassCount * jobsPerPass &&
    bindings.length * callsPerRollingGroup <= rollingCallBudget, 'Invalid rolling limits');
  for (let offset = 0; offset < records.length; offset += jobsPerPass) {
    checkPass(records.slice(offset, offset + jobsPerPass), offset / jobsPerPass + 1);
  }
}

function readLedger(store: RunStore, id: string, expectedKind: Ledger['kind'] | 'either') {
  const raw = shape(store.read(), ['schema', 'kind', 'id', 'records', 'bindings']);
  const { kind } = raw;
  requireRun(kind === 'batch' || kind === 'rolling-batch', 'Invalid batch kind');
  requireRun(expectedKind === 'either' || kind === expectedKind, 'Command not allowed for this batch kind');
  requireRun(raw.schema === 1 && raw.id === id && Array.isArray(raw.records) &&
    raw.records.length <= maxRecords && Array.isArray(raw.bindings), 'Invalid batch ledger');
  const grouped = groupBatch(raw.records);
  requireRun(!grouped.totals.replayed && raw.bindings.length <= grouped.groups.length, 'Conflicting batch ledger');
  const groups = new Map(grouped.groups.map(group => [group.fingerprint, group]));
  const bindings = raw.bindings.map((input: unknown) => readBinding(input, id, groups));
  requireRun(new Set(bindings.map(binding => binding.fingerprint)).size === bindings.length &&
    new Set(bindings.map(binding => binding.childId)).size === bindings.length, 'Duplicate child binding');
  const records = kind === 'batch' ? grouped.records : inCaptureOrder(raw.records, grouped);
  if (kind === 'rolling-batch') checkRollingLimits(records, bindings);
  const ledger: Ledger = { schema: 1, kind, id, records, bindings };
  return { ledger, grouped };
}

function compatible(incidentId: Binding['incidentId'], result: Outcome) {
  return incidentId === 'B05' ? result !== 'supported_diagnosis' : result !== 'ambiguous_upstream';
}

function child(store: RunStore, binding: Binding, mode: 'start' | 'resume' | 'inspect') {
  const args = mode === 'start' ? [cli, mode, binding.childId, binding.incidentId] : [cli, mode, binding.childId];
  // The ledger directory is the private child state root. No parent Node options,
  // proxies, credentials, arbitrary inputs, or captured evidence enter the child.
  return spawnSync(process.execPath, args, {
    cwd, env: { NIGHTOPS_STATE_DIR: store.dir, OLLAMA_BASE_URL: 'http://127.0.0.1:11434', OLLAMA_MODEL: 'qwen2.5:1.5b' },
    shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: maxOutput,
    timeout: mode === 'inspect' ? inspectTimeoutMs : launchTimeoutMs, killSignal: 'SIGKILL',
  });
}

function missing(path: string) {
  try { lstatSync(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
}

function checkTimeline(path: string, text: string) {
  // CLI inspect validates the atomic snapshot. A terminal receipt also requires
  // the native timeline to have been fully synced, not a missing or torn suffix.
  const expected = Buffer.from(text);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireRun(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077) &&
      stat.size === expected.length, 'Invalid terminal timeline');
    const bytes = Buffer.alloc(expected.length + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    requireRun(bytes.subarray(0, offset).equals(expected), 'Invalid terminal timeline');
  } finally { closeSync(fd); }
}

function checkFreshEvents(events: readonly Record<string, unknown>[], start: string) {
  const pid = events[0].pid;
  let previous = start;
  for (const row of events) {
    requireRun(row.pid === pid && utc(row.at) && row.at >= previous && row.event !== 'hold_after_detective',
      'Invalid rolling child timing or process');
    previous = row.at;
  }
  const calls = events.filter(row => row.event === 'agent_call_reserved');
  requireRun(calls.length === callsPerRollingGroup && calls[0].agentId === 'detective' &&
    calls[1].agentId === 'reviewer' && calls.every(row => row.attempt === 1), 'Invalid rolling call receipt');
}

function inspectChild(store: RunStore, binding: Binding, freshOnly = false, notAfter?: string): Child {
  const result = child(store, binding, 'inspect');
  requireRun(!result.error && result.status === 0 && result.stdout.endsWith('\n'), 'Child state is unavailable or failed');
  const lines = result.stdout.slice(0, -1).split('\n');
  requireRun(lines.length <= 11, 'Invalid child events');
  const events = lines.map(line => object(JSON.parse(line)));
  requireRun(events.every(row => row.runId === binding.childId && row.incidentId === binding.incidentId), 'Mismatched child events');
  const first = events[0];
  requireRun(first.event === 'run_started' && utc(first.at) && first.at >= binding.intendedAt, 'Mismatched child origin');
  const started = digest(lines[0]);
  requireRun(binding.started === null || started === binding.started, 'Child origin changed');
  const last = events[events.length - 1];
  let receipt: Receipt | null = null;
  if (last.event === 'finished') {
    requireRun(outcome(last.outcome) && compatible(binding.incidentId, last.outcome), 'Invalid child decision');
    if (freshOnly) checkFreshEvents(events, first.at);
    requireRun(notAfter === undefined || (utc(last.at) && last.at <= notAfter), 'Rolling receipt crossed a capture boundary');
    checkTimeline(join(store.dir, binding.childId, 'timeline.jsonl'), result.stdout);
    receipt = { digest: digest(result.stdout), outcome: last.outcome };
  }
  requireRun(!binding.receipt || (receipt?.digest === binding.receipt.digest && receipt.outcome === binding.receipt.outcome),
    'Child completion changed');
  return { started, receipt };
}

function remember(store: RunStore, ledger: Ledger, binding: Binding, state: Child) {
  if (binding.started !== state.started || binding.receipt?.digest !== state.receipt?.digest) {
    binding.started = state.started;
    binding.receipt = state.receipt;
    store.save(ledger);
  }
}

function launch(store: RunStore, ledger: Ledger, binding: Binding, mode: 'start' | 'resume'): Child {
  const result = child(store, binding, mode);
  const interrupted = result.error
    ? (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
    : result.signal !== null;
  try {
    requireRun(interrupted || (!result.error && result.status === 0), 'Child execution failed');
    const state = inspectChild(store, binding, ledger.kind === 'rolling-batch');
    // Only a validated partial child is resumable after an interrupted invocation.
    requireRun(interrupted ? !state.receipt : state.receipt, 'Child execution and state disagree');
    remember(store, ledger, binding, state);
    return state;
  } catch {
    binding.blocked = true;
    binding.receipt = null;
    store.save(ledger);
    throw new Error('Child execution could not be reconciled');
  }
}

function investigate(store: RunStore, ledger: Ledger, group: FailureGroup, binding?: Binding): Child {
  if (ledger.kind === 'rolling-batch') {
    requireRun(!binding && ledger.bindings.every(value => value.receipt && !value.blocked) &&
      (ledger.bindings.length + 1) * callsPerRollingGroup <= rollingCallBudget, 'Rolling model reservation refused');
  }
  if (binding) {
    let state: Child;
    try {
      state = inspectChild(store, binding);
    } catch (error) {
      // A missing or unverifiable unfinished child is not permission to start again.
      if (!binding.receipt) {
        binding.blocked = true;
        store.save(ledger);
      }
      throw error;
    }
    remember(store, ledger, binding, state);
    return state.receipt ? state : launch(store, ledger, binding, 'resume');
  }
  const id = childId(ledger.id, group.fingerprint);
  requireRun(!ledger.bindings.some(value => value.childId === id) && missing(join(store.dir, id)), 'Child ID collision');
  const intent: Binding = { fingerprint: group.fingerprint, childId: id, incidentId: group.incidentId,
    intendedAt: new Date().toISOString(), started: null, receipt: null, blocked: false };
  // In a rolling ledger, each durable binding also reserves both agent calls.
  // Keep that reservation even when launch or completion cannot be confirmed.
  ledger.bindings.push(intent);
  // Never start again after this write: if the child is absent on recovery, its
  // execution cannot be established. Stop instead of guessing it never ran.
  store.save(ledger);
  return launch(store, ledger, intent, 'start');
}

function summarize(group: FailureGroup, investigation: Investigation) {
  const escalation = group.decision.kind === 'human-escalation' ? group.decision : null;
  const supported = investigation.outcome === 'supported_diagnosis';
  const reason = escalation?.reason ?? (supported
    ? 'The agents supported a diagnosis from allowlisted evidence; no fix has been verified.'
    : investigation.state === 'finished'
      ? 'The agents did not establish a supported diagnosis.'
      : 'A pagination failure was observed; no supported diagnosis has been recorded.');
  const action = escalation?.action ?? 'Require a trusted failing reproduction, reviewer support, and approved scope before considering a supervised change.';
  const investigationAction = investigation.state === 'failed'
    ? 'Check the private ledger, child state, and local runner. Do not recreate a missing child.'
    : investigation.state === 'interrupted' ? 'Run investigate again to resume the saved child.' : undefined;
  return {
    fingerprint: group.fingerprint, incidentId: group.incidentId, job: group.job,
    signature: { frame: group.frame, family: group.family, code: group.code },
    firstSeen: group.firstSeen, lastSeen: group.lastSeen, occurrenceIds: group.requestIds,
    count: group.occurrences, suppressedAlerts: group.suppressed,
    decision: escalation ? 'human-escalation' : supported ? 'proof-required' : investigation.state === 'finished'
      ? 'human-review' : 'pending',
    investigation, reason, action, investigationAction, missingFacts: escalation?.missingFacts,
    scope: { target: 'sample/importer.ts', editAllowed: false },
  };
}

function describe(store: RunStore, ledger: Ledger, group: FailureGroup, live: boolean, notAfter?: string) {
  const binding = ledger.bindings.find(value => value.fingerprint === group.fingerprint);
  const id = childId(ledger.id, group.fingerprint);
  if (binding?.blocked) return summarize(group, { state: 'failed', childId: id });
  const rolling = ledger.kind === 'rolling-batch';
  if (rolling && binding && !binding.receipt) return summarize(group, { state: 'interrupted', childId: id });
  try {
    const state = live ? investigate(store, ledger, group, binding) : binding && inspectChild(store, binding, rolling, notAfter);
    if (!state) return summarize(group, { state: 'pending' });
    if (!state.receipt) return summarize(group, { state: 'interrupted', childId: id });
    return summarize(group, { state: 'finished', childId: id, outcome: state.receipt.outcome });
  } catch {
    return summarize(group, { state: 'failed', childId: id });
  }
}

type Incident = ReturnType<typeof summarize>;

function describeBatch(store: RunStore, ledger: Ledger, groups: readonly FailureGroup[], command: Command,
  boundaries?: ReadonlyMap<string, string>) {
  const requireFinished = ledger.kind === 'rolling-batch' || command === 'investigate';
  let ok = true;
  const incidents = groups.map(group => {
    const live = ledger.kind === 'batch' && command === 'investigate' && ok;
    const incident = describe(store, ledger, group, live, boundaries?.get(group.fingerprint));
    const { state } = incident.investigation;
    ok &&= state !== 'failed' && (!requireFinished || state !== 'interrupted');
    return incident;
  });
  return { ok, incidents };
}

function checkCompletedRolling(ledger: Ledger, grouped: SentinelResult) {
  const { records, bindings } = ledger;
  requireRun(records.length === rollingPassCount * jobsPerPass && bindings.length === grouped.groups.length &&
    bindings.every(binding => binding.started && binding.receipt && !binding.blocked), 'Rolling batch is not complete');
  requireRun(records.every((record, i) => utc(record.at) && (!i || record.at >= records[i - 1].at)),
    'Rolling capture timestamps are out of order');
  const bindingsByFingerprint = new Map(bindings.map(binding => [binding.fingerprint, binding]));
  const boundaries = new Map<string, string>();
  for (const group of grouped.groups) {
    const index = records.findIndex(record => group.requestIds.includes(record.requestId));
    requireRun(index >= 0, 'Missing rolling group origin');
    const end = index + jobsPerPass - index % jobsPerPass;
    const binding = bindingsByFingerprint.get(group.fingerprint);
    requireRun(binding && binding.intendedAt >= records[end - 1].at, 'Mismatched rolling investigation boundary');
    if (end < records.length) boundaries.set(group.fingerprint, records[end].at);
  }
  return boundaries;
}

async function appendCapture(store: RunStore, ledger: Ledger, pass?: number) {
  const captured = pass === undefined ? await captureBatch() : await captureRollingPass(pass);
  if (pass !== undefined) checkPass(captured, pass);
  requireRun(ledger.records.length + captured.length <= maxRecords, 'Batch occurrence limit reached');
  const input = [...ledger.records, ...captured];
  const grouped = groupBatch(input);
  requireRun(!grouped.totals.replayed, 'Conflicting newly captured request ID');
  ledger.records = pass === undefined ? grouped.records : inCaptureOrder(input, grouped);
  store.save(ledger);
  return { grouped, added: captured.length };
}

function checkRollingCollect(store: RunStore, ledger: Ledger, grouped: SentinelResult, pass: number) {
  requireRun(ledger.records.length === (pass - 1) * jobsPerPass &&
    grouped.groups.every(group => describe(store, ledger, group, false).investigation.state === 'finished'),
  'Rolling collect requires a completed boundary');
}

function investigateRollingGroup(store: RunStore, ledger: Ledger, grouped: SentinelResult, incidents: Incident[],
  { pass, fingerprint }: Extract<RollingOperation, { command: 'investigate' }>, ok: boolean) {
  const prior = groupBatch(ledger.records.slice(0, -jobsPerPass)).groups;
  const index = incidents.findIndex(incident => incident.fingerprint === fingerprint);
  requireRun(ok && ledger.records.length === pass * jobsPerPass && index >= 0 &&
    incidents[index].investigation.state === 'pending' && prior.every(group => incidents.some(incident =>
      incident.fingerprint === group.fingerprint && incident.investigation.state === 'finished')),
  'Rolling investigation requires an unbound new group');
  incidents[index] = describe(store, ledger, grouped.groups[index], true);
  return incidents[index].investigation.state === 'finished';
}

export async function runBatch(command: Command, id: string) {
  if (command !== 'start' && command !== 'inspect') {
    // Refuse a rolling ledger before even attempting to acquire a writer lease.
    const view = new RunStore(id, 'inspect');
    try { requireRun(object(view.read()).kind === 'batch', 'Command not allowed for this batch kind'); }
    finally { view.close(); }
  }
  return (await executeBatch(command, id)).report;
}

export function runRollingBatch(id: string, operation: RollingOperation) {
  return executeBatch(operation.command, id, operation);
}

async function executeBatch(command: Command, id: string, rolling?: RollingOperation) {
  const kind = rolling ? 'rolling-batch' : 'batch';
  const initial: Ledger = { schema: 1, kind, id, records: [], bindings: [] };
  const mode = command === 'start' ? 'start' : command === 'inspect' ? 'inspect' : 'resume';
  const store = new RunStore(id, mode, initial);
  try {
    let { ledger, grouped } = readLedger(store, id, !rolling && command === 'inspect' ? 'either' : kind);
    const handoff = !rolling && ledger.kind === 'rolling-batch';
    const boundaries = handoff ? checkCompletedRolling(ledger, grouped) : undefined;

    let added = 0;
    if (rolling?.command === 'collect') {
      checkRollingCollect(store, ledger, grouped, rolling.pass);
      ({ grouped, added } = await appendCapture(store, ledger, rolling.pass));
    } else if (!rolling && (command === 'start' || command === 'collect')) {
      ({ grouped, added } = await appendCapture(store, ledger));
    }
    if (command === 'replay') {
      grouped = groupBatch([...ledger.records, ...ledger.records]);
      requireRun(grouped.totals.replayed === ledger.records.length, 'Replay changed occurrence identity');
    }

    let { ok, incidents } = describeBatch(store, ledger, grouped.groups, command, boundaries);
    if (rolling?.command === 'investigate') ok = investigateRollingGroup(store, ledger, grouped, incidents, rolling, ok);
    if (handoff) requireRun(ok && incidents.every(item => item.investigation.state === 'finished'),
      'Rolling completion receipts could not be verified');
    const { unique, healthy, failed, alerts, suppressed, replayed } = grouped.totals;
    const report = { ok, command, id, metrics: { added, unique, healthy, failed, alerts, suppressedAlerts: suppressed,
      suppressedReplays: replayed }, incidents };
    return { report, records: ledger.records, bindings: ledger.bindings };
  } finally { store.close(); }
}
