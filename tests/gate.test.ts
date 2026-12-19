import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyMain } from '../src/cloud/gate.ts';

// Offline fixtures only: no scanner, filesystem fixtures, Git, or real HTTP.
const token = 'synthetic-secret-canary_8454';
const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const env = {
  SONAR_TOKEN: token, SONAR_PROJECT_KEY: 'demo:project', SONAR_ORGANIZATION: 'demo-org',
  SONAR_GATE_NAME: 'Assigned gate', CHECKED_OUT_SHA: sha, GITHUB_SHA: sha, GITHUB_RUN_ID: '123',
  GITHUB_RUN_ATTEMPT: '2', GITHUB_REPOSITORY: 'owner/repo', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push',
};
const report = 'projectKey=demo:project\nserverUrl=https://sonarcloud.io\nceTaskId=task_1\nbranch=main\n' +
  'ceTaskUrl=https://invalid.example/never-follow\ndashboardUrl=https://invalid.example/never-follow\n';
const ce = { id: 'task_1', componentKey: 'demo:project', type: 'REPORT', status: 'SUCCESS', analysisId: 'analysis_1' };
const analysis = { key: 'analysis_1', revision: sha, buildString: 'nightops-123-2' };
const condition = { status: 'OK', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '90.5' };
const evidence = { status: 'OK', ignoredConditions: false, conditions: [condition] };
const head = { ref: 'refs/heads/main', object: { type: 'commit', sha } };
const at = Date.parse('2026-01-01T00:00:00Z');

const success = () => [Response.json({ task: ce }), Response.json({ analyses: [analysis] }),
  Response.json({ qualityGate: { name: 'Assigned gate' } }), Response.json({ projectStatus: evidence }), Response.json(head)];

function offline(replies: (Response | (() => Response))[] = []) {
  const calls: { url: string; method: string | undefined; authorization: string | null; redirect: string | undefined }[] = [];
  const delays: number[] = [];
  let elapsed = 0;
  const advance = (ms: number) => { elapsed += ms; };
  const clock = {
    now: () => elapsed, wallNow: () => at + elapsed,
    sleep: async (ms: number) => { delays.push(ms); advance(ms); },
    timeout: (_ms: number) => new AbortController().signal,
  };
  const http: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method, redirect: options?.redirect,
      authorization: new Headers(options?.headers).get('Authorization') });
    const next = replies[calls.length - 1];
    if (!next) throw new Error('unscripted offline request');
    return typeof next === 'function' ? next() : next;
  };
  const run = (overrides: NodeJS.ProcessEnv = {}, scannerReport = report) =>
    verifyMain({ ...env, ...overrides }, scannerReport, { http, clock });
  return { run, calls, delays, advance };
}

const blocked = (reason: string) => (error: unknown) =>
  error instanceof Error && error.message === reason && !String(error).includes(token);

test('offline MAIN gate: polls exact task, binds latest analysis and public main without forwarding the token', async () => {
  const pending = (status: string) => Response.json({ task: { ...ce, status, analysisId: undefined } });
  const replies = success();
  replies[0] = Response.json({ task: { ...ce, organization: 'demo-org' } });
  replies[3] = Response.json({ projectStatus: { ...evidence, conditions: [{ ...condition, extra: token }] } });
  const fake = offline([pending('PENDING'), pending('IN_PROGRESS'), ...replies]);
  const output = await fake.run({ CHECKED_OUT_SHA: sha.toUpperCase() });
  assert.ok(!output.includes(token));
  assert.deepEqual(JSON.parse(output), {
    schema: 1, scope: 'MAIN', status: 'OK', region: 'EU', ref: 'refs/heads/main', repository: 'owner/repo',
    runId: '123', runAttempt: '2', sha, buildString: 'nightops-123-2', organization: 'demo-org', project: 'demo:project',
    gate: 'Assigned gate', taskId: 'task_1', analysisId: 'analysis_1', conditions: [condition],
    startedAt: '2026-01-01T00:00:00.000Z', checkedAt: '2026-01-01T00:00:01.500Z',
  });
  const sonar = 'https://sonarcloud.io';
  assert.deepEqual(fake.calls.map(call => call.url), [
    ...Array(3).fill(`${sonar}/api/ce/task?id=task_1`),
    `${sonar}/api/project_analyses/search?project=demo%3Aproject&ps=1`,
    `${sonar}/api/qualitygates/get_by_project?organization=demo-org&project=demo%3Aproject`,
    `${sonar}/api/qualitygates/project_status?analysisId=analysis_1`,
    'https://api.github.com/repos/owner/repo/git/ref/heads/main',
  ]);
  assert.deepEqual(fake.calls.map(call => call.authorization), [...Array(6).fill(`Bearer ${token}`), null]);
  assert.ok(fake.calls.every(call => call.method === 'GET' && call.redirect === 'error'));
  assert.deepEqual(fake.delays, [500, 1_000]);
});

