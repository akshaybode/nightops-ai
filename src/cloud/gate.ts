import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const SONAR = 'https://sonarcloud.io';
const GITHUB = 'https://api.github.com';
const MAIN = 'refs/heads/main';
const REPORT_LIMIT = 16_384;
const BODY_LIMIT = 65_536;
const REQUEST_MS = 8_000;
const TOTAL_MS = 120_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PROJECT = /^[A-Za-z0-9_.:-]{1,400}$/;
const SHA = /^[0-9a-fA-F]{40}$/;
const NUMBER = /^-?[0-9]{1,16}(?:\.[0-9]{1,16})?$/;
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504]);

type Reason = 'invalid_environment' | 'invalid_report' | 'deadline' | 'request_timeout' |
  'request_failed' | 'auth_failed' | 'retry_blocked' | 'http_rejected' | 'invalid_response' |
  'ce_rejected' | 'ce_poll_limit' | 'analysis_rejected' | 'gate_mismatch' | 'gate_rejected' | 'head_changed' |
  'unsafe_evidence' | 'unsafe_receipt';

type Clock = {
  now: () => number; // Monotonic milliseconds, for budgets.
  wallNow: () => number; // Unix milliseconds, for Retry-After and receipt stamps.
  sleep: (ms: number) => Promise<unknown>;
  timeout: (ms: number) => AbortSignal;
};

type Dependencies = { http: typeof fetch; clock: Clock };

class Blocked extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

function block(reason: Reason): never {
  throw new Blocked(reason);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) block('invalid_response');
  return value as Record<string, unknown>;
}

function config(env: NodeJS.ProcessEnv) {
  const { SONAR_TOKEN: token, SONAR_PROJECT_KEY: project, SONAR_ORGANIZATION: organization,
    SONAR_GATE_NAME: gate, GITHUB_SHA: sha, CHECKED_OUT_SHA: checkout, GITHUB_REPOSITORY: repository,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt } = env;
  const positive = /^[1-9][0-9]{0,19}$/;
  const repoName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== MAIN ||
      !matches(token, /^[A-Za-z0-9._~+/\-]{1,512}={0,2}$/) || !matches(project, PROJECT) ||
      !matches(organization, /^[A-Za-z0-9_-]{1,128}$/) ||
      !matches(gate, /^[A-Za-z0-9][A-Za-z0-9 ._()+:/&-]{0,127}$/) || gate.trim() !== gate ||
      !matches(sha, SHA) || !matches(checkout, SHA) || sha.toLowerCase() !== checkout.toLowerCase() ||
      !matches(repository, repoName) || /\/(?:\.|\.\.)$/.test(repository) ||
      !matches(runId, positive) || !matches(runAttempt, positive)) block('invalid_environment');
  return { token, project, organization, gate, sha: sha.toLowerCase(), repository, runId, runAttempt };
}

function taskFromReport(report: string, project: string) {
  if (Buffer.byteLength(report) > REPORT_LIMIT) block('invalid_report');
  const fields = new Map<string, string>();
  for (const line of report.split(/\r?\n/)) {
    if (line === '') continue;
    const field = /^([A-Za-z][A-Za-z0-9_.-]*)=([^\x00-\x1f\x7f]*)$/.exec(line);
    if (!field || fields.has(field[1])) block('invalid_report');
    fields.set(field[1], field[2]);
  }
  const id = fields.get('ceTaskId');
  if (!matches(id, ID) || fields.get('serverUrl') !== SONAR || fields.get('projectKey') !== project ||
      ['branch', 'branchName', 'sonar.branch.name'].some(key => fields.has(key) && fields.get(key) !== 'main') ||
      ['pullRequest', 'pullRequestKey', 'sonar.pullrequest.key'].some(key => fields.has(key))) block('invalid_report');
  return id;
}

