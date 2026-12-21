import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { runPublicCandidateGate } from '../src/cloud/candidate.ts';
import { createPublicClient, reconcileDraft } from '../src/cloud/public.ts';
import { recover, type RecoveryServices } from '../src/repair/recovery.ts';
import { temporaryState } from './fixtures.ts';

// Synthetic B01 proof only: neither the local inspector nor real fetch is used.
const pr = 73;
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const unrelatedSha = 'c'.repeat(40);
const source = 'sample/importer.ts';
const repo = { full_name: 'akshaybode/nightops-ai' };
const project = 'akshaybode_nightops-ai';
const historical = { pr: 1, headSha: '8f52b3d0fdb265473f888847344d0e2e5292b9d3', branch: 'codex/b01-cursor' };
const branch = 'codex/b01-cursor-v2';
const analysisId = 'synthetic-main-73';
const github = (path: string) => `https://api.github.com/repos/${repo.full_name}/${path}`;
const draftsUrl = (ref: string) => github(`pulls?state=all&head=akshaybode%3A${encodeURIComponent(ref)}&per_page=2`);
const sonar = (path: string) => `https://sonarcloud.io/api/${path}`;
const hunk = [
  '     });',
  '     for (const { id } of page.rows) staged.push({ id });',
  ' ',
  '-    if (page.nextCursor === null) {',
  '+    if (page.nextCursor == null) {',
  '       publication.rows = staged;',
  '       return;',
  '     }',
].join('\n');
const header = '@@ -55,7 +55,7 @@';
const sha256 = createHash('sha256').update(
  `diff --git a/${source} b/${source}\n--- a/${source}\n+++ b/${source}\n${header}\n${hunk}\n`,
).digest('hex');
const legacyReceipt = { attemptId: 'd'.repeat(64), patch: { sha256 } };
const receipt = { ...legacyReceipt, baseSha };
const regression = 'Require pagination regression for importer changes';
const success = { status: 'completed', conclusion: 'success' };
const mandatory = ['new_maintainability_rating', 'new_reliability_rating', 'new_security_rating', 'new_security_hotspots_reviewed'];
type GateStatus = { status: string; ignoredConditions: boolean; conditions: {
  metricKey: string; comparator: string; errorThreshold: string; status: string; actualValue?: string; ignored?: boolean;
}[] };