test('offline MAIN gate: bad project/host, task ID and branch stop before HTTP', async () => {
  for (const input of [report.replace('demo:project', 'other'), report.replace('sonarcloud.io', 'sonarcloud.io.invalid'),
    report.replace('https://sonarcloud.io', 'https://sonarqube.us'), report.replace('task_1', 'task/1'),
    report.replace('ceTaskId=task_1\n', ''), `${report}ceTaskId=task_1\n`, report.replace('branch=main', 'branch=topic'),
    `${report}pullRequest=42\n`, `${report}pad=${'a'.repeat(16_384)}`]) {
    const fake = offline();
    await assert.rejects(fake.run({}, input), blocked('invalid_report'));
    assert.equal(fake.calls.length, 0);
  }
});

test('offline MAIN gate: refuses wrong or missing SHA, PR event/ref, malformed run/repo and missing config', async () => {
  const invalid = [{ CHECKED_OUT_SHA: otherSha }, { CHECKED_OUT_SHA: undefined }, { GITHUB_SHA: 'a'.repeat(39) },
    { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/pull/1/merge' }, { GITHUB_REPOSITORY: 'owner/..' },
    { GITHUB_RUN_ID: '0' }, { GITHUB_RUN_ATTEMPT: '1\n2' }, { SONAR_GATE_NAME: undefined },
    { SONAR_ORGANIZATION: undefined }, { SONAR_TOKEN: undefined }];
  for (const override of invalid) {
    const fake = offline();
    await assert.rejects(fake.run(override), blocked('invalid_environment'));
    assert.equal(fake.calls.length, 0);
  }
});

test('offline MAIN gate: stale main or wrong GitHub ref cannot issue a receipt', async () => {
  for (const stale of [{ ...head, object: { ...head.object, sha: otherSha } }, { ...head, ref: 'refs/heads/topic' }]) {
    const fake = offline([...success().slice(0, 4), Response.json(stale)]);
    await assert.rejects(fake.run(), blocked('head_changed'));
    assert.equal(fake.calls.length, 5);
  }
});

test('offline MAIN gate: CE failure, identity mismatch and missing evidence block without checking the gate', async () => {
  for (const override of [{ status: 'FAILED' }, { status: 'CANCELED' }, { status: 'UNKNOWN' },
    { componentKey: 'other' }, { id: 'wrong_task' }, { type: 'OTHER' }, { analysisId: undefined },
    { analysisId: 'unsafe/id' }, { revision: otherSha }, { branch: 'topic' }, { pullRequest: '12' }]) {
    const fake = offline([Response.json({ task: { ...ce, ...override } })]);
    await assert.rejects(fake.run(), blocked('ce_rejected'));
    assert.equal(fake.calls.length, 1);
  }
  const waiting = offline(Array.from({ length: 30 }, () => Response.json({ task: { ...ce, status: 'PENDING' } })));
  await assert.rejects(waiting.run(), blocked('ce_poll_limit'));
  assert.equal(waiting.calls.length, 30);
});

test('offline MAIN gate: CE organization mismatch or malformed organization blocks when supplied', async () => {
  for (const organization of ['other-org', null, 123]) {
    const fake = offline([Response.json({ task: { ...ce, organization } })]);
    await assert.rejects(fake.run(), blocked('ce_rejected'));
    assert.equal(fake.calls.length, 1);
  }
});

test('offline MAIN gate: latest analysis must bind CE even without a CE revision, the checkout and this attempt', async () => {
  const cases = [
    ['stale SHA with the same task and analysis key', { revision: otherSha }],
    ['different latest analysis key', { key: 'analysis_2' }],
    ['wrong run', { buildString: 'nightops-124-2' }],
    ['wrong attempt', { buildString: 'nightops-123-1' }],
    ['missing build string', { buildString: undefined }],
    ['missing revision', { revision: undefined }],
    ['malformed revision', { revision: 'z'.repeat(40) }],
    ['malformed build string', { buildString: 123 }],
  ] as const;
  for (const [label, override] of cases) {
    const fake = offline([Response.json({ task: ce }), Response.json({ analyses: [{ ...analysis, ...override }] })]);
    await assert.rejects(fake.run(), blocked('analysis_rejected'), label);
    assert.equal(fake.calls.length, 2, label);
  }
});

test('offline MAIN gate: missing, empty, ambiguous or malformed latest-analysis results block', async () => {
  const cases = [
    ['missing list', undefined, 'analysis_rejected'],
    ['non-array list', {}, 'analysis_rejected'],
    ['empty list', [], 'analysis_rejected'],
    ['multiple analyses', [analysis, analysis], 'analysis_rejected'],
    ['malformed entry', [null], 'invalid_response'],
  ] as const;
  for (const [label, analyses, reason] of cases) {
    const fake = offline([Response.json({ task: ce }), Response.json({ analyses })]);
    await assert.rejects(fake.run(), blocked(reason), label);
    assert.equal(fake.calls.length, 2, label);
  }
});

test('offline MAIN gate: gate-name mismatch, WARN/ERROR/NONE and missing or ignored conditions block', async () => {
  const mismatch = offline([...success().slice(0, 2), Response.json({ qualityGate: { name: 'Another gate' } })]);
  await assert.rejects(mismatch.run(), blocked('gate_mismatch'));
  assert.equal(mismatch.calls.length, 3);
  for (const status of ['WARN', 'ERROR', 'NONE', undefined]) {
    const fake = offline([...success().slice(0, 3), Response.json({ projectStatus: { ...evidence, status } })]);
    await assert.rejects(fake.run(), blocked('gate_rejected'));
    assert.equal(fake.calls.length, 4);
  }
  for (const override of [{ ignoredConditions: true }, { ignoredConditions: undefined }, { conditions: undefined },
    { conditions: [] }, { conditions: [{ ...condition, ignored: true }] }, { conditions: [{ ...condition, status: 'ERROR' }] },
    { conditions: [{ ...condition, actualValue: '79' }] }, { conditions: [{ ...condition, errorThreshold: undefined }] },
    { conditions: [condition, condition] }]) {
    const fake = offline([...success().slice(0, 3), Response.json({ projectStatus: { ...evidence, ...override } })]);
    await assert.rejects(fake.run(), blocked('gate_rejected'));
    assert.equal(fake.calls.length, 4);
  }
});

test('offline MAIN gate: 401/403, redirects, invalid JSON and oversized bodies block without exposing raw data', async () => {
  for (const status of [401, 403, 302, 404]) {
    const fake = offline([new Response(token, { status, headers: { Location: 'https://invalid.example' } })]);
    await assert.rejects(fake.run(), blocked(status === 401 || status === 403 ? 'auth_failed' : 'http_rejected'));
    assert.equal(fake.calls.length, 1);
  }
  for (const body of [`invalid JSON ${token}`, 'a'.repeat(65_537)]) {
    const fake = offline([new Response(body)]);
    await assert.rejects(fake.run(), blocked('invalid_response'));
  }
  const transport = offline([() => { throw new Error(token); }]);
  await assert.rejects(transport.run(), blocked('request_failed'));
  const echoedId = offline([Response.json({ task: { ...ce, analysisId: token } }),
    Response.json({ analyses: [{ ...analysis, key: token }] }), success()[2]]);
  await assert.rejects(echoedId.run(), blocked('unsafe_evidence'));
  assert.equal(echoedId.calls.length, 3);
  const reflected = offline(success());
  await assert.rejects(reflected.run({ GITHUB_REPOSITORY: `owner/${token}` }), blocked('unsafe_evidence'));
  assert.equal(reflected.calls.length, 4);
  const replies = success();
  replies[3] = Response.json({ projectStatus: { ...evidence, conditions: [{ ...condition, metricKey: token }] } });
  await assert.rejects(offline(replies).run(), blocked('unsafe_receipt'));
});

test('offline MAIN gate: honors numeric and date Retry-After, bounds retries and refuses excessive or absent delays', async () => {
  const limited = (header?: string) => new Response(null, {
    status: 429, headers: header === undefined ? {} : { 'Retry-After': header },
  });
  const retry = offline([limited('2'), limited(new Date(at + 5_000).toUTCString()), ...success()]);
  await retry.run();
  assert.deepEqual(retry.delays, [2_000, 3_000]);
  const exhausted = offline(Array.from({ length: 4 }, () => new Response(null, { status: 503 })));
  await assert.rejects(exhausted.run(), blocked('retry_blocked'));
  assert.deepEqual(exhausted.delays, [500, 1_000, 2_000]);
  for (const header of [undefined, 'garbage', '121']) {
    const fake = offline([limited(header)]);
    await assert.rejects(fake.run(), blocked(header === '121' ? 'deadline' : 'retry_blocked'));
    assert.deepEqual(fake.delays, []);
    assert.equal(fake.calls.length, 1);
  }
});

test('offline MAIN gate: header, body and overall timeouts prevent a receipt', async () => {
  const replies: (() => Response)[] = [];
  const fake = offline(replies);
  replies.push(() => new Response(new ReadableStream({
    pull(controller) {
      fake.advance(8_001);
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ task: ce })));
      controller.close();
    },
  }, { highWaterMark: 0 })));
  await assert.rejects(fake.run(), blocked('request_timeout'));
  assert.equal(fake.calls.length, 1);
  for (const time of [8_001, 120_001]) {
    const late: (() => Response)[] = [];
    const headers = offline(late);
    late.push(() => { headers.advance(time); return Response.json({ task: ce }); });
    await assert.rejects(headers.run(), blocked(time === 8_001 ? 'request_timeout' : 'deadline'));
    assert.equal(headers.calls.length, 1);
  }
});
