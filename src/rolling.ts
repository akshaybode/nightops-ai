import { setTimeout } from 'node:timers/promises';
import { rollingPassCount } from './ingestion/capture.ts';
import { rollingCollectBudgetMs, rollingInvestigationBudgetMs, rollingReadBudgetMs, runRollingBatch } from './ingestion/pipeline.ts';
import { CadenceError, OvernightCadence, pauseMs, type Clock, type Profile } from './rolling/cadence.ts';
import { initialRollingState, readRollingState, rollingProgress, type RollingState } from './rolling/state.ts';
import { requireRun, RunStore } from './store.ts';

type Request = { command: 'start'; id: string; profile: Profile } | { command: 'resume' | 'inspect'; id: string };
type Progress = ReturnType<typeof rollingProgress>;
type Batch = Awaited<ReturnType<typeof runRollingBatch>>;
const usage = 'Usage: node src/rolling.ts start ID [overnight] | resume|inspect ID';
const now = () => new Date().toISOString();

export function requestFrom([command, id, profile, ...extra]: readonly string[]): Request | undefined {
  if (!id || id.length > 64 || !/^[a-zA-Z0-9]/.test(id) || /[^a-zA-Z0-9_-]/.test(id) || extra.length) return;
  if (command === 'start' && (profile === undefined || profile === 'overnight')) {
    return { command, id, profile: profile ?? 'quick' };
  }
  if ((command === 'resume' || command === 'inspect') && profile === undefined) return { command, id };
}

function save(store: RunStore, state: RollingState) {
  const checked = readRollingState(state, state.id);
  store.save(checked);
  return checked;
}

async function beginPass(store: RunStore, state: RollingState, pass: number, cadence?: OvernightCadence) {
  let clock: Clock | null = null;
  if (cadence) {
    clock = await cadence.waitForStart(pass, checkpoint => save(store, { ...state, clock: checkpoint }));
    cadence.checkWork(pass, rollingCollectBudgetMs);
  } else if (pass > 1) {
    await setTimeout(pauseMs);
  }
  return save(store, { ...state, activeAt: clock?.at ?? now(), clock });
}

async function collect(store: RunStore, state: RollingState, pass: number, cadence?: OvernightCadence) {
  const active = await beginPass(store, state, pass, cadence);
  // Only the writer that recorded this intent may execute the six jobs.
  const batch = await runRollingBatch(active.batchId, { command: 'collect', pass });
  cadence?.checkWork(pass);
  return { state: active, batch };
}

async function runPass(store: RunStore, state: RollingState, batch: Batch, cadence?: OvernightCadence) {
  const pass = state.completed.length + 1;
  if (state.activeAt === null) ({ state, batch } = await collect(store, state, pass, cadence));
  let progress = rollingProgress(state, batch);
  while (progress.next) {
    cadence?.checkWork(pass, rollingInvestigationBudgetMs);
    batch = await runRollingBatch(state.batchId, { command: 'investigate', pass, fingerprint: progress.next });
    progress = rollingProgress(state, batch);
  }
  const clock = cadence?.checkWork(pass) ?? null;
  if (progress.summary.status !== 'ready') return { state, batch, progress };
  return finishPass(store, state, batch, progress, clock);
}

function finishPass(store: RunStore, state: RollingState, batch: Batch, progress: Progress, clock: Clock | null) {
  requireRun(state.activeAt && progress.activeSeal, 'Missing rolling pass confirmation');
  const finishedAt = clock?.at ?? now();
  const next = readRollingState({ ...state, clock, activeAt: null, completed: [...state.completed, {
    startedAt: state.activeAt, finishedAt, digest: progress.activeSeal,
  }] }, state.id);
  const confirmed = rollingProgress(next, batch);
  store.save(next);
  return { state: next, batch, progress: confirmed };
}

export async function runRolling(request: Request) {
  const { command, id } = request;
  const initial = request.command === 'start' ? initialRollingState(id, request.profile) : undefined;
  const store = new RunStore(id, command, initial);
  try {
    let state = readRollingState(store.read(), id);
    const live = command !== 'inspect' && state.completed.length < rollingPassCount;
    const cadence = live && state.clock ? new OvernightCadence(state.startedAt, state.clock) : undefined;
    if (state.activeAt === null) cadence?.checkTotal(rollingReadBudgetMs);
    else cadence?.checkWork(state.completed.length + 1, rollingReadBudgetMs);
    // A missing child on resume is not permission to recreate it.
    let batch = await runRollingBatch(state.batchId, { command: command === 'start' ? 'start' : 'inspect' });
    let progress = rollingProgress(state, batch);
    if (!live || progress.summary.status !== 'ready') return progress.summary;

    if (command === 'resume') state = save(store, { ...state, resumed: true });
    while (progress.summary.status === 'ready') {
      ({ state, batch, progress } = await runPass(store, state, batch, cadence));
    }
    return progress.summary;
  } finally { store.close(); }
}

async function main() {
  const request = requestFrom(process.argv.slice(2));
  if (!request) {
    process.exitCode = 1;
    console.error(JSON.stringify({ ok: false, error: usage }));
    return;
  }
  try {
    const summary = await runRolling(request);
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exitCode = 1;
  } catch (error) {
    process.exitCode = 1;
    console.error(JSON.stringify({ ok: false, reason: error instanceof CadenceError ? error.code : 'unconfirmed-state',
      error: 'Rolling exercise stopped; check the private progress, batch ledger, and local runner.' }));
  }
}

if (import.meta.main) await main();
