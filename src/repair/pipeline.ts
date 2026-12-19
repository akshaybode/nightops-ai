import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { runBatch } from '../ingestion/pipeline.ts';
import { RunError, RunStore, writeAll } from '../store.ts';
import type { EditorReceipt, EditorUsage } from './editor.ts';
import type { EditorError } from './isolation.ts';
import { candidate, checkEdit, prepare } from './guard.ts';
import { verify, type VerificationStage } from './verify.ts';

const frame = 'sample/importer.ts#importPages';
const oracle = 'tests/regression/pagination.test.ts';
const patchName = 'review.patch';
const patchLimit = 64 * 1024;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const repairAttemptId = (batchId: string, incidentId: string) =>
  hash(JSON.stringify(['nightops-repair', 1, batchId, incidentId]));

type Command = 'start' | 'inspect' | 'resume';
type Options = { holdAfterEdit?: boolean; emit?: (event: object) => void };
type Base = ReturnType<typeof prepare>;
type Source = ReturnType<typeof checkEdit>;
type Candidate = Omit<ReturnType<typeof candidate>, 'patch'>;
type Verification = ReturnType<typeof verify>;
type Proof = { fingerprint: string; childId: string };
type Stamp = ReturnType<typeof stamp>;
const steps = ['prepare', 'red', 'ask_intent', 'ask_receipt', 'ask_checked', 'build_intent', 'build_receipt',
  'edit_checkpointed', 'candidate', 'green', 'suite', 'complete'] as const;
type Step = typeof steps[number];
type Receipts = {
  prepare: Base; red: Verification; ask_intent: null; ask_receipt: EditorReceipt; ask_checked: Source;
  build_intent: null; build_receipt: EditorReceipt; edit_checkpointed: Source; candidate: Candidate;
  green: Verification; suite: Verification; complete: null;
};
type Entry = Stamp & { step: Step; receipt: Receipts[Step] };
type State = {
  schema: 1; kind: 'repair'; attemptId: string; batchId: string; incidentId: 'B01'; proof: Proof;
  started: Stamp; entries: Entry[];
  failure: (Stamp & { stage: Step | 'recovery'; code: string; usage?: EditorUsage | null }) | null;
};

export class RepairError extends Error {
  readonly stage: string;
  readonly code: string;

