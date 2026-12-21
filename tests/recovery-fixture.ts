import type { RecoveryServices } from '../src/repair/recovery.ts';

export const priorPatchSha = '0e8b8a6fd19aca43b877b30413196e9a4cfe578fdc1260fc4dddb453d8a6428c';
export const ratingMetric = 'new_maintainability_rating';

// No test registration or external services: an isolated manual check can replace rework.
export function syntheticRatingFailure() {
  const batchId = 'synthetic-b01';
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const pr = 73;
  const receipt = { attemptId: 'd'.repeat(64), patch: { sha256: priorPatchSha }, baseSha };
  const rating = { metricKey: ratingMetric, comparator: 'GT', threshold: 1, status: 'OK', actual: 1 };
  const conditions = [rating, ...['new_reliability_rating', 'new_security_rating'].map(metricKey => ({ ...rating, metricKey })),
    { metricKey: 'new_security_hotspots_reviewed', comparator: 'LT', threshold: 100, status: 'OK', actual: 100 }];
  const services = {
    receipt: async () => structuredClone(receipt),
    draft: async () => ({ pr, headSha, baseSha }),
    gate: async () => ({
      ...structuredClone(receipt), pr, headSha, workflowId: 'nightops-b01-public-gate', workflowRunId: 'synthetic-rating',
      ok: false, stepStatus: 'succeeded', error: 'sonar_gate_failed', outcome: 'gate_blocked', decision: 'blocked',
      releaseBlocked: true, humanReviewRequired: true,
      evidence: {
        github: { pr, headSha, baseSha, patchSha: priorPatchSha, sonarConclusion: 'failure' },
        sonar: {
          main: { revision: baseSha, status: 'OK', ignoredConditions: false, conditions: structuredClone(conditions) },
          pullRequest: { key: String(pr), headSha, target: 'main', branch: 'codex/b01-cursor-v2',
            status: 'ERROR', ignoredConditions: false,
            conditions: structuredClone(conditions).map((c, i) => i === 0 ? { ...c, status: 'ERROR', actual: 2 } : c) },
        },
      },
    }),
    async rework(): ReturnType<RecoveryServices['rework']> { throw new Error('Inject an offline rework double'); },
  } satisfies RecoveryServices;
  return { batchId, headSha, services };
}
