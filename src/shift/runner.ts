import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runBatch } from '../ingestion/pipeline.ts';
import { groupBatch } from '../ingestion/sentinel.ts';
import { RunStore } from '../store.ts';
import {
  batchIdFor, batchSize, check, childIdFor, driftMs, fingerprint, groups, hash, isProfile, profiles,
  restartRolledBack, safeReview, shape, tailMs, validId, validate,
  type Event, type Investigation, type Journal, type Mark, type Profile, type Sample,
} from './ledger.ts';

export type ShiftState = ReturnType<typeof validate>;
export type ShiftRequest = { command: 'start'; id: string; profile: Profile; review?: boolean } |
  { command: 'resume' | 'inspect' | 'export'; id: string };
type BatchCommand = 'start' | 'collect' | 'investigate' | 'inspect';
export type BatchObservation = { samples: Sample[]; investigations: Investigation[] };
export type ShiftServices = {
  now?: () => number;
  monotonic?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  batch?: (command: BatchCommand, id: string, intent: Mark) => Promise<BatchObservation>;
  review?: () => Promise<unknown>;
  report?: (dir: string, state: ShiftState) => string | Promise<string>;
  progress?: (pass: ShiftState['passes'][number]) => void;
};

type BatchReply = Awaited<ReturnType<typeof runBatch>>;
const pending = (): Investigation => ({ state: 'pending', outcome: null, childId: null });
const failed = (id: string, i: number): Investigation => ({ state: 'failed', outcome: null, childId: childIdFor(id, i) });