function fixture(identity = { pr, headSha, branch }) {
  const { pr, headSha, branch } = identity;
  const head = { sha: headSha, ref: branch, repo };
  const base = { sha: baseSha, ref: 'main', repo };
  const draft = { number: pr, state: 'open', draft: true, head, base };
  const pull = { ...draft, merged: false, changed_files: 1 };
  const file = { filename: source, status: 'modified', additions: 1, deletions: 1, changes: 2,
    sha: '1'.repeat(40), patch: `${header} export async function importPages(\n${hunk}` };
  const before = { sha: '2'.repeat(40), truncated: false, tree: [
    { path: source, mode: '100644', type: 'blob', sha: '3'.repeat(40) },
    { path: 'package.json', mode: '100644', type: 'blob', sha: '4'.repeat(40) },
  ] };
  const after = { sha: '5'.repeat(40), truncated: false, tree: before.tree.map(entry =>
    ({ ...entry, sha: entry.path === source ? file.sha : entry.sha })) };
  const commit = { sha: headSha, parents: [{ sha: baseSha }], files: [file], commit: { tree: { sha: after.sha } } };
  const sonarCheck = { id: 101, name: 'SonarCloud Code Analysis', head_sha: headSha, ...success,
    app: { id: 12526, slug: 'sonarqubecloud' }, details_url: `https://sonarcloud.io/dashboard?id=${project}&pullRequest=${pr}` };
  const testsCheck = { id: 102, name: 'Tests and coverage', head_sha: headSha, ...success,
    app: { id: 15368, slug: 'github-actions' }, check_suite: { id: 103 } };
  const run = { id: 104, run_attempt: 2, check_suite_id: 103, event: 'pull_request', head_sha: headSha,
    head_branch: branch, ...success, repository: repo, head_repository: repo, pull_requests: [{ number: pr, head, base }],
    path: '.github/workflows/verification.yml' };
  const job = { id: 105, run_id: 104, run_attempt: 2, head_sha: headSha, ...success, name: testsCheck.name,
    check_run_url: github('check-runs/102'), steps: ['Detect PR changes to the importer', regression,
      'Generate LCOV with Node test coverage'].map(name => ({ name, ...success })) };
  const mainAnalysis = { key: analysisId, revision: baseSha };
  const sonarPr = { key: String(pr), branch, target: 'main', commit: { sha: headSha },
    analysisDate: '2026-12-19T14:30:00+0000', status: { qualityGateStatus: 'OK' } };
  const gate = { id: '9', name: 'Sonar way' };
  const mainStatus: GateStatus = { status: 'OK', ignoredConditions: false, conditions: [
    ...mandatory.slice(0, 3).map(metricKey => ({ metricKey, comparator: 'GT', errorThreshold: '1', actualValue: '1.0', status: 'OK' })),
    { metricKey: mandatory[3], comparator: 'LT', errorThreshold: '100', actualValue: '100', status: 'OK' },
    { metricKey: 'new_duplicated_lines_density', comparator: 'GT', errorThreshold: '3', actualValue: '0', status: 'OK' },
  ] };
  const pullStatus: GateStatus = { ...mainStatus, conditions: [
    ...structuredClone(mainStatus.conditions),
    { metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', status: 'NO_VALUE' },
  ] };
  const otherSonarPrs: typeof sonarPr[] = branch === historical.branch ? [] : [
    { ...sonarPr, key: String(historical.pr), branch: historical.branch, commit: { sha: historical.headSha } },
  ];
  return { identity, pull, drafts: [draft], file, commit, before, after, sonarCheck, testsCheck, run, job, mainAnalysis,
    sonarPr, otherSonarPrs, gate, mainStatus, pullStatus, refs: { base: baseSha, head: headSha },
    finalRefs: { base: baseSha, head: headSha }, finalHeadRef: branch };
}

type Fixture = ReturnType<typeof fixture>;

function offline(f = fixture(), transportFault?: () => Response | 'timeout') {
  const { pr, headSha, branch } = f.identity;
  const routes = new Map<string, unknown>([
    [draftsUrl(branch), f.drafts],
    [github(`pulls/${pr}`), f.pull],
    [github(`commits/${headSha}?per_page=2`), f.commit],
    [github(`git/commits/${baseSha}`), { sha: baseSha, tree: { sha: f.before.sha } }],
    ...[f.before, f.after].map(tree => [github(`git/trees/${tree.sha}?recursive=1`), tree] as const),
    [github(`commits/${headSha}/check-runs?filter=latest&per_page=50`), { total_count: 2, check_runs: [f.sonarCheck, f.testsCheck] }],
    [github(`actions/workflows/verification.yml/runs?event=pull_request&head_sha=${headSha}&per_page=50`),
      { total_count: 1, workflow_runs: [f.run] }],
    [github('actions/runs/104/attempts/2/jobs?per_page=50'), { total_count: 1, jobs: [f.job] }],
    [sonar(`project_analyses/search?project=${project}&branch=main&ps=1`), { analyses: [f.mainAnalysis] }],
    [sonar(`project_pull_requests/list?project=${project}`), { pullRequests: [f.sonarPr, ...f.otherSonarPrs] }],
    [sonar(`qualitygates/get_by_project?organization=akshaybode&project=${project}`), { qualityGate: f.gate }],
    [sonar(`qualitygates/project_status?analysisId=${analysisId}`), { projectStatus: f.mainStatus }],
    [sonar(`qualitygates/project_status?projectKey=${project}&pullRequest=${pr}`), { projectStatus: f.pullStatus }],
  ]);
  const calls: { url: string; options?: RequestInit }[] = [];
  let elapsed = 0;
  const http: typeof fetch = async (input, options) => {
    const url = String(input);
    calls.push({ url, options });
    if (transportFault) {
      const fault = transportFault();
      if (fault !== 'timeout') return fault;
      elapsed += 8_001;
    }
    for (const [ref, key] of [['main', 'base'], [branch, 'head']] as const) {
      if (url === github(`git/ref/heads/${ref}`)) {
        const first = calls.filter(call => call.url === url).length === 1;
        const refs = first ? f.refs : f.finalRefs;
        const actualRef = !first && key === 'head' ? f.finalHeadRef : ref;
        return Response.json({ ref: `refs/heads/${actualRef}`, object: { type: 'commit', sha: refs[key] } });
      }
    }
    if (!routes.has(url)) throw new Error(`Unexpected offline URL: ${url}`);
    return Response.json(routes.get(url));
  };
  const transport = { http, now: () => elapsed };
  return { calls, run: (local: Parameters<typeof runPublicCandidateGate>[0] = receipt) =>
    runPublicCandidateGate(local, pr, headSha, transport),
    reconcile: () => reconcileDraft(createPublicClient(transport), headSha) };
}

function assertBlocked(result: unknown, error: string) {
  assert.partialDeepStrictEqual(result, { ok: false, stepStatus: 'succeeded', outcome: 'gate_blocked',
    decision: 'blocked', releaseBlocked: true, humanReviewRequired: true, error });
}

test('offline B01 reconciles the existing draft and both live refs', async () => {
  const fake = offline();
  assert.deepEqual(await fake.reconcile(), { pr, headSha, baseSha });
  assert.deepEqual(fake.calls.map(call => [call.options?.method, call.url]), [
    ['GET', draftsUrl(branch)], ['GET', github('git/ref/heads/main')], ['GET', github(`git/ref/heads/${branch}`)],
  ]);
});

const invalidDrafts: [string, (f: Fixture) => void, string][] = [
  ['absent', f => { f.drafts = []; }, 'pr_rejected'],
  ['closed', f => { f.drafts[0].state = 'closed'; }, 'pr_rejected'],
  ['duplicate', f => { f.drafts.push({ ...f.drafts[0], state: 'closed', number: pr + 1 }); }, 'pr_rejected'],
  ['historical branch with a current SHA', f => { f.drafts[0].head = { ...f.drafts[0].head, ref: historical.branch }; }, 'pr_rejected'],
  ['stale', f => { f.refs.head = unrelatedSha; }, 'ref_changed'],
  ['fork', f => { f.drafts[0].head.repo = { full_name: 'fork/nightops-ai' }; }, 'pr_rejected'],
];
for (const [label, change, reason] of invalidDrafts) {
  test(`offline B01 reconciliation blocks ${label} drafts`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(offline(f).reconcile(), { name: 'Error', message: reason, reason });
  });
}

