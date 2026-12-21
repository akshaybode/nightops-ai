import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, toolStep,
  type JsonObject, type ToolDefinition } from '@future-agi/omega-core';
import { candidateBranch, createPublicClient, PublicCloudError, verifyPublicCandidate, verifyRefs } from './public.ts';

const project = 'akshaybode_nightops-ai';
const organization = 'akshaybode';
const workflowId = 'nightops-b01-public-gate';
const stepId = 'verify-public-candidate';
const gate = { id: 9, name: 'Sonar way' };
const optionalMetrics = ['new_coverage', 'new_duplicated_lines_density'];
const limits = new Map<string, [string, number, number, number]>([
  ['new_coverage', ['LT', 80, 0, 100]],
  ['new_duplicated_lines_density', ['GT', 3, 0, 100]],
  ['new_security_hotspots_reviewed', ['LT', 100, 0, 100]],
  ...['new_security_rating', 'new_reliability_rating', 'new_maintainability_rating']
    .map((key): [string, [string, number, number, number]] => [key, ['GT', 1, 1, 5]]),
]);

class SonarEvidenceError extends Error {}

function requireSonar(ok: unknown, code = 'sonar_evidence_rejected'): asserts ok {
  if (!ok) throw new SonarEvidenceError(code);
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function object(value: unknown): Record<string, unknown> {
  const row = record(value);
  requireSonar(row);
  return row;
}
function number(value: unknown) {
  requireSonar(typeof value === 'string' && /^[0-9]{1,16}(?:\.[0-9]{1,12})?(?![\s\S])$/.test(value));
  return Number(value);
}
function gateStatus(value: unknown) {
  requireSonar(value === 'OK' || value === 'ERROR');
  return value;
}
function analysisDate(value: unknown) {
  requireSonar(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:?\d\d)(?![\s\S])/.test(value));
  const wall = value.slice(0, 19);
  const local = Date.parse(`${wall}Z`);
  const instant = Date.parse(value);
  requireSonar(Number.isFinite(instant) && Number.isFinite(local) && new Date(local).toISOString().startsWith(wall));
  return new Date(instant).toISOString();
}
function readStatus(value: unknown) {
  const { status: rawStatus, ignoredConditions, conditions } = object(object(value).projectStatus);
  const status = gateStatus(rawStatus);
  requireSonar(typeof ignoredConditions === 'boolean' && Array.isArray(conditions) && conditions.length <= limits.size);
  const seen = new Set<string>();
  const measured = new Set<string>();
  const checked = conditions.map(entry => {
    const { metricKey, comparator, errorThreshold, actualValue, status: condition, ignored } = object(entry);
    requireSonar(typeof metricKey === 'string' && !seen.has(metricKey));
    seen.add(metricKey);
    const rule = limits.get(metricKey);
    requireSonar(rule && comparator === rule[0] && number(errorThreshold) === rule[1]);
    const [, threshold, min, max] = rule;
    if (optionalMetrics.includes(metricKey) && condition === 'NO_VALUE') {
      requireSonar(actualValue === undefined && (ignored === undefined || (ignored === true && ignoredConditions)));
      return { metricKey, comparator, threshold, status: 'NO_VALUE', actual: null } as const;
    }
    requireSonar(ignored === undefined || ignored === false);
    const actual = number(actualValue);
    requireSonar(actual >= min && actual <= max && (min !== 1 || Number.isSafeInteger(actual)));
    const fails = comparator === 'GT' ? actual > threshold : actual < threshold;
    requireSonar(condition === (fails ? 'ERROR' : 'OK'));
    measured.add(metricKey);
    return { metricKey, comparator, threshold, status: condition, actual };
  });
  requireSonar([...limits.keys()].every(key => optionalMetrics.includes(key) || measured.has(key)) &&
    (status === 'ERROR') === checked.some(condition => condition.status === 'ERROR'));
  return { status, ignoredConditions, conditions: checked, missingMetrics: optionalMetrics.filter(key => !measured.has(key)) };
}

type ToolEvidence = JsonObject & { ok: boolean };

