import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTestRuns, type TestRun } from '../src/repair/verify.ts';

// Labeled synthetic Node TAP fixtures. Never launch Node or bwrap from these tests.
const regression = 'tests/regression/pagination.test.ts';
const names = [
  'zero pages replace the prior batch with an empty batch',
  'one page with an explicit end publishes exactly its rows',
  'two pages with an explicit end publish every ID once in order',
  'two pages with an omitted final cursor publish every ID once in order',
];
const nativeFailure = `  location: '/work/tests/regression/pagination.test.ts:26:1'
  failureType: 'testCodeFailure'
  error: "Cannot read properties of undefined (reading 'length')"
  code: 'ERR_TEST_FAILURE'
  name: 'TypeError'
  stack: |-
    importPages (file:///work/sample/importer.ts:63:14)
    async importedIds (file:///work/tests/regression/pagination.test.ts:8:3)
`;

function result(name: string, ordinal: number, diagnostic = '', children = '') {
  return `# Subtest: ${name}\n${children}${diagnostic ? 'not ok' : 'ok'} ${ordinal} - ${name}\n` +
    `  ---\n  duration_ms: 0.1\n  type: 'test'\n${diagnostic}  ...\n`;
}

function transcript(body: string, top: number, tests: number, failed = 0) {
  return `TAP version 13\n${body}1..${top}\n# tests ${tests}\n# suites 0\n# pass ${tests - failed}\n` +
    `# fail ${failed}\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 10.1\n`;
}

function replay(file: string, stdout: string, status = 0): TestRun {
  return { file, stdout, stderr: '', status, signal: null };
}

const pagination = (failure = -1) => replay(regression, transcript(names.map((name, i) =>
  result(name, i + 1, i === failure ? nativeFailure : '')).join(''), 4, 4, Number(failure >= 0)), Number(failure >= 0));

function passingFile(file: string, count: number): TestRun {
  return replay(file, transcript(Array.from({ length: count }, (_, i) => result(`fixture ${i}`, i + 1)).join(''), count, count));
}

const refused = /^Error: Verification rejected: [a-zA-Z ]+$/;

test('labeled TAP: green and exact omitted-cursor red have the same four cases', () => {
  const red = checkTestRuns('red', [regression], [pagination(3)]);
  assert.deepEqual(red, { files: 1, tests: 4, suites: 0, pass: 3, fail: 1, cancelled: 0, skipped: 0, todo: 0 });
  assert.deepEqual(checkTestRuns('green', [regression], [pagination()]), { ...red, pass: 4, fail: 0 });
});

test('labeled TAP: reject wrong case, wrong error, wrong frame, or incomplete regression', () => {
  const red = pagination(3);
  for (const stdout of [
    red.stdout.replace("name: 'TypeError'", "name: 'Error'"),
    red.stdout.replace("reading 'length'", "reading 'size'"),
    red.stdout.replace('    importPages (', '    other (').replace('    async importedIds (', '    importPages ('),
    red.stdout.replace('/work/sample/importer.ts:', '/work/sample/other.ts:'),
    red.stdout.replace(names[0], 'renamed control'),
    red.stdout.replace(result(names[0], 1), ''),
    red.stdout.replace('# fail 1', '# fail 0'),
  ]) assert.throws(() => checkTestRuns('red', [regression], [{ ...red, stdout }]), refused);
  assert.throws(() => checkTestRuns('red', [regression], [pagination(0)]), refused);
  assert.throws(() => checkTestRuns('green', [regression], [red]), refused);
});

test('labeled TAP: require every suite file and count a nested test once', () => {
  const files = ['tests/a.test.ts', 'tests/b.test.ts'];
  const first = passingFile(files[0], 31);
  const child = result('nested', 1).replace(/^(.+)$/gm, '    $1') + '    1..1\n';
  const second = replay(files[1], transcript(result('parent', 1, '', child), 1, 2));
  assert.deepEqual(checkTestRuns('suite', files, [first, second]),
    { files: 2, tests: 33, suites: 0, pass: 33, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  for (const runs of [[first], [second, first], [first, first], [first, passingFile(files[1], 1)], [first, second, second]]) {
    assert.throws(() => checkTestRuns('suite', files, runs), refused);
  }
  const emptyFileWrapper = replay(files[1], transcript(result(files[1], 1), 1, 1));
  assert.throws(() => checkTestRuns('suite', files, [passingFile(files[0], 33), emptyFileWrapper]), refused);
  assert.throws(() => checkTestRuns('suite', [], []), refused);
});

test('labeled TAP: reject zero tests, forged summary, skips, todos, cancellation and extra output', () => {
  const file = 'tests/a.test.ts';
  const run = passingFile(file, 33);
  for (const stdout of [
    '', transcript('', 0, 0), transcript('', 33, 33),
    run.stdout.replace('ok 1 - fixture 0\n', 'ok 1 - fixture 0 # SKIP reason\n'),
    run.stdout.replace('ok 1 - fixture 0\n', 'not ok 1 - fixture 0 # TODO later\n'),
    run.stdout.replace('# cancelled 0', '# cancelled 1'),
    run.stdout.replace('# skipped 0', '# skipped 1'),
    run.stdout.replace('# todo 0', '# todo 1'),
    run.stdout.replace('ok 1 - fixture 0\n', 'not ok 1 - fixture 0\n'),
    run.stdout + 'CANARY_PRIVATE_OUTPUT\n',
    run.stdout.repeat(100),
  ]) assert.throws(() => checkTestRuns('suite', [file], [{ ...run, stdout }]), refused);
});

test('labeled process fixtures: reject timeout, overflow, spawn error, signal and wrong status', () => {
  const run = pagination();
  for (const change of [
    { error: { code: 'ETIMEDOUT', message: 'CANARY_PRIVATE_OUTPUT' } },
    { error: { code: 'ENOBUFS' } }, { error: { code: 'ENOENT' } },
    { signal: 'SIGKILL' }, { status: null }, { status: 1 }, { stderr: 'CANARY_PRIVATE_OUTPUT' },
  ]) assert.throws(() => checkTestRuns('green', [regression], [{ ...run, ...change }]), refused);
});
