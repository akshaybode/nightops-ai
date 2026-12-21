import { createHash } from 'node:crypto';

const REPO = 'akshaybode/nightops-ai';
const GITHUB = `https://api.github.com/repos/${REPO}/`;
const SONAR = 'https://sonarcloud.io';
const PROJECT = 'akshaybode_nightops-ai';
export const HISTORICAL_HEAD = '8f52b3d0fdb265473f888847344d0e2e5292b9d3';
const HISTORICAL_BRANCH = 'codex/b01-cursor';
const CURRENT_BRANCH = 'codex/b01-cursor-v2';
const BASE = 'main';
const draftPath = (branch: string) => `pulls?state=all&head=${encodeURIComponent(`akshaybode:${branch}`)}&per_page=2`;
const fixedGithubPaths = new Set([
  draftPath(HISTORICAL_BRANCH), draftPath(CURRENT_BRANCH),
  ...[BASE, HISTORICAL_BRANCH, CURRENT_BRANCH].map(branch => `git/ref/heads/${branch}`),
]);
export const candidateBranch = (headSha: string) => headSha === HISTORICAL_HEAD ? HISTORICAL_BRANCH : CURRENT_BRANCH;
const SOURCE = 'sample/importer.ts';
const WORKFLOW = '.github/workflows/verification.yml';
const BODY_LIMIT = 512 * 1024;
const SHA = /^[a-f0-9]{40}(?![\s\S])/;
const DIGEST = /^[a-f0-9]{64}(?![\s\S])/;

const githubPath = /^(?:pulls\/[1-9][0-9]{0,15}|commits\/[a-f0-9]{40}\?per_page=2|git\/commits\/[a-f0-9]{40}|git\/trees\/[a-f0-9]{40}\?recursive=1|commits\/[a-f0-9]{40}\/check-runs\?filter=latest&per_page=50|actions\/workflows\/verification\.yml\/runs\?event=pull_request&head_sha=[a-f0-9]{40}&per_page=50|actions\/runs\/[1-9][0-9]{0,15}\/attempts\/[1-9][0-9]{0,15}\/jobs\?per_page=50)$/;
const sonarKeys = new Set(['id', 'project', 'projectKey', 'organization', 'component', 'analysisId', 'pullRequest', 'branch', 'ps', 'p', 'metricKeys']);

type Reason = 'invalid_request' | 'deadline' | 'request_limit' | 'request_timeout' | 'request_failed' |
  'access_denied' | 'rate_limited' | 'http_rejected' | 'body_limit' | 'invalid_response' |
  'pr_rejected' | 'local_base_rejected' | 'ref_changed' | 'commit_rejected' | 'patch_mismatch' | 'checks_rejected' | 'actions_rejected';