test('offline B01 v2 Omega gate binds the public proofs but cannot certify strict CI', async () => {
  const fake = offline();
  const result = await fake.run();
  assert.partialDeepStrictEqual(result, {
    workflowId: 'nightops-b01-public-gate', ...legacyReceipt, pr, headSha, ok: true, stepStatus: 'succeeded',
    outcome: 'automatic_gate_passed', decision: 'public_gate_verified', humanReviewRequired: true, releaseBlocked: true,
    evidence: {
      github: { pr, headSha, baseSha, patchSha: sha256, sonarCheckId: 101, sonarConclusion: 'success',
        testsCheckId: 102, suiteId: 103,
        runId: 104, runAttempt: 2, jobId: 105 },
      sonar: { region: 'EU', project, organization: 'akshaybode', gate: { id: 9, name: 'Sonar way' },
        main: { analysisId, revision: baseSha, status: 'OK', ignoredConditions: false, missingMetrics: ['new_coverage'],
          conditions: [{ metricKey: 'new_maintainability_rating', comparator: 'GT', threshold: 1, actual: 1, status: 'OK' }] },
        pullRequest: { key: String(pr), branch, target: 'main', headSha, analysisDate: '2026-12-19T14:30:00.000Z',
          status: 'OK', ignoredConditions: false, missingMetrics: ['new_coverage'],
          conditions: [{ metricKey: 'new_coverage', comparator: 'LT', threshold: 80, actual: null, status: 'NO_VALUE' }] } },
    },
  });
  assert.match(result.workflowRunId ?? '', /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(fake.calls.slice(-2).map(call => call.url),
    [github('git/ref/heads/main'), github(`git/ref/heads/${branch}`)]);
  assert.equal(fake.calls[0].url, draftsUrl(branch));
  assert.equal(fake.calls.length, 21);
  for (const { url, options } of fake.calls) {
    const parsed = new URL(url);
    assert.equal(parsed.username + parsed.password, '');
    assert.equal(options?.method, 'GET');
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.body, undefined);
    assert.deepEqual([...new Headers(options?.headers).keys()], ['accept', 'user-agent']);
  }
});