export async function verifyPublicGate(client: ReturnType<typeof createPublicClient>, pr: number,
  headSha: string, patchSha: string, localBaseSha?: string): Promise<ToolEvidence> {
  const github = await verifyPublicCandidate(client, pr, headSha, patchSha, localBaseSha);
  const branch = candidateBranch(headSha);
  const pullRequest = String(pr);
  const latestMain = async () => {
    const { analyses } = object(await client.sonar('project_analyses/search', { project, branch: 'main', ps: '1' }));
    requireSonar(Array.isArray(analyses) && analyses.length === 1, 'sonar_main_rejected');
    const { key, revision } = object(analyses[0]);
    requireSonar(typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(key) &&
      revision === github.baseSha, 'sonar_main_rejected');
    return key;
  };
  const readPr = async () => {
    const { pullRequests } = object(await client.sonar('project_pull_requests/list', { project }));
    requireSonar(Array.isArray(pullRequests), 'sonar_pr_rejected');
    const rows = pullRequests.map(value => {
      const row = object(value);
      requireSonar(typeof row.key === 'string' && /^[1-9][0-9]{0,15}(?![\s\S])/.test(row.key), 'sonar_pr_rejected');
      return row;
    }).filter(row => row.key === pullRequest || row.branch === branch);
    requireSonar(rows.length === 1, 'sonar_pr_rejected');
    const row = rows[0];
    requireSonar(row.key === pullRequest && row.branch === branch && row.target === 'main' &&
      object(row.commit).sha === headSha, 'sonar_pr_rejected');
    return { analysisDate: analysisDate(row.analysisDate), status: gateStatus(object(row.status).qualityGateStatus) };
  };
  const analysisId = await latestMain();
  const sonarPr = await readPr();
  const assigned = object(object(await client.sonar('qualitygates/get_by_project', { organization, project })).qualityGate);
  requireSonar((assigned.id === gate.id || assigned.id === String(gate.id)) && assigned.name === gate.name, 'sonar_gate_mismatch');
  const main = readStatus(await client.sonar('qualitygates/project_status', { analysisId }));
  const pull = readStatus(await client.sonar('qualitygates/project_status', { projectKey: project, pullRequest }));
  requireSonar(pull.status === sonarPr.status &&
    (github.sonarConclusion === 'failure') === (pull.status === 'ERROR'), 'sonar_pr_rejected');
  requireSonar(isDeepStrictEqual(await readPr(), sonarPr) && await latestMain() === analysisId, 'sonar_analysis_changed');
  // The GitHub proof already performed the full read. Check just the refs again after Sonar.
  await verifyRefs(client, github.baseSha, headSha);
  const evidence = { github, sonar: { region: 'EU', project, organization, gate,
    main: { analysisId, revision: github.baseSha, ...main },
    pullRequest: { key: pullRequest, branch, target: 'main', headSha, ...sonarPr, ...pull } } };
  return main.status === 'OK' && pull.status === 'OK' && !main.ignoredConditions && !pull.ignoredConditions
    ? { ok: true, evidence } :
    { ok: false, error: 'sonar_gate_failed', evidence };
}

export async function inspectCandidate(batchId: string) {
  const { RepairError, repairAttemptId, runRepair } = await import('../repair/pipeline.ts');
  const local = await runRepair('inspect', batchId, 'B01');
  const attemptId = repairAttemptId(batchId, 'B01');
  if (!local.ok || local.stage !== 'complete' || local.outcome !== 'local_candidate' ||
      local.failure !== null || local.attemptId !== attemptId || local.editorIntents !== 2 ||
      local.editorUsage.unknownIntents !== 0 || !local.patch || local.patch.path !== `${attemptId}/review.patch` ||
      !/^[a-f0-9]{64}(?![\s\S])/.test(local.patch.sha256)) throw new RepairError('gate', 'local_candidate_required');
  const prepare = local.entries[0];
  const baseSha = record(prepare?.receipt)?.baseSha;
  if (prepare?.step !== 'prepare' || typeof baseSha !== 'string') throw new RepairError('gate', 'local_base_rejected');
  return { attemptId, patch: { sha256: local.patch.sha256 }, baseSha };
}

export async function gateRepairCandidate(batchId: string, pr: number, headSha: string) {
  return runPublicCandidateGate(await inspectCandidate(batchId), pr, headSha);
}

type CandidateReceipt = { attemptId: string; patch: { sha256: string }; baseSha?: string };

/** Public proof only; the CLI supplies this receipt after local inspection. */
export async function runPublicCandidateGate({ attemptId, patch, baseSha }: CandidateReceipt,
  pr: number, headSha: string, transport?: Parameters<typeof createPublicClient>[0]) {
  const report = { workflowId, attemptId, pr, headSha, patch, humanReviewRequired: true, releaseBlocked: true };
  let calls = 0;
  let result: ToolEvidence | undefined;
  const tool: ToolDefinition = {
    name: 'verify_public_candidate', description: 'Read fixed public GitHub and Sonar evidence for the inspected repair.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnly: true, destructive: false, idempotent: true },
    async execute() {
      if (++calls !== 1) throw new Error('unexpected_repeat');
      try { result = await verifyPublicGate(createPublicClient(transport), pr, headSha, patch.sha256, baseSha); }
      catch (error) {
        result = { ok: false, error: error instanceof PublicCloudError ? error.reason :
          error instanceof SonarEvidenceError ? error.message : 'public_verification_failed' };
      }
      return result;
    },
  };
  try {
    const { workflow, tools } = defineWorkflow({ id: workflowId, name: 'NightOps B01 public candidate gate',
      steps: [toolStep(stepId, tool, { arguments: {}, retry: { maxAttempts: 1 } })] });
    const registry = new ToolRegistry({ validateInput: true }).register(tools[0]);
    const runtime = new OmegaRuntime({ tools: registry, journal: false, autoTracing: false, trace: { record() {} } });
    const run = await new AgentWorkflowRunner({ runtime, journal: false, maxConcurrency: 1 }).run(workflow, { input: {} });
    const [step, extra] = run.steps.filter(row => row.kind === 'tool');
    const summary = { ...report, workflowRunId: /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(run.id) ? run.id : null,
      stepStatus: step?.nodeId === stepId ? step.status : null };
    if (run.workflowId !== workflowId || run.status !== 'succeeded' || extra || step?.nodeId !== stepId ||
        step.status !== 'succeeded' || !step.toolResult?.ok || step.toolResult.name !== tool.name ||
        calls !== 1 || !result || !isDeepStrictEqual(step.toolResult.content, result)) {
      return { ...summary, ok: false, outcome: 'gate_blocked', decision: 'blocked', error: 'workflow_failed' };
    }
    return { ...summary, ...result, outcome: result.ok ? 'automatic_gate_passed' : 'gate_blocked',
      decision: result.ok ? 'public_gate_verified' : 'blocked' };
  } catch {
    return { ...report, ok: false, outcome: 'gate_blocked', decision: 'blocked', stepStatus: null, error: 'workflow_failed' };
  }
}
