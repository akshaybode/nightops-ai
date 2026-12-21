import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { runPublicCandidateGate } from '../cloud/candidate.ts';
import { candidateBranch, createPublicClient, HISTORICAL_HEAD, reconcileDraft } from '../cloud/public.ts';
import { RunError, RunStore } from '../store.ts';

const repo = 'akshaybode/nightops-ai';
const slot = 'b01-public-recovery';
const patchName = 'retry.patch';
const metrics = ['new_maintainability_rating', 'new_security_rating', 'new_reliability_rating'] as const;
const usageKeys = ['inputTokens', 'outputTokens', 'estimatedUsdMicros', 'subscriptionCoveredUsdMicros'] as const;
type Metric = typeof metrics[number];
type Usage = Record<typeof usageKeys[number], number>;
type Receipt = Parameters<typeof runPublicCandidateGate>[0];
type Draft = Awaited<ReturnType<typeof reconcileDraft>>;
type ReworkResult = { ok: boolean; error?: string; patchSha?: string; usage: Usage | null };
export type RecoveryServices = {
  receipt: (batchId: string) => Promise<Receipt>;
  draft: (headSha: string) => Promise<Draft>;
  gate: (receipt: Receipt, pr: number, headSha: string) => Promise<unknown>;
  rework: (dir: string, priorPatchSha: string, metric: string) => Promise<ReworkResult>;
};
type Options = { holdAfterDraft?: boolean; emit?: (event: object) => void };
const stamp = () => ({ at: new Date().toISOString(), pid: process.pid });
type Stamp = ReturnType<typeof stamp>;
type Identity = { runKey: string; receipt: Pick<Receipt, 'attemptId' | 'patch'>; draft: Draft };
type Verdict = 'passed' | 'failed' | 'unverified' | 'dirty' | 'actionable';
type Scan = Stamp & { verdict: Verdict; metric: Metric | null };
type Local = Stamp & { status: 'local_patch' | 'rework_failed' | 'rework_invalid'; usage: Usage | null; patchSha: string | null };
type State = Identity & { schema: 1; checkpoint: Stamp; scans: Stamp[]; gate: Scan | null; local: Local | null };

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hex = (value: unknown, length = 64): value is string =>
  typeof value === 'string' && value.length === length && !/[^a-f0-9]/.test(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown) => count(value) && value > 0;
