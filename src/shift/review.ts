import { gateRepairCandidate } from '../cloud/candidate.ts';
import { repairAttemptId, runRepair } from '../repair/pipeline.ts';
import { check, priorHead, safeReview, type PriorReview } from './ledger.ts';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const counts = (value: unknown) => {
  const { pass, fail } = record(value);
  return { pass, fail };
};

// Called only for the runner's reserved, opt-in review. No runtime overrides or retries.
export async function readPriorReview(): Promise<PriorReview> {
  try {
    const local = await runRepair('inspect', 'n04-fresh', 'B01');
    const attemptId = repairAttemptId('n04-fresh', 'B01');
    check(local.ok && local.stage === 'complete' && local.outcome === 'local_candidate' && local.failure === null &&
      local.attemptId === attemptId && local.editorIntents === 2 && local.editorUsage.unknownIntents === 0 &&
      local.patch?.path === `${attemptId}/review.patch`);
    const patch = local.patch.sha256;
    const tests = (stage: 'red' | 'green' | 'suite') => record(local.entries.find(entry => entry.step === stage)?.receipt);
    const suite = tests('suite');
    const result = record(await gateRepairCandidate('n04-fresh', 1, priorHead));
    const evidence = record(result.evidence);
    const github = record(evidence.github);
    const sonar = record(evidence.sonar);
    const pull = record(sonar.pullRequest);
    const main = record(sonar.main);
    check(result.pr === 1 && result.headSha === priorHead && result.attemptId === attemptId &&
      result.stepStatus === 'succeeded' && result.releaseBlocked === true && result.humanReviewRequired === true &&
      (result.ok === true ? result.outcome === 'automatic_gate_passed' :
        result.ok === false && result.outcome === 'gate_blocked' && result.error === 'sonar_gate_failed') &&
      record(result.patch).sha256 === patch && github.patchSha === patch && github.pr === 1 &&
      github.headSha === priorHead && sonar.project === 'akshaybode_nightops-ai' && sonar.organization === 'akshaybode' &&
      pull.key === '1' && pull.target === 'main' && pull.branch === 'codex/b01-cursor' && pull.headSha === priorHead &&
      main.revision === github.baseSha && (pull.status === 'OK' || pull.status === 'ERROR') &&
      github.sonarConclusion === (pull.status === 'OK' ? 'success' : 'failure') && Array.isArray(pull.missingMetrics));
    const missing = pull.missingMetrics.includes('new_coverage');
    return safeReview({ status: 'available', pr: 1, head: priorHead, base: github.baseSha, runId: github.runId,
      sonar: pull.status, gate: result.ok === true && !missing ? 'passed' : 'blocked', releaseBlocked: true,
      ...(missing ? { missingCoverage: true } : {}), red: counts(tests('red')), green: counts(tests('green')),
      suite: { ...counts(suite), files: suite.files, suites: suite.suites } });
  } catch { return { status: 'unavailable' }; }
}