test('offline B01 historical PR 1 keeps its pinned branch but cannot pass on previous main', async () => {
  const original = offline(fixture(historical));
  assert.partialDeepStrictEqual(await original.run(legacyReceipt), {
    ok: true, pr: historical.pr, releaseBlocked: true, humanReviewRequired: true,
    evidence: { sonar: { pullRequest: { branch: historical.branch } } },
  });
  assert.equal(original.calls[0].url, draftsUrl(historical.branch));
  const stale = fixture(historical);
  stale.refs.base = unrelatedSha;
  assertBlocked(await offline(stale).run(legacyReceipt), 'ref_changed');
  // Moving the PR's advertised base cannot change its head commit's parent.
  stale.pull.base.sha = unrelatedSha;
  assertBlocked(await offline(stale).run(legacyReceipt), 'commit_rejected');
});

test('offline B01 v2 gate rejects missing, malformed or stale local prepare base', async () => {
  for (const localBase of [undefined, `${baseSha}\n`, unrelatedSha]) {
    const fake = offline();
    assertBlocked(await fake.run({ ...legacyReceipt, baseSha: localBase }), 'local_base_rejected');
    assert.deepEqual(fake.calls.map(call => call.url), localBase === unrelatedSha ? [draftsUrl(branch), github(`pulls/${pr}`)] : []);
  }
});

test('offline B01 v2 keeps strict release blocked when coverage conditions are absent', async () => {
  const f = fixture();
  f.pullStatus.conditions = f.pullStatus.conditions.filter(condition => condition.metricKey !== 'new_coverage');
  assert.partialDeepStrictEqual(await offline(f).run(), {
    ok: true, decision: 'public_gate_verified', releaseBlocked: true, humanReviewRequired: true,
    evidence: { sonar: { main: { missingMetrics: ['new_coverage'] }, pullRequest: { missingMetrics: ['new_coverage'] } } },
  });
});