const row = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const keys = (value: Record<string, unknown>, ...names: string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const validStamp = (value: Record<string, unknown>) => positive(value.pid) && typeof value.at === 'string' &&
  value.at.length === 24 && Number.isFinite(Date.parse(value.at)) && new Date(value.at).toISOString() === value.at;
const after = (value: Record<string, unknown>, prior: Stamp) => validStamp(value) && String(value.at) >= prior.at;
const metric = (value: unknown): value is Metric => metrics.some(key => key === value);
const validUsage = (value: unknown): value is Usage => keys(row(value), ...usageKeys) && usageKeys.every(key => count(row(value)[key]));

function readState(value: unknown, identity: Identity): State {
  const s = row(value);
  const r = row(s.receipt), p = row(r.patch), d = row(s.draft), c = row(s.checkpoint);
  const expected = identity.draft;
  const state = s as unknown as State;
  if (!keys(s, 'schema', 'runKey', 'receipt', 'draft', 'checkpoint', 'scans', 'gate', 'local') ||
      s.schema !== 1 || s.runKey !== identity.runKey || !keys(r, 'attemptId', 'patch') ||
      r.attemptId !== identity.receipt.attemptId || !keys(p, 'sha256') || p.sha256 !== identity.receipt.patch.sha256 ||
      !keys(d, 'pr', 'headSha', 'baseSha') || d.pr !== expected.pr || d.headSha !== expected.headSha ||
      d.baseSha !== expected.baseSha || !keys(c, 'pid', 'at') || !validStamp(c) ||
      !Array.isArray(s.scans) || s.scans.length > 2) throw new Error('invalid_recovery_state');
  let prior = state.checkpoint;
  for (const scan of state.scans) {
    if (!keys(row(scan), 'pid', 'at') || !after(row(scan), prior)) throw new Error('invalid_scan_intent');
    prior = scan;
  }
  if (s.gate !== null) {
    const g = row(s.gate);
    if (!state.scans.length || !keys(g, 'pid', 'at', 'verdict', 'metric') || !after(g, prior) || g.pid !== prior.pid ||
        !['passed', 'failed', 'unverified', 'dirty', 'actionable'].some(v => v === g.verdict) ||
        !(g.verdict === 'actionable' ? metric(g.metric) : g.metric === null)) throw new Error('invalid_gate_receipt');
  }
  if (s.local !== null) {
    const l = row(s.local);
    if (state.gate?.verdict !== 'actionable' || !keys(l, 'pid', 'at', 'status', 'usage', 'patchSha') ||
        !after(l, state.gate) || l.pid !== state.gate.pid ||
        !(l.usage === null || validUsage(l.usage)) ||
        !(l.status === 'local_patch' ? hex(l.patchSha) && l.patchSha !== identity.receipt.patch.sha256 :
          (l.status === 'rework_failed' || l.status === 'rework_invalid') && l.patchSha === null)) throw new Error('invalid_rework_receipt');
  }
  return state;
}

function classify(value: unknown, { receipt, draft }: Identity): Pick<Scan, 'verdict' | 'metric'> {
  const unverified = { verdict: 'unverified', metric: null } as const;
  const g = row(value), e = row(g.evidence), gh = row(e.github), sonar = row(e.sonar);
  const main = row(sonar.main), pull = row(sonar.pullRequest);
  const { pr, headSha, baseSha } = draft;
  const digest = receipt.patch.sha256;
  if (g.workflowId !== 'nightops-b01-public-gate' || g.stepStatus !== 'succeeded' ||
      typeof g.workflowRunId !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(g.workflowRunId) ||
      g.attemptId !== receipt.attemptId || g.pr !== pr || g.headSha !== headSha || row(g.patch).sha256 !== digest ||
      gh.pr !== pr || gh.headSha !== headSha || gh.baseSha !== baseSha || gh.patchSha !== digest ||
      main.revision !== baseSha || pull.key !== String(pr) || pull.headSha !== headSha ||
      pull.target !== 'main' || pull.branch !== candidateBranch(headSha)) return unverified;
  const comparable = main.status === 'OK' && main.ignoredConditions === false && pull.ignoredConditions === false;
  if (g.ok === true && g.outcome === 'automatic_gate_passed' && g.decision === 'public_gate_verified' &&
      comparable && pull.status === 'OK' && gh.sonarConclusion === 'success') return { verdict: 'passed', metric: null };
  if (g.ok !== false || g.error !== 'sonar_gate_failed' || g.outcome !== 'gate_blocked' || g.decision !== 'blocked') return unverified;
  const failed = { verdict: 'failed', metric: null } as const;
  if (!comparable || pull.status !== 'ERROR' || gh.sonarConclusion !== 'failure' ||
      !Array.isArray(pull.conditions) || pull.conditions.length > 6) return failed;
  const failures = new Set<Metric>();
  const seen = new Set<string>();
  for (const condition of pull.conditions) {
    const { status, metricKey, comparator, threshold, actual } = row(condition);
    const optional = metricKey === 'new_coverage' || metricKey === 'new_duplicated_lines_density';
    if (!(optional || metric(metricKey) || metricKey === 'new_security_hotspots_reviewed') || seen.has(metricKey)) return failed;
    seen.add(metricKey);
    if (status === 'OK' || (status === 'NO_VALUE' && optional)) continue;
    if (status !== 'ERROR' || !metric(metricKey) || comparator !== 'GT' || threshold !== 1 ||
        !count(actual) || actual < 2 || actual > 5) return failed;
    failures.add(metricKey);
  }
  const chosen = metrics.find(key => failures.has(key));
  return chosen ? { verdict: 'actionable', metric: chosen } : failed;
}

function validPatch(dir: string, digest: string) {
  try {
    const fd = openSync(join(dir, patchName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) ||
          stat.size < 1 || stat.size > 64 * 1024) return false;
      const bytes = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const n = readSync(fd, bytes, used, bytes.length - used, null);
        if (!n) break;
        used += n;
      }
      return used === stat.size && sha256(bytes.subarray(0, used)) === digest;
    } finally { closeSync(fd); }
  } catch { return false; }
}

export async function recoverPublic(batchId: string, headSha: string, options: Options = {}) {
  const { inspectCandidate, runPublicCandidateGate } = await import('../cloud/candidate.ts');
  return recover(batchId, headSha, {
    receipt: inspectCandidate,
    draft: sha => reconcileDraft(createPublicClient(), sha),
    gate: runPublicCandidateGate,
    async rework(dir, priorPatchSha, metric) {
      const { rework } = await import('./rework.ts');
      return rework(dir, priorPatchSha, metric);
    },
  }, options);
}

