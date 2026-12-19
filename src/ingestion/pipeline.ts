import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireRun, RunStore } from '../store.ts';
import { captureBatch, type JobRecord } from './capture.ts';
import { groupBatch, type FailureGroup } from './sentinel.ts';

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
type Ledger = { schema: 1; kind: 'batch'; id: string; records: readonly JobRecord[]; bindings: Binding[] };
type Child = { started: string; receipt: Receipt | null };
type Investigation = { state: 'pending' | 'interrupted' | 'failed' | 'finished'; outcome?: Outcome; childId?: string };

// Replay passes both copies through the sentinel, which caps input at 512 records.
const maxRecords = 256;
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

function readLedger(store: RunStore, id: string) {
  const raw = shape(store.read(), ['schema', 'kind', 'id', 'records', 'bindings']);
  requireRun(raw.schema === 1 && raw.kind === 'batch' && raw.id === id && Array.isArray(raw.records) &&
    raw.records.length <= maxRecords && Array.isArray(raw.bindings), 'Invalid batch ledger');
  const grouped = groupBatch(raw.records);
  requireRun(!grouped.totals.replayed && raw.bindings.length <= grouped.groups.length, 'Conflicting batch ledger');
  const groups = new Map(grouped.groups.map(group => [group.fingerprint, group]));
  const fingerprints = new Set<string>();
  const children = new Set<string>();
  const bindings = raw.bindings.map((input: unknown): Binding => {
    const row = shape(input, ['fingerprint', 'childId', 'incidentId', 'intendedAt', 'started', 'receipt', 'blocked']);
    const { fingerprint, intendedAt, started, blocked } = row;
    requireRun(hex(fingerprint) && utc(intendedAt) && (started === null || hex(started)) &&
      typeof blocked === 'boolean', 'Invalid child binding');
    const group = groups.get(fingerprint);
    const expected = childId(id, fingerprint);
    requireRun(group && row.incidentId === group.incidentId && row.childId === expected &&
      !fingerprints.has(fingerprint) && !children.has(expected), 'Conflicting child binding');
    fingerprints.add(fingerprint);
    children.add(expected);
    let receipt: Receipt | null = null;
    if (row.receipt !== null) {
      const saved = shape(row.receipt, ['digest', 'outcome']);
      requireRun(started && !blocked && hex(saved.digest) && outcome(saved.outcome) &&
        compatible(group.incidentId, saved.outcome), 'Invalid investigation receipt');
      receipt = { digest: saved.digest, outcome: saved.outcome };
    }
    return { fingerprint, childId: expected, incidentId: group.incidentId, intendedAt, started, receipt, blocked };
  });
  const ledger: Ledger = { schema: 1, kind: 'batch', id, records: grouped.records, bindings };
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
    timeout: mode === 'inspect' ? 10_000 : 180_000, killSignal: 'SIGKILL',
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

function inspectChild(store: RunStore, binding: Binding): Child {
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
  const last = events.at(-1)!;
  let receipt: Receipt | null = null;
  if (last.event === 'finished') {
    requireRun(outcome(last.outcome) && compatible(binding.incidentId, last.outcome), 'Invalid child decision');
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
    const state = inspectChild(store, binding);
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

export async function runBatch(command: Command, id: string) {
  const initial: Ledger = { schema: 1, kind: 'batch', id, records: [], bindings: [] };
  const store = new RunStore(id, command === 'start' ? 'start' : command === 'inspect' ? 'inspect' : 'resume', initial);
  try {
    let { ledger, grouped } = readLedger(store, id);
    let added = 0;
    let suppressedReplays = 0;
    if (command === 'start' || command === 'collect') {
      const captured = await captureBatch();
      requireRun(ledger.records.length + captured.length <= maxRecords, 'Batch occurrence limit reached');
      grouped = groupBatch([...ledger.records, ...captured]);
      requireRun(!grouped.totals.replayed, 'Conflicting newly captured request ID');
      added = captured.length;
      ledger.records = grouped.records;
      store.save(ledger);
    } else if (command === 'replay') {
      const replay = groupBatch([...ledger.records, ...ledger.records]);
      requireRun(replay.totals.replayed === ledger.records.length, 'Replay changed occurrence identity');
      suppressedReplays = replay.totals.replayed;
      grouped = replay;
    }

    let ok = true;
    const incidents = grouped.groups.map(group => {
      const binding = ledger.bindings.find(value => value.fingerprint === group.fingerprint);
      let investigation: Investigation = { state: 'pending' };
      try {
        requireRun(!binding?.blocked, 'Child investigation is blocked');
        const live = command === 'investigate' && ok;
        const state = live ? investigate(store, ledger, group, binding) : binding ? inspectChild(store, binding) : null;
        if (state) {
          investigation = { state: state.receipt ? 'finished' : 'interrupted', outcome: state.receipt?.outcome,
            childId: childId(ledger.id, group.fingerprint) };
          if (live && !state.receipt) ok = false;
        }
      } catch {
        ok = false;
        investigation = { state: 'failed', childId: childId(ledger.id, group.fingerprint) };
      }
      return summarize(group, investigation);
    });
    const { unique, healthy, failed, alerts, suppressed } = grouped.totals;
    return { ok, command, id, metrics: { added, unique, healthy, failed, alerts, suppressedAlerts: suppressed,
      suppressedReplays }, incidents };
  } finally { store.close(); }
}