// Anchor the fixed child lookup to an open directory on the Linux runner. Never
// follow a scanner-directory or report symlink, and don't block opening a FIFO.
function readReport() {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
  try {
    const dir = openSync('.scannerwork', O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      const fd = openSync(`/proc/self/fd/${dir}/report-task.txt`, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > REPORT_LIMIT) block('invalid_report');
        const data = Buffer.alloc(REPORT_LIMIT + 1);
        let used = 0;
        while (used < data.length) {
          const count = readSync(fd, data, used, data.length - used, used);
          if (count === 0) break;
          used += count;
        }
        if (used > REPORT_LIMIT || used !== stat.size) block('invalid_report');
        return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used));
      } finally {
        closeSync(fd);
      }
    } finally {
      closeSync(dir);
    }
  } catch {
    block('invalid_report');
  }
}

function retryDelay(header: string | null, now: number, status: number) {
  if (header === null && status !== 429) return 0;
  if (header !== null && /^[0-9]{1,10}$/.test(header)) return Number(header) * 1_000;
  if (header?.length === 29) {
    const time = Date.parse(header);
    if (Number.isFinite(time) && new Date(time).toUTCString() === header) return Math.max(0, time - now);
  }
  block('retry_blocked');
}

async function readJson(response: Response, checkTime: () => void) {
  const reader = response.body?.getReader();
  if (!reader) block('invalid_response');
  try {
    const data = Buffer.alloc(BODY_LIMIT);
    let used = 0;
    while (true) {
      const { done, value } = await reader.read();
      checkTime();
      if (done) break;
      if (value.length > BODY_LIMIT - used) block('invalid_response');
      data.set(value, used);
      used += value.length;
    }
    try {
      return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used))));
    } catch {
      block('invalid_response');
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function passingConditions(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 64) block('gate_rejected');
  const seen = new Set<string>();
  return value.map(entry => {
    const { status, metricKey, comparator, errorThreshold, actualValue, ignored } = object(entry);
    if (status !== 'OK' || (ignored !== undefined && ignored !== false) ||
        !matches(metricKey, ID) || seen.has(metricKey) || (comparator !== 'GT' && comparator !== 'LT') ||
        !matches(errorThreshold, NUMBER) || !matches(actualValue, NUMBER) ||
        (comparator === 'GT' ? Number(actualValue) > Number(errorThreshold) : Number(actualValue) < Number(errorThreshold))) {
      block('gate_rejected');
    }
    seen.add(metricKey);
    return { status, metricKey, comparator, errorThreshold, actualValue };
  });
}

