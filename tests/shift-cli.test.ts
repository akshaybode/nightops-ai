import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Briefing } from '../src/shift/report.ts';
import { runShift } from '../src/shift/runner.ts';
import { temporaryState } from './fixtures.ts';
import { mockShiftServices } from './shift-fixture.ts';

const cwd = join(import.meta.dirname, '..');
const id = 'synthetic-cli';
const runId = `shift-${id}`;
const canary = 'synthetic-private-review-token';
const text = (path: string) => readFileSync(path, 'utf8');

function cli(root: string, status: number, ...args: string[]) {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/shift.ts', ...args], {
    cwd, env: { NIGHTOPS_STATE_DIR: root }, shell: false, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, status, `${args.join(' ')}: ${child.stderr}`);
  return child;
}

function refused(root: string, args: string[], diagnostic: RegExp) {
  const { stdout, stderr } = cli(root, 1, ...args);
  assert.equal(stdout, '');
  const { ok, error } = JSON.parse(stderr);
  assert.equal(ok, false);
  assert.match(error, diagnostic);
  return stderr;
}

test('CLI rejects unknown options, invalid IDs and misplaced profiles before opening state', t => {
  const root = temporaryState(t);
  // Even if argument validation regresses, a regular file cannot be a state directory.
  const blocked = join(root, 'not-a-directory');
  writeFileSync(blocked, 'guard', { mode: 0o600 });
  for (const args of [
    ['start', id, 'rehearsal', '--unknown'], ['start', id, 'overnight', '--review', '--review'],
    ['start', 'rehearsal', id], ['start', id, '--review', 'overnight'],
    ['start', '../outside', 'rehearsal'], ['start', join(root, id), 'overnight'],
    ['start', 'x'.repeat(59), 'rehearsal'], ['inspect', 'nested/run'], ['resume', 'run\n'],
    ['export', id, '--review'], ['inspect', id, 'rehearsal'], ['resume', id, 'overnight'],
  ]) refused(blocked, args, /^Usage:/);
  assert.deepEqual(readdirSync(root), [basename(blocked)]);
  assert.equal(text(blocked), 'guard');
});

test('CLI inspects and resumes a completed shift without replay, then exports private reports', async t => {
  const root = temporaryState(t);
  const dir = join(root, runId);
  const { services, calls } = mockShiftServices();
  const { ok, state } = await runShift({ command: 'start', id, profile: 'rehearsal', review: true }, {
    ...services, async review() { calls.review++; throw new Error(canary); },
  });
  assert.equal(ok, true);
  assert.equal(calls.review, 1);
  const files = ['state.json', 'timeline.jsonl'].map(name => join(dir, name));
  const before = files.map(text);
  const entries = [readdirSync(root).sort(), readdirSync(dir).sort()];
  const inspect = cli(root, 0, 'inspect', id);
  assert.equal(inspect.stderr, '');
  assert.deepEqual(JSON.parse(inspect.stdout), { ok: true, state });
  assert.equal(state.status, 'completed');
  assert.equal(state.budget.actual.executions, 42);
  assert.deepEqual(state.review.evidence, { status: 'unavailable' });
  for (let i = 0; i < 2; i++) {
    const { stdout, stderr } = cli(root, 0, 'resume', id);
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), { event: 'shift_status', id, ok: true, status: 'completed',
      failure: null, start: state.start, end: state.end });
  }
  assert.deepEqual([readdirSync(root).sort(), readdirSync(dir).sort()], entries);
  const exported = cli(root, 0, 'export', id);
  assert.equal(exported.stderr, '');
  const path = exported.stdout.trim();
  const report = dirname(path);
  assert.equal(dirname(report), dir);
  assert.equal(basename(path), 'morning.html');
  const names = ['morning.html', 'morning.json', 'morning.md'];
  assert.deepEqual(readdirSync(report).sort(), names);
  const brief: Briefing = JSON.parse(text(join(report, 'morning.json')));
  assert.equal(brief.status, 'completed');
  assert.equal(brief.totals.executions, 42);
  assert.equal(brief.priorReview, null);
  assert.deepEqual(files.map(text), before);
  assert.ok(![inspect.stdout, ...before, ...names.map(name => text(join(report, name)))].join('\n').includes(canary));
});

test('CLI fails safely on corrupt private state without exporting or leaking it', t => {
  const root = temporaryState(t);
  const dir = join(root, runId);
  const file = join(dir, 'state.json');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(file, canary, { mode: 0o600 });
  for (const command of ['inspect', 'resume', 'export']) {
    assert.ok(!refused(root, [command, id], /private state/i).includes(canary));
  }
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(text(file), canary);
});

test('optional prior review without local evidence fails closed before fetching', async t => {
  const root = temporaryState(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected remote request'); });
  const { readPriorReview } = await import('../src/shift/review.ts');
  assert.deepEqual(await readPriorReview(), { status: 'unavailable' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(readdirSync(root), []);
});