export class PublicCloudError extends Error {
  readonly reason: Reason;

  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

function requireThat(condition: unknown, reason: Reason): asserts condition {
  if (!condition) throw new PublicCloudError(reason);
}

function object(value: unknown, reason: Reason = 'invalid_response'): Record<string, unknown> {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), reason);
  return value as Record<string, unknown>;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function readJson(response: Response, checkTime: () => void): Promise<unknown> {
  const reader = response.body?.getReader();
  requireThat(reader, 'invalid_response');
  try {
    const bytes = new Uint8Array(BODY_LIMIT);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      checkTime();
      if (done) break;
      requireThat(value.length <= BODY_LIMIT - used, 'body_limit');
      bytes.set(value, used);
      used += value.length;
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
    } catch {
      throw new PublicCloudError('invalid_response');
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** All requests share the client's 60 s / 24 request budget; there is no cache or retry. */
export function createPublicClient({ http = fetch, now = () => performance.now() }: {
  http?: typeof fetch;
  now?: () => number;
} = {}) {
  const deadline = now() + 60_000;
  let requests = 0;

  async function get(url: URL) {
    const started = now();
    const limit = Math.floor(Math.min(8_000, deadline - started));
    requireThat(limit > 0, 'deadline');
    requireThat(requests < 24, 'request_limit');
    requests++;
    const controller = new AbortController();
    const checkTime = () => {
      const time = now();
      requireThat(time < deadline, 'deadline');
      requireThat(!controller.signal.aborted && time < started + limit, 'request_timeout');
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new PublicCloudError(now() >= deadline ? 'deadline' : 'request_timeout'));
        controller.abort();
      }, limit);
    });
    try {
      const data = await Promise.race([expire, (async () => {
        const response = await http(url, { method: 'GET', credentials: 'omit', redirect: 'error',
          cache: 'no-store', signal: controller.signal,
          headers: { Accept: 'application/json', 'User-Agent': 'nightops-public-proof' } });
        if (response.status !== 200 || response.redirected || controller.signal.aborted) {
          void response.body?.cancel().catch(() => {});
          checkTime();
          requireThat(response.status !== 429, 'rate_limited');
          requireThat(response.status !== 401 && response.status !== 403, 'access_denied');
          throw new PublicCloudError('http_rejected');
        }
        return readJson(response, checkTime);
      })()]);
      checkTime();
      return data;
    } catch (error) {
      if (error instanceof PublicCloudError) throw error;
      checkTime();
      throw new PublicCloudError('request_failed');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  return {
    github(path: string) {
      requireThat(fixedGithubPaths.has(path) || matches(path, githubPath), 'invalid_request');
      return get(new URL(`${GITHUB}${path}`));
    },
    sonar(path: string, query: Readonly<Record<string, string>> = {}) {
      requireThat(matches(path, /^[a-z][a-z0-9_]{0,39}\/[a-z][a-z0-9_]{0,39}$/), 'invalid_request');
      object(query, 'invalid_request');
      const entries = Object.entries(query);
      requireThat(entries.length <= 10 && entries.every(([key, value]) =>
        sonarKeys.has(key) && matches(value, /^[A-Za-z0-9_.,:-]{1,400}$/)), 'invalid_request');
      const url = new URL(`${SONAR}/api/${path}`);
      url.search = new URLSearchParams(entries).toString();
      return get(url);
    },
  };
}

function sameRepo(value: unknown) {
  return object(value).full_name === REPO;
}

function completeList(value: unknown, key: string, reason: Reason) {
  const data = object(value, reason);
  const items = data[key];
  requireThat(Array.isArray(items) && items.length <= 50 && data.total_count === items.length, reason);
  return items.map(item => object(item, reason));
}

function only<T>(items: T[], reason: Reason) {
  requireThat(items.length === 1, reason);
  return items[0];
}

function succeeded(item: Record<string, unknown>) {
  return item.status === 'completed' && item.conclusion === 'success';
}

function sonarDashboard(value: unknown, pr: number) {
  if (typeof value !== 'string' || value.length > 512) return false;
  try {
    const url = new URL(value);
    return url.origin === SONAR && url.pathname === '/dashboard' && !url.username && !url.password && !url.hash &&
      url.searchParams.size === 2 && url.searchParams.get('id') === PROJECT && url.searchParams.get('pullRequest') === String(pr);
  } catch {
    return false;
  }
}

function patchDigest(value: unknown) {
  requireThat(typeof value === 'string' && value.length <= 8192 && !value.includes('\r'), 'patch_mismatch');
  const hunk = value.endsWith('\n') ? value.slice(0, -1).split('\n') : value.split('\n');
  const header = /^@@ -([1-9][0-9]*),7 \+\1,7 @@(?: [^\r\n]+)?$/.exec(hunk[0]);
  requireThat(header && hunk.length === 9 && hunk.slice(1).every((line, i) =>
    line.startsWith(i === 3 ? '-' : i === 4 ? '+' : ' ')), 'patch_mismatch');
  const patch = [`diff --git a/${SOURCE} b/${SOURCE}`, `--- a/${SOURCE}`, `+++ b/${SOURCE}`,
    `@@ -${header[1]},7 +${header[1]},7 @@`, ...hunk.slice(1), ''].join('\n');
  return createHash('sha256').update(patch).digest('hex');
}

export async function verifyRefs(client: ReturnType<typeof createPublicClient>, baseSha: string, headSha: string) {
  for (const [branch, sha] of [[BASE, baseSha], [candidateBranch(headSha), headSha]]) {
    const ref = object(await client.github(`git/ref/heads/${branch}`));
    const target = object(ref.object, 'ref_changed');
    requireThat(ref.ref === `refs/heads/${branch}` && target.type === 'commit' && target.sha === sha, 'ref_changed');
  }
}