/** Verify trusted scanner/checkout inputs; returned stdout is serialized and screened. */
export async function verifyMain(env: NodeJS.ProcessEnv, report: string, { http, clock }: Dependencies) {
  const startedAt = new Date(clock.wallNow()).toISOString();
  const deadline = clock.now() + TOTAL_MS;
  const { token, project, organization, gate, sha, repository, runId, runAttempt } = config(env);
  const taskId = taskFromReport(report, project);
  const buildString = `nightops-${runId}-${runAttempt}`;

  const remaining = () => {
    const ms = deadline - clock.now();
    if (ms < 1) block('deadline');
    return ms;
  };
  const pause = async (ms: number) => {
    if (ms >= remaining()) block('deadline');
    await clock.sleep(ms);
    remaining();
  };
  const get = async (url: URL) => {
    if (decodeURIComponent(url.href).includes(token)) block('unsafe_evidence');
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'nightops-main-gate' };
    if (url.origin === SONAR) headers.Authorization = `Bearer ${token}`;
    else if (url.origin !== GITHUB) block('request_failed');
    for (let attempt = 0; ; attempt++) {
      const limit = Math.floor(Math.min(REQUEST_MS, remaining()));
      const until = clock.now() + limit;
      const signal = clock.timeout(limit);
      const checkTime = () => {
        remaining();
        if (signal.aborted || clock.now() >= until) block('request_timeout');
      };
      let delay: number;
      try {
        const response = await http(url, { method: 'GET', headers, signal, redirect: 'error', cache: 'no-store' });
        if (response.status === 200) {
          checkTime();
          return await readJson(response, checkTime);
        }
        void response.body?.cancel().catch(() => {});
        checkTime();
        if (response.status === 401 || response.status === 403) block('auth_failed');
        if (!TRANSIENT.has(response.status)) block('http_rejected');
        if (attempt === 3) block('retry_blocked');
        delay = Math.max(500 * 2 ** attempt, retryDelay(response.headers.get('Retry-After'), clock.wallNow(), response.status));
      } catch (error) {
        if (error instanceof Blocked) throw error;
        checkTime();
        block('request_failed');
      }
      await pause(delay);
    }
  };
  const sonar = (path: string, query: Record<string, string>) => {
    const url = new URL(path, SONAR);
    url.search = new URLSearchParams(query).toString();
    return get(url);
  };

  let analysisId: string | undefined;
  for (let poll = 0; poll < 30; poll++) {
    const { task } = await sonar('/api/ce/task', { id: taskId });
    const ce = object(task);
    if (ce.id !== taskId || ce.componentKey !== project || ce.type !== 'REPORT' ||
        (Object.hasOwn(ce, 'organization') && ce.organization !== organization) ||
        (Object.hasOwn(ce, 'branch') && ce.branch !== 'main') || ce.branchType === 'PULL_REQUEST' ||
        Object.hasOwn(ce, 'pullRequest') || Object.hasOwn(ce, 'pullRequestKey') ||
        (Object.hasOwn(ce, 'revision') && (!matches(ce.revision, SHA) || ce.revision.toLowerCase() !== sha))) {
      block('ce_rejected');
    }
    if (ce.status === 'SUCCESS') {
      if (!matches(ce.analysisId, ID)) block('ce_rejected');
      analysisId = ce.analysisId;
      break;
    }
    if (ce.status !== 'PENDING' && ce.status !== 'IN_PROGRESS') block('ce_rejected');
    if (poll < 29) await pause(Math.min(4_000, 500 * 2 ** poll));
  }
  if (!analysisId) block('ce_poll_limit');

  // Without a branch override, Sonar returns the latest analysis for its default main branch.
  const { analyses } = await sonar('/api/project_analyses/search', { project, ps: '1' });
  if (!Array.isArray(analyses) || analyses.length !== 1) block('analysis_rejected');
  const analysis = object(analyses[0]);
  if (analysis.key !== analysisId || !matches(analysis.revision, SHA) || analysis.revision.toLowerCase() !== sha ||
      analysis.buildString !== buildString) block('analysis_rejected');

  const assigned = await sonar('/api/qualitygates/get_by_project', { organization, project });
  if (object(assigned.qualityGate).name !== gate) block('gate_mismatch');
  const status = await sonar('/api/qualitygates/project_status', { analysisId });
  const evidence = object(status.projectStatus);
  if (evidence.status !== 'OK' || evidence.ignoredConditions !== false) block('gate_rejected');
  const conditions = passingConditions(evidence.conditions);

  const head = await get(new URL(`/repos/${repository}/git/ref/heads/main`, GITHUB));
  const commit = object(head.object);
  if (head.ref !== MAIN || commit.type !== 'commit' || !matches(commit.sha, SHA) ||
      commit.sha.toLowerCase() !== sha) block('head_changed');
  remaining();
  const receipt = JSON.stringify({ schema: 1, scope: 'MAIN', status: 'OK', region: 'EU', ref: MAIN,
    repository, runId, runAttempt, sha, buildString, organization, project, gate, taskId, analysisId, conditions,
    startedAt, checkedAt: new Date(clock.wallNow()).toISOString() });
  if (receipt.includes(token)) block('unsafe_receipt');
  return receipt;
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) block('invalid_environment');
    const receipt = await verifyMain(process.env, readReport(), {
      http: fetch,
      clock: { now: () => performance.now(), wallNow: Date.now, sleep, timeout: ms => AbortSignal.timeout(ms) },
    });
    process.stdout.write(`${receipt}\n`);
  } catch (error) {
    const reason = error instanceof Blocked ? error.reason : 'verification_failed';
    const message = `main gate blocked: ${reason}`;
    const token = process.env.SONAR_TOKEN;
    if (!token || !message.includes(token)) process.stderr.write(`${message}\n`);
    else if (!'blocked'.includes(token)) process.stderr.write('blocked\n');
    process.exitCode = 1;
  }
}