const invalid: [string, (f: Fixture) => void, string][] = [
  ['duplicate filtered draft', f => { f.drafts.push({ ...f.drafts[0] }); }, 'pr_rejected'],
  ['mixed PR branch', f => { f.pull.head = { ...f.pull.head, ref: historical.branch }; }, 'pr_rejected'],
  ['mixed Actions branch', f => { f.run.head_branch = historical.branch; }, 'actions_rejected'],
  ['mixed Actions PR branch', f => {
    const { head } = f.run.pull_requests[0];
    f.run.pull_requests[0].head = { ...head, ref: historical.branch };
  }, 'actions_rejected'],
  ['mixed Sonar branch', f => { f.sonarPr.branch = historical.branch; }, 'sonar_pr_rejected'],
  ['duplicate Sonar branch', f => { f.otherSonarPrs.push({ ...f.sonarPr, key: '74' }); }, 'sonar_pr_rejected'],
  ['mixed ref after Sonar', f => { f.finalHeadRef = historical.branch; }, 'ref_changed'],
  ['wrong PR', f => { f.pull.number++; }, 'pr_rejected'],
  ['wrong PR head SHA', f => { f.pull.head.sha = unrelatedSha; }, 'pr_rejected'],
  ['stale main ref', f => { f.refs.base = unrelatedSha; }, 'ref_changed'],
  ['head ref changes after Sonar', f => { f.finalRefs.head = unrelatedSha; }, 'ref_changed'],
  ['tampered patch', f => { f.file.patch = f.file.patch.replace('+    if (page.nextCursor == null)',
    '+    if (page.nextCursor === undefined)'); }, 'patch_mismatch'],
  ['other file changed', f => { f.after.tree[1].sha = unrelatedSha; }, 'commit_rejected'],
  ['importer mode changed', f => { f.after.tree[0].mode = '100755'; }, 'commit_rejected'],
  ['skipped tests check', f => { f.testsCheck.conclusion = 'skipped'; }, 'checks_rejected'],
  ['failed tests check', f => { f.testsCheck.conclusion = 'failure'; }, 'checks_rejected'],
  ['skipped Sonar check', f => { f.sonarCheck.conclusion = 'skipped'; }, 'checks_rejected'],
  ['incomplete failed Sonar check', f => {
    Object.assign(f.sonarCheck, { status: 'in_progress', conclusion: 'failure' });
  }, 'checks_rejected'],
  ['wrong Sonar App', f => { f.sonarCheck.app.id++; }, 'checks_rejected'],
  ['wrong Sonar project', f => { f.sonarCheck.details_url = f.sonarCheck.details_url.replace(project, 'unrelated'); }, 'checks_rejected'],
  ['missing Actions regression', f => { f.job.steps = f.job.steps.filter(step => step.name !== regression); }, 'actions_rejected'],
  ['failed Actions regression', f => { f.job.steps[1].conclusion = 'failure'; }, 'actions_rejected'],
  ['wrong Sonar PR', f => { f.sonarPr.key = '74'; }, 'sonar_pr_rejected'],
  ['wrong Sonar SHA', f => { f.sonarPr.commit.sha = unrelatedSha; }, 'sonar_pr_rejected'],
  ['stale Sonar main analysis', f => { f.mainAnalysis.revision = unrelatedSha; }, 'sonar_main_rejected'],
  ['wrong assigned gate', f => { f.gate.id = '10'; }, 'sonar_gate_mismatch'],
  ['malformed gate threshold', f => { f.mainStatus.conditions[0].errorThreshold = '1\n'; }, 'sonar_evidence_rejected'],
  ['legacy maintainability metric', f => { f.mainStatus.conditions[0].metricKey = 'new_sqale_rating'; }, 'sonar_evidence_rejected'],
  ['unsupported violations metric', f => { f.mainStatus.conditions[4].metricKey = 'new_violations'; }, 'sonar_evidence_rejected'],
];
for (const [label, change, error] of invalid) {
  test(`offline B01 blocks ${label}`, async () => {
    const f = fixture();
    change(f);
    assertBlocked(await offline(f).run(), error);
  });
}

for (const metric of mandatory) {
  test(`offline B01 requires ${metric} in both analyses`, async () => {
    for (const scope of ['mainStatus', 'pullStatus'] as const) {
      const f = fixture();
      f[scope].conditions = f[scope].conditions.filter(condition => condition.metricKey !== metric);
      assertBlocked(await offline(f).run(), 'sonar_evidence_rejected');
    }
  });
}

function failPrGate(f: Fixture) {
  f.sonarPr.status.qualityGateStatus = 'ERROR';
  f.pullStatus.status = 'ERROR';
  Object.assign(f.pullStatus.conditions.at(-1)!, { status: 'ERROR', actualValue: '79' });
}

test('offline B01 retains verified PR ERROR evidence without passing', async () => {
  const f = fixture();
  failPrGate(f);
  f.sonarCheck.conclusion = 'failure';
  const result = await offline(f).run();
  assertBlocked(result, 'sonar_gate_failed');
  assert.partialDeepStrictEqual(result, { evidence: {
    github: { sonarCheckId: 101, sonarConclusion: 'failure' },
    sonar: { main: { status: 'OK' }, pullRequest: { status: 'ERROR', conditions: [
      { metricKey: 'new_coverage', comparator: 'LT', threshold: 80, actual: 79, status: 'ERROR' },
    ] } },
  } });
});