async function findDraft(client: ReturnType<typeof createPublicClient>, headSha: string) {
  const branch = candidateBranch(headSha);
  const rows = await client.github(draftPath(branch));
  requireThat(Array.isArray(rows) && rows.length === 1, 'pr_rejected');
  const pull = object(rows[0], 'pr_rejected');
  const head = object(pull.head, 'pr_rejected');
  const base = object(pull.base, 'pr_rejected');
  const { number: pr } = pull;
  const { sha: baseSha } = base;
  requireThat(positive(pr) && pull.state === 'open' && pull.draft === true &&
    head.ref === branch && head.sha === headSha && sameRepo(head.repo) &&
    base.ref === BASE && matches(baseSha, SHA) && baseSha !== headSha && sameRepo(base.repo), 'pr_rejected');
  return { pr, headSha, baseSha };
}

/** Find the existing draft for the pinned branch without creating or mutating anything. */
export async function reconcileDraft(client: ReturnType<typeof createPublicClient>, headSha: string) {
  requireThat(matches(headSha, SHA), 'invalid_request');
  const draft = await findDraft(client, headSha);
  await verifyRefs(client, draft.baseSha, headSha);
  return draft;
}

/** Re-run this uncached proof before use; keep the expected head and receipt digest fixed. */
export async function verifyPublicCandidate(client: ReturnType<typeof createPublicClient>, pr: number,
  headSha: string, patchSha: string, localBaseSha?: string) {
  requireThat(positive(pr) && matches(headSha, SHA) && matches(patchSha, DIGEST), 'invalid_request');
  const historical = headSha === HISTORICAL_HEAD;
  requireThat(historical || matches(localBaseSha, SHA), 'local_base_rejected');
  const branch = candidateBranch(headSha);
  const draft = await findDraft(client, headSha);
  requireThat(draft.pr === pr, 'pr_rejected');
  const get = async (path: string) => object(await client.github(path));
  const readPr = async () => {
    const pull = await get(`pulls/${pr}`);
    const head = object(pull.head, 'pr_rejected');
    const base = object(pull.base, 'pr_rejected');
    requireThat(pull.number === pr && pull.state === 'open' && pull.merged === false && pull.draft === true &&
      pull.changed_files === 1 && head.ref === branch && head.sha === headSha && sameRepo(head.repo) &&
      base.ref === BASE && matches(base.sha, SHA) && base.sha !== headSha && sameRepo(base.repo), 'pr_rejected');
    return base.sha;
  };
  const baseSha = await readPr();
  requireThat(baseSha === draft.baseSha, 'ref_changed');
  requireThat(historical || baseSha === localBaseSha, 'local_base_rejected');
  const commit = await get(`commits/${headSha}?per_page=2`);
  requireThat(commit.sha === headSha && Array.isArray(commit.parents) && commit.parents.length === 1 &&
    object(commit.parents[0]).sha === baseSha && Array.isArray(commit.files), 'commit_rejected');
  const file = object(only(commit.files, 'commit_rejected'));
  requireThat(file.filename === SOURCE && file.status === 'modified' && file.additions === 1 &&
    file.deletions === 1 && file.changes === 2 && matches(file.sha, SHA), 'commit_rejected');
  requireThat(patchDigest(file.patch) === patchSha, 'patch_mismatch');

  // A file patch omits mode changes. Compare the two complete trees as well.
  const baseCommit = await get(`git/commits/${baseSha}`);
  requireThat(baseCommit.sha === baseSha, 'commit_rejected');
  const tree = async (value: unknown) => {
    const { sha } = object(value, 'commit_rejected');
    requireThat(matches(sha, SHA), 'commit_rejected');
    const data = await get(`git/trees/${sha}?recursive=1`);
    requireThat(data.sha === sha && data.truncated === false && Array.isArray(data.tree), 'commit_rejected');
    const leaves = new Map<string, { mode: string; type: string; sha: string }>();
    for (const entry of data.tree) {
      const { path, mode, type, sha: oid } = object(entry, 'commit_rejected');
      requireThat(typeof path === 'string' && typeof mode === 'string' && typeof type === 'string' &&
        matches(oid, SHA) && !leaves.has(path), 'commit_rejected');
      // Ancestor tree IDs necessarily change for the importer edit.
      if (type === 'tree' && mode === '040000' && SOURCE.startsWith(`${path}/`)) continue;
      leaves.set(path, { mode, type, sha: oid });
    }
    return leaves;
  };
  const before = await tree(baseCommit.tree);
  const after = await tree(object(commit.commit, 'commit_rejected').tree);
  const importer = before.get(SOURCE);
  requireThat(importer?.type === 'blob' && importer.mode === '100644' && before.size === after.size, 'commit_rejected');
  for (const [path, old] of before) {
    const next = after.get(path);
    requireThat(next && next.mode === old.mode && next.type === old.type &&
      (path === SOURCE ? next.sha === file.sha && next.sha !== old.sha : next.sha === old.sha), 'commit_rejected');
  }

  const checks = completeList(await get(`commits/${headSha}/check-runs?filter=latest&per_page=50`),
    'check_runs', 'checks_rejected');
  const check = (name: string, appId: number, slug: string, allowFailure = false) => {
    const item = only(checks.filter(row => row.name === name && object(row.app, 'checks_rejected').id === appId &&
      object(row.app, 'checks_rejected').slug === slug), 'checks_rejected');
    const { id, conclusion } = item;
    requireThat(positive(id) && item.head_sha === headSha && item.status === 'completed' &&
      (conclusion === 'success' || (allowFailure && conclusion === 'failure')), 'checks_rejected');
    return { id, item, conclusion };
  };
  const sonar = check('SonarCloud Code Analysis', 12526, 'sonarqubecloud', true);
  requireThat(sonarDashboard(sonar.item.details_url, pr), 'checks_rejected');
  const tests = check('Tests and coverage', 15368, 'github-actions');
  const suiteId = object(tests.item.check_suite, 'actions_rejected').id;
  requireThat(positive(suiteId), 'actions_rejected');

  const runs = completeList(await get(`actions/workflows/verification.yml/runs?event=pull_request&head_sha=${headSha}&per_page=50`),
    'workflow_runs', 'actions_rejected');
  const run = only(runs.filter(row => row.check_suite_id === suiteId), 'actions_rejected');
  const { id: runId, run_attempt: runAttempt } = run;
  requireThat(positive(runId) && positive(runAttempt) && run.path === WORKFLOW && run.event === 'pull_request' &&
    run.head_sha === headSha && run.head_branch === branch && succeeded(run) && sameRepo(run.repository) &&
    sameRepo(run.head_repository) && Array.isArray(run.pull_requests), 'actions_rejected');
  const runPr = object(only(run.pull_requests, 'actions_rejected'));
  const runHead = object(runPr.head, 'actions_rejected');
  const runBase = object(runPr.base, 'actions_rejected');
  requireThat(runPr.number === pr && runHead.sha === headSha && runHead.ref === branch &&
    runBase.sha === baseSha && runBase.ref === BASE, 'actions_rejected');

  const jobs = completeList(await get(`actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=50`), 'jobs', 'actions_rejected');
  const job = only(jobs.filter(row => row.name === 'Tests and coverage'), 'actions_rejected');
  const { id: jobId } = job;
  requireThat(positive(jobId) && job.run_id === runId && job.run_attempt === runAttempt && job.head_sha === headSha &&
    job.check_run_url === `${GITHUB}check-runs/${tests.id}` && succeeded(job) && Array.isArray(job.steps), 'actions_rejected');
  const steps = job.steps.map(step => object(step, 'actions_rejected'));
  for (const name of ['Detect PR changes to the importer', 'Require pagination regression for importer changes',
    'Generate LCOV with Node test coverage']) {
    requireThat(succeeded(only(steps.filter(step => step.name === name), 'actions_rejected')), 'actions_rejected');
  }

  requireThat(await readPr() === baseSha, 'ref_changed');
  await verifyRefs(client, baseSha, headSha);
  return { pr, headSha, baseSha, patchSha, sonarCheckId: sonar.id, sonarConclusion: sonar.conclusion,
    testsCheckId: tests.id, suiteId, runId, runAttempt, jobId };
}