export async function recover(batchId: string, headSha: string, services: RecoveryServices, options: Options = {}) {
  const flags = { releaseBlocked: true, humanReviewRequired: true } as const;
  let store: RunStore | undefined;
  let state: State | undefined;
  let attemptId: string | null = null;
  let adopted: Identity | undefined;
  let reason = 'invalid_usage';
  const context = () => ({ ...stamp(), ...flags, attemptId, runKey: adopted?.runKey ?? null,
    originalPatchSha: adopted?.receipt.patch.sha256 ?? null,
    pr: adopted?.draft.pr ?? null, headSha: adopted?.draft.headSha ?? null, baseSha: adopted?.draft.baseSha ?? null,
    checkpointAt: state?.checkpoint.at ?? null, checkpointPid: state?.checkpoint.pid ?? null,
    scanAttempts: state?.scans.length ?? null });
  const blocked = (error: string) => ({ ok: false, outcome: 'recovery_blocked', decision: 'blocked', error, ...context() });
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/.test(batchId) || !hex(headSha, 40)) return blocked(reason);
    reason = 'original_receipt_rejected';
    const { attemptId: receiptId, patch, baseSha: localBaseSha } = await services.receipt(batchId);
    if (!hex(receiptId) || !hex(patch.sha256)) return blocked(reason);
    attemptId = receiptId;
    const receipt = { attemptId, patch: { sha256: patch.sha256 } };
    const historical = headSha === HISTORICAL_HEAD;
    if (!historical && !hex(localBaseSha, 40)) return blocked('local_base_rejected');
    reason = 'draft_rejected';
    const d = await services.draft(headSha);
    if (!positive(d.pr) || d.headSha !== headSha || !hex(d.baseSha, 40) || d.baseSha === headSha) return blocked(reason);
    if (!historical && d.baseSha !== localBaseSha) return blocked('local_base_rejected');
    const draft = { pr: d.pr, headSha, baseSha: d.baseSha };
    const identity = adopted = { runKey: sha256(JSON.stringify([repo, 'B01', draft.baseSha])), receipt, draft };
    const initial: State = { schema: 1, ...identity, checkpoint: stamp(), scans: [], gate: null, local: null };
    reason = 'recovery_store_unavailable';
    let started = false;
    // Use one physical slot for this fixed scope: a moved base cannot mint a new budget.
    try { store = new RunStore(slot, 'start', initial); started = true; }
    catch (error) {
      if (!(error instanceof RunError) || error.message !== 'Run ID already exists') throw error;
      store = new RunStore(slot, 'resume');
    }
    reason = 'recovery_state_rejected';
    const current = readState(store.read(), identity);
    const active = store;
    state = current;
    const save = () => active.save(readState(current, identity));
    const terminal = (replay: boolean) => {
      const { gate, local } = current;
      if (!gate) return blocked('gate_read_budget_exhausted');
      const audit = { replay, gateAt: gate.at, gatePid: gate.pid, publicScan: replay ? 'historical' : 'current',
        gateVerdict: gate.verdict, retryConsumed: gate.verdict === 'actionable' };
      if (gate.verdict === 'passed' && !replay) return { ...context(), ...audit, ok: true,
        outcome: 'automatic_gate_passed', decision: 'public_gate_verified' };
      const patchSha = local?.patchSha;
      const localPatch = patchSha && validPatch(active.dir, patchSha) ? { path: `${slot}/${patchName}`, sha256: patchSha } : null;
      const error = gate.verdict === 'passed' ? 'historical_gate_only' : gate.verdict === 'actionable' ?
        !local ? 'retry_interrupted_or_reply_lost' : patchSha ? (localPatch ? 'local_rework_requires_review' : 'local_patch_invalid') : local.status :
        gate.verdict === 'failed' ? 'quality_gate_failed' : gate.verdict === 'dirty' ? 'recovery_directory_dirty' : 'public_gate_unverified';
      return { ...blocked(error), ...audit, ...(gate.metric ? { metric: gate.metric,
        reworkAt: local?.at ?? null, reworkPid: local?.pid ?? null, usage: local?.usage ?? null, localPatch } : {}) };
    };
    if (current.gate) return terminal(true);
    if (current.scans.length >= 2) return terminal(false);
    if (started && options.holdAfterDraft) {
      options.emit?.({ event: 'draft_checkpointed', ...context() });
      await setTimeout(60_000);
      reason = 'draft_rejected';
      const live = await services.draft(headSha);
      if (live.pr !== draft.pr || live.headSha !== headSha || live.baseSha !== draft.baseSha) return blocked(reason);
    }
    reason = 'recovery_checkpoint_failed';
    current.scans.push(stamp());
    save();
    let verdict: Pick<Scan, 'verdict' | 'metric'>;
    try { verdict = classify(await services.gate({ ...receipt, baseSha: localBaseSha }, draft.pr, draft.headSha), identity); }
    catch { verdict = { verdict: 'unverified', metric: null }; }
    if (verdict.verdict === 'actionable') {
      let clean = false;
      try { const files = readdirSync(active.dir); clean = files.length === 1 && files[0] === 'state.json'; }
      catch { /* Fail closed, including an unreadable retry directory. */ }
      if (!clean) verdict = { verdict: 'dirty', metric: null };
    }
    // An actionable terminal gate record is also the retry intent. Commit them atomically.
    current.gate = { ...stamp(), ...verdict };
    save();
    if (verdict.metric) {
      let usage: Usage | null = null;
      let status: Local['status'] = 'rework_failed';
      let patchSha: string | null = null;
      try {
        const result = row(await services.rework(active.dir, receipt.patch.sha256, verdict.metric));
        if (validUsage(result.usage)) usage = result.usage;
        if (result.ok === true && hex(result.patchSha) && result.patchSha !== receipt.patch.sha256 &&
            validPatch(active.dir, result.patchSha)) {
          status = 'local_patch';
          patchSha = result.patchSha;
        } else if (result.ok !== false) status = 'rework_invalid';
      } catch { /* Intent remains consumed even if this receipt cannot be saved. */ }
      current.local = { ...stamp(), status, usage, patchSha };
      save();
    }
    return terminal(false);
  } catch {
    return blocked(reason);
  } finally {
    store?.close();
  }
}