  constructor(stage: string, code: string) {
    super(code);
    this.stage = stage;
    this.code = code;
  }
}
function requireThat(condition: unknown, stage: string, code: string): asserts condition {
  if (!condition) throw new RepairError(stage, code);
}
const stamp = () => ({ at: new Date().toISOString(), pid: process.pid });
const hex = (value: unknown) => typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/.test(value);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const keys = (value: Record<string, unknown>, names: readonly string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const validStamp = ({ at, pid }: Record<string, unknown>) => count(pid) && pid !== 0 && typeof at === 'string' &&
  at.length === 24 && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;
const editorCode = (value: unknown): value is string => typeof value === 'string' &&
  /^editor_[a-z0-9_]{1,48}(?![\s\S])/.test(value);
const verificationKeys = ['files', 'tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'durationMs'] as const;
const usageKeys = ['inputTokens', 'outputTokens', 'estimatedUsdMicros', 'subscriptionCoveredUsdMicros'] as const;
function validUsage(value: unknown): value is EditorUsage {
  const row = object(value);
  return keys(row, usageKeys) && usageKeys.every(key => count(row[key]));
}
const receipt = <K extends Step>(state: State, step: K) =>
  state.entries[steps.indexOf(step)]?.receipt as Receipts[K] | undefined;

function validReceipt(state: State, step: Step, value: unknown) {
  const row = object(value);
  switch (step) {
    case 'prepare':
      return keys(row, ['baseSha', 'sourceSha', 'oracleSha']) && typeof row.baseSha === 'string' &&
        [40, 64].includes(row.baseSha.length) && !/[^a-f0-9]/.test(row.baseSha) && hex(row.sourceSha) && hex(row.oracleSha);
    case 'red': case 'green': case 'suite': {
      const red = step === 'red';
      const base = receipt(state, 'prepare');
      return keys(row, ['stage', 'status', 'oracleDigest', ...verificationKeys]) && row.stage === step &&
        row.status === (red ? 'expected-failure' : 'passed') && hex(row.oracleDigest) &&
        verificationKeys.every(key => count(row[key])) && row.cancelled === 0 && row.skipped === 0 && row.todo === 0 &&
        row.fail === (red ? 1 : 0) && (step === 'suite'
          ? Number(row.files) > 0 && Number(row.tests) >= Number(row.files) && row.pass === row.tests
          : row.files === 1 && row.tests === 4 && row.pass === (red ? 3 : 4) && base &&
            row.oracleDigest === hash(`${oracle}\0${base.oracleSha}\n`) &&
            (red || row.oracleDigest === receipt(state, 'red')?.oracleDigest));
    }
    case 'ask_receipt': case 'build_receipt': {
      const ask = step === 'ask_receipt';
      const { usage } = row;
      return keys(row, ['mode', 'sessionId', 'patchCalls', 'usage']) && row.mode === (ask ? 'ask' : 'build') &&
        row.patchCalls === (ask ? 0 : 1) && typeof row.sessionId === 'string' &&
        /^sess_[0-9a-fA-F]{1,128}(?![\s\S])/.test(row.sessionId) && validUsage(usage) &&
        usage.estimatedUsdMicros === usage.subscriptionCoveredUsdMicros;
    }
    case 'ask_checked': case 'edit_checkpointed':
      return keys(row, ['sourceSha']) && hex(row.sourceSha) &&
        (row.sourceSha === receipt(state, 'prepare')?.sourceSha) === (step === 'ask_checked');
    case 'candidate':
      return keys(row, ['sourceSha', 'patchSha']) && hex(row.patchSha) &&
        row.sourceSha === receipt(state, 'edit_checkpointed')?.sourceSha;
    default: return value === null;
  }
}

function readState(value: unknown, identity: Pick<State, 'attemptId' | 'batchId' | 'incidentId' | 'proof'>): State {
  const row = object(value);
  const proof = object(row.proof);
  const started = object(row.started);
  const { failure, entries } = row;
  const valid = (condition: unknown) => requireThat(condition, 'storage', 'invalid_repair_state');
  valid(keys(row, ['schema', 'kind', 'attemptId', 'batchId', 'incidentId', 'proof', 'started', 'entries', 'failure']) &&
    row.schema === 1 && row.kind === 'repair' && row.attemptId === identity.attemptId && row.batchId === identity.batchId &&
    row.incidentId === identity.incidentId && keys(proof, ['fingerprint', 'childId']) &&
    proof.fingerprint === identity.proof.fingerprint && proof.childId === identity.proof.childId &&
    keys(started, ['at', 'pid']) && validStamp(started));
  requireThat(Array.isArray(entries) && entries.length <= steps.length, 'storage', 'invalid_repair_state');
  const state = row as unknown as State;
  entries.forEach((entry, i) => {
    const item = object(entry);
    valid(keys(item, ['at', 'pid', 'step', 'receipt']) && validStamp(item) && item.step === steps[i] &&
      validReceipt(state, steps[i], item.receipt));
  });
  if (failure !== null) {
    const failed = object(failure);
    const next = steps[entries.length];
    const fields = ['at', 'pid', 'stage', 'code'];
    if (Object.hasOwn(failed, 'usage')) {
      valid(isEditorStep(failed.stage) && (failed.usage === null || validUsage(failed.usage)));
      fields.push('usage');
    }
    valid(keys(failed, fields) && validStamp(failed) && next !== undefined &&
      (failed.stage === next || (failed.stage === 'recovery' && receipt(state, 'edit_checkpointed'))) &&
      (failed.code === failureCode(failed.stage as Step | 'recovery') ||
        (isEditorStep(failed.stage) && editorCode(failed.code))));
  }
  return state;
}

async function eligible(batchId: string): Promise<Proof> {
  const report = await runBatch('inspect', batchId).catch(() => null);
  requireThat(report?.ok && report.id === batchId && report.command === 'inspect', 'evidence', 'batch_inspect_failed');
  const matches = report.incidents.filter(row => row.job === 'daily-import' && row.incidentId === 'B01');
  requireThat(matches.length === 1, 'evidence', 'daily_import_b01_not_unique');
  const [row] = matches;
  const { state, outcome, childId } = row.investigation;
  requireThat(row.decision === 'proof-required' && row.signature.frame === frame && row.signature.family === 'pagination' &&
    row.signature.code === 'TypeError' && row.scope.target === 'sample/importer.ts' && state === 'finished' &&
    outcome === 'supported_diagnosis' && hex(row.fingerprint) && typeof childId === 'string' && hex(childId),
  'evidence', 'unsupported_repair_evidence');
  return { fingerprint: row.fingerprint, childId };
}

const isEditorStep = (step: unknown) => step === 'ask_receipt' || step === 'build_receipt';
const failureCode = (stage: Step | 'recovery') => `${stage}_failed`;
const isEditorError = (error: unknown): error is EditorError =>
  error instanceof Error && error.constructor.name === 'EditorError';
function safeFailure(stage: Step | 'recovery', error: unknown) {
  if (isEditorStep(stage) && isEditorError(error)) {
    const code = (error as Error & { code?: unknown }).code ?? error.message;
    if (editorCode(code)) return code;
  }
  if (error instanceof RepairError && error.stage === stage && isEditorStep(stage) && editorCode(error.code)) return error.code;
  return failureCode(stage);
}

function summarizeUsage(state: State) {
  const known: EditorUsage[] = [];
  let editorIntents = 0;
  for (const mode of ['ask', 'build'] as const) {
    if (receipt(state, `${mode}_intent`) === undefined) continue;
    editorIntents++;
    const step = `${mode}_receipt` as const;
    const usage = receipt(state, step)?.usage ?? (state.failure?.stage === step ? state.failure.usage : null);
    if (usage) known.push(usage);
  }
  // Decimal strings retain exact sums even beyond Number.MAX_SAFE_INTEGER.
  const knownTotals = known.length ? Object.fromEntries(usageKeys.map(key =>
    [key, known.reduce((sum, usage) => sum + BigInt(usage[key]), 0n).toString()] as const)) : null;
  return { editorIntents, editorUsage: { knownTotals, unknownIntents: editorIntents - known.length } };
}

function readPatch(path: string, expected: string, missingAllowed = false) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd: number;
  try { fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
  catch (error) {
    if (missingAllowed && (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const s = fstatSync(fd);
    requireThat(s.isFile() && s.uid === process.getuid?.() && s.nlink === 1 && !(s.mode & 0o077) &&
      s.size > 0 && s.size <= patchLimit, 'candidate', 'candidate_failed');
    const bytes = Buffer.alloc(s.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    requireThat(offset === s.size && hash(bytes.subarray(0, offset)) === expected, 'candidate', 'candidate_failed');
    return true;
  } finally { closeSync(fd); }
}

function savePatch(dir: string, patch: Buffer, expected: string, recorded: boolean) {
  const path = join(dir, patchName);
  // Under the writer lease; reconcile an artifact committed just before a kill.
  if (readPatch(path, expected, !recorded)) return;
  const temp = join(dir, `.patch-${randomUUID()}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeAll(fd, patch); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

export async function runRepair(command: Command, batchId: string, incidentId: string, options: Options = {}) {
  requireThat(['start', 'inspect', 'resume'].includes(command) && typeof batchId === 'string' && batchId.length <= 64 &&
    /^[a-zA-Z0-9]/.test(batchId) && !/[^a-zA-Z0-9_-]/.test(batchId) && (!options.holdAfterEdit || command === 'start'),
  'input', 'invalid_usage');
  requireThat(incidentId === 'B01', 'evidence', 'repair_scope_refused');
  const attemptId = repairAttemptId(batchId, incidentId);
  const proof = await eligible(batchId);
  const identity = { attemptId, batchId, incidentId, proof } as const;
  const initial: State = { schema: 1, kind: 'repair', ...identity, started: stamp(), entries: [], failure: null };
  let store: RunStore;
  try { store = new RunStore(attemptId, command, initial); }
  catch (error) {
    const code = error instanceof RunError && error.message === 'Run is busy' ? 'attempt_busy' :
      error instanceof RunError && error.message === 'Run ID already exists' ? 'attempt_exists' : 'attempt_unavailable';
    throw new RepairError('storage', code);
  }
  try {
    let raw: unknown;
    try { raw = store.read(); } catch { throw new RepairError('storage', 'invalid_repair_state'); }
    const state = readState(raw, identity);
    const edit = join(store.dir, 'edit');
    const fresh = (name: string) => join(store.dir, `${name}-${randomUUID()}`);
    const next = () => steps[state.entries.length];
    const report = () => {
      const complete = next() === undefined;
      const patch = complete ? receipt(state, 'candidate') : undefined;
      if (patch) {
        try { readPatch(join(store.dir, patchName), patch.patchSha); }
        catch { throw new RepairError('candidate', 'review_patch_invalid'); }
      }
      const pending = !complete && !receipt(state, 'edit_checkpointed');
      return { ok: !state.failure && !pending, ...state, stage: state.failure?.stage ?? next() ?? 'complete',
        ...summarizeUsage(state),
        ...(state.failure ? { error: state.failure.code } : pending ? { error: 'pre_checkpoint_state_not_resumable' } : {}),
        ...(patch ? { outcome: 'local_candidate', humanReviewRequired: true,
          patch: { path: `${attemptId}/${patchName}`, sha256: patch.patchSha } } : {}) };
    };
    if (command === 'inspect' || next() === undefined || state.failure ||
        (command === 'resume' && !receipt(state, 'edit_checkpointed'))) return report();

    const record = <K extends Step>(step: K, data: Receipts[K]) => {
      requireThat(next() === step && validReceipt(state, step, data), step, failureCode(step));
      state.entries.push({ ...stamp(), step, receipt: data });
      try { store.save(state); } catch (error) { state.entries.pop(); throw error; }
    };
    const fail = (stage: Step | 'recovery', error: unknown) => {
      const usage: unknown = isEditorStep(stage) && isEditorError(error) ? error.usage : null;
      state.failure = { ...stamp(), stage, code: safeFailure(stage, error),
        ...(isEditorStep(stage) ? { usage: validUsage(usage) ? { ...usage } : null } : {}) };
      store.save(state);
      return report();
    };
    if (command === 'start') {
      try {
        const base = fresh('red');
        record('prepare', prepare(base, edit));
        record('red', verify(base, 'red'));
        for (const mode of ['ask', 'build'] as const) {
          record(`${mode}_intent`, null);
          let editor: typeof import('./editor.ts');
          try { editor = await import('./editor.ts'); }
          catch { throw new RepairError(`${mode}_receipt`, 'editor_unavailable'); }
          record(`${mode}_receipt`, await editor.runEditor(edit, mode));
          record(mode === 'ask' ? 'ask_checked' : 'edit_checkpointed', checkEdit(edit, mode));
        }
      } catch (error) { return fail(next(), error); }
      const checkpoint = state.entries.at(-1)!;
      options.emit?.({ ...identity, ...checkpoint, event: 'edit_checkpointed' });
      if (options.holdAfterEdit) {
        options.emit?.({ ...identity, ...stamp(), event: 'hold_after_edit' });
        await setTimeout(60_000);
      }
    }

    let stage: Step | 'recovery' = 'recovery';
    try {
      const base = fresh('base');
      const head = fresh('head');
      const actual = prepare(base, fresh('pristine'));
      const expected = receipt(state, 'prepare')!;
      const edited = receipt(state, 'edit_checkpointed')!;
      requireThat(actual.baseSha === expected.baseSha && actual.sourceSha === expected.sourceSha &&
        actual.oracleSha === expected.oracleSha && checkEdit(edit, 'build').sourceSha === edited.sourceSha,
      stage, 'recovery_failed');
      const prior = receipt(state, 'candidate');
      stage = prior ? 'recovery' : 'candidate';
      const { patch, patchSha, sourceSha } = candidate(base, edit, head);
      const bytes = Buffer.from(patch);
      requireThat(sourceSha === edited.sourceSha && bytes.length > 0 && bytes.length <= patchLimit &&
        patchSha === hash(bytes) && (!prior || patchSha === prior.patchSha), stage, failureCode(stage));
      savePatch(store.dir, bytes, patchSha, Boolean(prior));
      if (!prior) record('candidate', { patchSha, sourceSha });
      for (const check of ['green', 'suite'] satisfies VerificationStage[]) {
        stage = check;
        if (!receipt(state, check)) record(check, verify(head, check));
      }
      stage = 'complete';
      record('complete', null);
    } catch (error) { return fail(stage, error); }
    return report();
  } finally { store.close(); }
}