test('offline Omega PR rating failure enters recovery once without passing the gate', async t => {
  temporaryState(t);
  const f = fixture();
  f.sonarPr.status.qualityGateStatus = f.pullStatus.status = 'ERROR';
  Object.assign(f.pullStatus.conditions[0], { status: 'ERROR', actualValue: '2' });
  f.sonarCheck.conclusion = 'failure';
  const fake = offline(f);
  const result = await fake.run();
  assertBlocked(result, 'sonar_gate_failed');
  const rework = t.mock.fn(async (_dir: string, _digest: string, _metric: string) => ({ ok: false, usage: null }));
  const services: RecoveryServices = { receipt: async () => receipt, draft: fake.reconcile, rework,
    async gate(local) { assert.deepEqual(local, receipt); return result; } };
  for (const replay of [false, true]) {
    assert.partialDeepStrictEqual(await recover('offline-b01-rating', headSha, services), {
      ok: false, decision: 'blocked', error: 'rework_failed', releaseBlocked: true, humanReviewRequired: true,
      metric: 'new_maintainability_rating', retryConsumed: true, gateVerdict: 'actionable', replay,
    });
  }
  assert.deepEqual(rework.mock.calls.map(call => call.arguments.slice(1)), [[sha256, 'new_maintainability_rating']]);
  assert.ok(fake.calls.every(call => call.options?.method === 'GET'));
});

test('offline B01 rejects both Sonar check and PR gate mismatch directions', async () => {
  const prError = fixture();
  failPrGate(prError);
  assertBlocked(await offline(prError).run(), 'sonar_pr_rejected');

  const checkFailure = fixture();
  checkFailure.sonarCheck.conclusion = 'failure';
  assertBlocked(await offline(checkFailure).run(), 'sonar_pr_rejected');
});

const nonPassingGates: [string, (f: Fixture) => void, string, object?][] = [
  ['WARN', f => { f.mainStatus.status = 'WARN'; }, 'sonar_evidence_rejected'],
  ['NONE', f => { f.mainStatus.status = 'NONE'; }, 'sonar_evidence_rejected'],
  ['ERROR', f => {
    f.mainStatus.status = 'ERROR';
    Object.assign(f.mainStatus.conditions[0], { status: 'ERROR', actualValue: '2' });
  }, 'sonar_gate_failed', { main: { status: 'ERROR' } }],
  ['ignored main conditions with OK', f => { f.mainStatus.ignoredConditions = true; }, 'sonar_gate_failed',
    { main: { status: 'OK', ignoredConditions: true, missingMetrics: ['new_coverage'] } }],
  ['ignored PR conditions with OK', f => {
    f.pullStatus.ignoredConditions = true;
    f.pullStatus.conditions.at(-1)!.ignored = true;
  }, 'sonar_gate_failed', { pullRequest: { status: 'OK', ignoredConditions: true, missingMetrics: ['new_coverage'] } }],
];
for (const [label, change, error, sonarProof] of nonPassingGates) {
  test(`offline B01 blocks gate ${label}`, async () => {
    const f = fixture();
    change(f);
    const result = await offline(f).run();
    assertBlocked(result, error);
    if (sonarProof) assert.partialDeepStrictEqual(result, { evidence: { sonar: sonarProof } });
  });
}

const transportFailures: [string, () => Response | 'timeout', string][] = [
  ['403', () => new Response(null, { status: 403 }), 'access_denied'],
  ['429', () => new Response(null, { status: 429 }), 'rate_limited'],
  ['malformed JSON', () => new Response('{'), 'invalid_response'],
  ['redirect', () => Response.redirect('https://invalid.example/never-follow'), 'http_rejected'],
  ['timeout', () => 'timeout', 'request_timeout'],
];
for (const [label, fault, error] of transportFailures) {
  test(`offline B01 blocks ${label} without retry`, async () => {
    const fake = offline(fixture(), fault);
    assertBlocked(await fake.run(), error);
    assert.equal(fake.calls.length, 1);
  });
}