// runBatch verifies child state and terminal timeline. Also bind the timeline to this intent
// and exclude a child that was externally resumed (even if its final outcome is valid).
function oneStart(dir: string, childId: string, intent: Mark) {
  const fd = openSync(join(dir, childId, 'timeline.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= 32_768);
    const lines = readFileSync(fd, 'utf8').trimEnd().split('\n');
    const events = lines.map(line => JSON.parse(line));
    const first = events[0];
    const calls = events.filter(event => event.event === 'agent_call_reserved');
    return first.event === 'run_started' && first.at >= intent.at && events.at(-1)?.event === 'finished' &&
      events.every(event => event.runId === childId && event.pid === first.pid && event.at >= first.at) &&
      calls.length === 2 && calls[0].agentId === 'detective' && calls[1].agentId === 'reviewer' &&
      calls.every(call => call.attempt === 1);
  } finally { closeSync(fd); }
}

function inBatchRoot<T>(dir: string, open: () => T): T {
  // Both RunStore and runBatch open their store synchronously. Restore the process
  // setting before yielding; the opened store and child environment retain the path.
  const previous = process.env.NIGHTOPS_STATE_DIR;
  process.env.NIGHTOPS_STATE_DIR = dir;
  try { return open(); }
  finally {
    if (previous === undefined) delete process.env.NIGHTOPS_STATE_DIR;
    else process.env.NIGHTOPS_STATE_DIR = previous;
  }
}

async function liveBatch(dir: string, command: BatchCommand, id: string, investigationIntent: Mark | null): Promise<BatchObservation> {
  if (command === 'investigate') {
    const guard = inBatchRoot(dir, () => new RunStore(id, 'resume'));
    try {
      const raw = guard.read();
      shape(raw, 'schema', 'kind', 'id', 'records', 'bindings');
      // The investigation entry point can otherwise resume a partial binding. Never permit that.
      check(raw.schema === 1 && raw.kind === 'batch' && raw.id === id && Array.isArray(raw.bindings) &&
        raw.bindings.length === 0);
      const grouped = groupBatch(raw.records);
      check(grouped.totals.unique === batchSize && !grouped.totals.replayed && grouped.groups.length === groups.length &&
        groups.every((group, i) => grouped.groups.some(value => value.fingerprint === fingerprint(i) && value.occurrences === group.perPass)));
    } finally { guard.close(); }
  }
  const live = command !== 'inspect' ? await inBatchRoot(dir, () => runBatch(command, id)) : undefined;
  // A recovery inspection must not adopt a receipt while another batch writer is in flight.
  const store = inBatchRoot(dir, () => new RunStore(id, 'resume'));
  try {
    const reply: BatchReply = live ?? await inBatchRoot(dir, () => runBatch('inspect', id));
    check(reply.id === id && reply.command === command && reply.metrics.added ===
      (command === 'start' || command === 'collect' ? batchSize : 0));
    const raw = store.read();
    shape(raw, 'schema', 'kind', 'id', 'records', 'bindings');
    check(raw.schema === 1 && raw.kind === 'batch' && raw.id === id);
    const captured = groupBatch(raw.records);
    check(!captured.totals.replayed && captured.totals.unique === reply.metrics.unique &&
      captured.totals.healthy === reply.metrics.healthy && captured.totals.failed === reply.metrics.failed);
    const samples = captured.records.map(record => {
      const group = record.outcome === 'failed' ? groups.findIndex(g => g.job === record.job && g.incidentId === record.incidentId) : null;
      check(group !== -1);
      return { id: record.requestId, at: record.at, group, digest: hash(record) };
    });
    const investigations = groups.map((_, i): Investigation => {
      const result = reply.incidents.find(g => g.fingerprint === fingerprint(i))?.investigation;
      if (!result || result.state === 'pending') return pending();
      const childId = childIdFor(id, i);
      check(result.childId === childId);
      if (result.state === 'finished') {
        try {
          if (!investigationIntent || !oneStart(store.dir, childId, investigationIntent)) return failed(id, i);
        } catch { return failed(id, i); }
      }
      return { state: result.state, outcome: result.outcome ?? null, childId };
    });
    return { samples, investigations };
  } finally { store.close(); }
}

function delta(observation: BatchObservation, previous: Sample[]) {
  check(Array.isArray(observation.samples) && observation.samples.length === previous.length + batchSize);
  const existing = new Map(previous.map(sample => [sample.id, sample]));
  const fresh: Sample[] = [];
  for (const sample of observation.samples) {
    const prior = existing.get(sample.id);
    if (!prior) fresh.push(sample);
    else {
      check(hash(sample) === hash(prior));
      existing.delete(sample.id);
    }
  }
  check(!existing.size && fresh.length === batchSize);
  return fresh;
}

async function priorReview() {
  const modulePath: string = './review.ts';
  const module = await import(modulePath) as { readPriorReview: () => Promise<unknown> };
  return module.readPriorReview();
}

async function report(dir: string, state: ShiftState, write?: ShiftServices['report']) {
  if (!write) {
    const modulePath: string = './report.ts';
    const module = await import(modulePath) as { writeReport: NonNullable<ShiftServices['report']> };
    write = module.writeReport;
  }
  const path = resolve(dir, await write(dir, state));
  const rel = relative(dir, path);
  check(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  return path;
}

export async function runShift(request: ShiftRequest, services: ShiftServices = {}) {
  const { command, id } = request;
  check(validId(id) && (command === 'start' || command === 'resume' || command === 'inspect' || command === 'export'));
  check(command !== 'start' || (isProfile(request.profile) && (request.review === undefined || typeof request.review === 'boolean')));
  const now = services.now ?? Date.now;
  const monotonic = services.monotonic ?? (() => performance.now());
  const wait = services.sleep ?? sleep;
  const initialMark = (): Mark => ({ at: new Date(now()).toISOString(), pid: process.pid, elapsedMs: 0, sessionMs: 0 });
  const initial: Journal | undefined = command === 'start' ? { schema: 1, id, profile: request.profile,
    reviewOptIn: request.review === true, events: [{ kind: 'started', mark: initialMark() }] } : undefined;
  const epoch = command === 'start' || command === 'resume' ? monotonic() : 0;
  const store = new RunStore(`shift-${id}`, command === 'export' ? 'resume' : command, initial);
  try {
    const raw = store.read();
    let state = validate(raw, id);
    const batch: NonNullable<ShiftServices['batch']> = services.batch ??
      ((operation, batchId) => liveBatch(store.dir, operation, batchId, state.investigation.intent));
    const journal = raw as Journal;
    const sync = () => store.syncTimeline(journal.events.map(event => JSON.stringify(event)));
    const result = () => ({ ok: state.status !== 'failed', state });
    if (command === 'inspect') return result();
    sync();
    if (command === 'export') return { ...result(), reportPath: await report(store.dir, state, services.report) };
    if (state.end) return result();

    const anchor = command === 'resume' ? initialMark() : state.start;
    if (command === 'resume') anchor.elapsedMs = Math.max(state.last.elapsedMs, Date.parse(anchor.at) - Date.parse(state.start.at));
    type Entry<T = Event> = T extends Event ? Omit<T, 'mark'> : never;
    function mark(): Mark {
      const sessionMs = Math.floor(monotonic() - epoch);
      return { at: new Date(now()).toISOString(), pid: anchor.pid, elapsedMs: anchor.elapsedMs + sessionMs, sessionMs };
    }
    function append(event: Entry, stamp = mark()) {
      const next = { ...event, mark: stamp } as Event;
      const candidate = { ...journal, events: [...journal.events, next] };
      const verified = validate(candidate, id);
      store.save(candidate);
      journal.events.push(next);
      sync();
      state = verified;
    }
    async function finish(failure: Extract<Event, { kind: 'ended' }>['failure'], stamp = mark()) {
      append({ kind: 'ended', failure }, stamp);
      try { return { ...result(), reportPath: await report(store.dir, state, services.report) }; }
      catch { return { ...result(), ok: false, reportUnavailable: true as const }; }
    }
    // Check both clocks before new work. Wall time never substitutes for measured process time.
    function eligible(stamp: Mark, limit: number) {
      const wall = Date.parse(stamp.at) - Date.parse(state.start.at);
      return stamp.elapsedMs <= limit && wall <= limit && wall >= 0 &&
        Math.abs(Date.parse(stamp.at) - Date.parse(anchor.at) - stamp.sessionMs) <= driftMs &&
        Math.abs(wall - stamp.elapsedMs) <= driftMs && stamp.at >= state.last.at;
    }
    if (command === 'resume') {
      append({ kind: 'restarted' }, anchor);
      if (state.continuity.restarts.some(restart => restartRolledBack(state.start.at, restart))) {
        return await finish('schedule_limit');
      }
    }

    const profile = profiles[state.profile];
    const cap = state.durationMs + tailMs;
    for (let index = state.passes.filter(pass => pass.end).length; index < profile.passes; index++) {
      const target = index * profile.cadenceMs;
      let pass = state.passes[index];
      const recovery = !!pass;
      if (!pass) {
        let stamp = mark();
        if (!eligible(stamp, target + driftMs)) return await finish('schedule_limit', stamp);
        const remaining = target - stamp.elapsedMs;
        if (remaining > 0) {
          check(remaining <= profile.cadenceMs);
          await wait(remaining);
          stamp = mark();
          const early = target - stamp.elapsedMs;
          if (early >= 1 && early <= 10 && eligible(stamp, target + driftMs)) {
            await wait(early + 1); // One bounded correction for an early timer.
            stamp = mark();
          }
        }
        if (!eligible(stamp, target + driftMs) || stamp.elapsedMs < target) return await finish('schedule_limit', stamp);
        append({ kind: 'capture_reserved' }, stamp);
        pass = state.passes[index];
      }
      if (!pass.capture) {
        let samples: Sample[];
        try {
          const operation = recovery ? 'inspect' : index === 0 ? 'start' : 'collect';
          const observation = await batch(operation, state.batchId, pass.intent);
          samples = delta(observation, state.samples);
          const receipt = state.investigation.receipt;
          if (receipt?.verified) {
            const observed = observation.investigations;
            check(Array.isArray(observed) && observed.length === receipt.results.length);
            check(receipt.results.every((result, i) => {
              const current = observed[i];
              shape(current, 'state', 'outcome', 'childId');
              return current.state === 'finished' && current.outcome === result.outcome && current.childId === result.childId;
            }));
          }
          // Validate the projection before saving; invalid receipts leave the reservation spent.
          validate({ ...journal, events: [...journal.events, { kind: 'captured', samples, mark: mark() }] }, id);
        } catch { return await finish('capture_unverified'); }
        append({ kind: 'captured', samples });
      }
      if (index === 0 && !state.investigation.receipt) {
        const stamp = mark();
        // The only live model path is the original invocation after its own fresh capture.
        const launch = command === 'start' && !state.investigation.intent && eligible(stamp, driftMs);
        if (launch) append({ kind: 'investigation_reserved' }, stamp);
        const intent = state.investigation.intent;
        if (intent) {
          let results: Investigation[];
          let verified: boolean;
          try {
            const observation = await batch(launch ? 'investigate' : 'inspect', state.batchId, intent);
            const observed = new Map(observation.samples.map(sample => [sample.id, hash(sample)]));
            check(observation.samples.length === state.samples.length && state.samples.every(sample => observed.get(sample.id) === hash(sample)));
            results = observation.investigations;
            verified = results.every(value => value.state === 'finished');
            validate({ ...journal, events: [...journal.events, { kind: 'investigated', results, verified, mark: mark() }] }, id);
          } catch {
            results = groups.map((_, i) => failed(state.batchId, i));
            verified = false;
          }
          append({ kind: 'investigated', results, verified });
        }
      }
      append({ kind: 'pass_finished' });
      services.progress?.(state.passes[index]);
    }
    if (state.review.optedIn && !state.review.evidence) {
      if (state.review.intent) append({ kind: 'reviewed', evidence: { status: 'unavailable' } });
      else {
        const stamp = mark();
        if (!eligible(stamp, cap - driftMs)) return await finish('schedule_limit', stamp);
        append({ kind: 'review_reserved' }, stamp);
        let evidence;
        try { evidence = safeReview(await (services.review ?? priorReview)()); }
        catch { evidence = { status: 'unavailable' } as const; }
        append({ kind: 'reviewed', evidence });
      }
    }
    const end = mark();
    if (!eligible(end, cap) || end.elapsedMs < state.durationMs) return await finish('schedule_limit', end);
    return await finish(state.investigation.receipt?.verified ? null : 'investigation_unverified', end);
  } finally { store.close(); }
}
