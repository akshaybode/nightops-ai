import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type VerificationStage = 'red' | 'green' | 'suite';
export interface TestRun {
  file: string;
  status: number | null;
  signal: string | null;
  error?: unknown;
  stdout: string;
  stderr: string;
}

const regression = 'tests/regression/pagination.test.ts';
const controls = [
  'zero pages replace the prior batch with an empty batch',
  'one page with an explicit end publishes exactly its rows',
  'two pages with an explicit end publish every ID once in order',
  'two pages with an omitted final cursor publish every ID once in order',
];
const suiteFile = /^tests\/[\w.-]+\.test\.ts$/;
const outputLimit = 256 * 1024;
const minSuiteTests = 33;

function reject(reason: string): never {
  throw new Error(`Verification rejected: ${reason}`);
}

function checkStage(stage: VerificationStage) {
  if (stage !== 'red' && stage !== 'green' && stage !== 'suite') reject('unknown stage');
}

function parseTap(text: string, stage: VerificationStage, file: string) {
  const lines = text.split('\n');
  let next = 0;
  const counts = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const invalid = () => reject('unexpected Node TAP');
  if (lines[next++] !== 'TAP version 13') invalid();

  function group(depth: number): void {
    if (depth > 16) invalid();
    const pad = '    '.repeat(depth);
    let ordinal = 0;
    for (;;) {
      // Node renders child stdout/stderr as comments; don't count it as results.
      while (lines[next]?.startsWith(`${pad}# `) && !lines[next].startsWith(`${pad}# Subtest: `)) {
        if (/^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(lines[next].slice(pad.length))) invalid();
        next++;
      }
      if (!lines[next]?.startsWith(`${pad}# Subtest: `)) break;
      const name = lines[next++].slice(pad.length + '# Subtest: '.length);
      if (!name || / # (?:SKIP|TODO)(?: |$)/i.test(name)) invalid();
      // Node can report a file-level success when a file registers no tests.
      if ([file, `./${file}`, `/work/${file}`, `file:///work/${file}`, file.split('/').at(-1)].includes(name)) {
        reject('file reported instead of test case');
      }
      const nested = lines[next]?.startsWith(`${pad}    # Subtest: `);
      if (nested) group(depth + 1);
      ordinal++;
      const passed = lines[next] === `${pad}ok ${ordinal} - ${name}`;
      if (!passed && lines[next] !== `${pad}not ok ${ordinal} - ${name}`) invalid();
      next++;
      if (lines[next++] !== `${pad}  ---`) invalid();
      const fields = new Map<string, string>();
      let firstFrame: string | undefined;
      while (lines[next] !== `${pad}  ...`) {
        const line = lines[next++];
        const field = line?.startsWith(`${pad}  `) && /^([a-zA-Z_]+): (.+)$/.exec(line.slice(pad.length + 2));
        if (field && !fields.has(field[1])) {
          fields.set(field[1], field[2]);
          if (field[1] === 'stack' && /^\|-?$/.test(field[2])) firstFrame = lines[next]?.slice(pad.length);
        } else if (!line?.startsWith(`${pad}    `)) invalid();
      }
      next++;
      if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(fields.get('duration_ms') ?? '')) invalid();
      const type = fields.get('type');
      if (type === "'suite'") counts.suites++;
      else if (type === "'test'") {
        counts.tests++;
        if (passed) counts.pass++;
        else counts.fail++;
      } else invalid();

      if (stage !== 'suite') {
        const expectedFailure = stage === 'red' && ordinal === 4;
        if (depth || nested || type !== "'test'" || name !== controls[ordinal - 1] || passed === expectedFailure) {
          reject('regression case mismatch');
        }
        if (expectedFailure && (
          fields.get('failureType') !== "'testCodeFailure'" || fields.get('code') !== "'ERR_TEST_FAILURE'" ||
          fields.get('name') !== "'TypeError'" ||
          fields.get('error') !== `"Cannot read properties of undefined (reading 'length')"` ||
          !/^    (?:at )?importPages \((?:file:\/\/)?\/work\/sample\/importer\.ts:\d+:\d+\)$/.test(firstFrame ?? '')
        )) reject('wrong regression failure');
      } else if (!passed) reject('suite test failed');
    }
    if (ordinal === 0 || lines[next++] !== `${pad}1..${ordinal}`) invalid();
  }

  group(0);
  for (const [name, count] of Object.entries(counts)) {
    if (lines[next++] !== `# ${name} ${count}`) invalid();
  }
  if (!/^# duration_ms \d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(lines[next++] ?? '') ||
      next !== lines.length - 1 || lines[next] !== '') invalid();
  if (counts.tests === 0 || (stage !== 'suite' && counts.tests !== controls.length)) reject('wrong test count');
  return counts;
}

// Pure result gate; callers supply the ordered inventory, never infer it from TAP.
export function checkTestRuns(stage: VerificationStage, files: readonly string[], runs: Iterable<TestRun>) {
  checkStage(stage);
  if (files.length === 0 || (stage === 'suite'
    ? files.some((file, i) => !suiteFile.test(file) || (i > 0 && files[i - 1] >= file))
    : files.length !== 1 || files[0] !== regression)) reject('invalid test inventory');

  const totals = { files: 0, tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const run of runs) {
    if (totals.files >= files.length || run.file !== files[totals.files]) reject('wrong test file');
    if (run.error !== undefined || run.signal !== null) reject('test process interrupted or could not start');
    if (run.status !== (stage === 'red' ? 1 : 0)) reject('wrong exit status');
    if (typeof run.stdout !== 'string' || Buffer.byteLength(run.stdout) > outputLimit || run.stderr !== '') {
      reject('unexpected process output');
    }
    const counts = parseTap(run.stdout, stage, run.file);
    totals.files++;
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) totals[key] += counts[key];
  }
  if (totals.files !== files.length || (stage === 'suite' && totals.tests < minSuiteTests)) {
    reject('incomplete test run');
  }
  return totals;
}

const node = '/runtime/node';
// Use a trusted bootstrap so /tmp permissions don't depend on newer bwrap flags.
const bootstrap = `
  const fs = require('node:fs');
  const tmp = fs.statSync('/tmp');
  if (!(tmp.uid === 0 && (tmp.mode & 0o1000))) {
    if (tmp.uid !== process.getuid()) process.exit(2);
    fs.chmodSync('/tmp', 0o700);
  }
  fs.accessSync('/tmp', fs.constants.W_OK | fs.constants.X_OK);
  const result = require('node:child_process').spawnSync(process.execPath,
    ['--test', '--test-reporter=tap', process.argv[1]], { stdio: 'inherit' });
  process.exit(result.error || result.signal ? 2 : (result.status ?? 2));
`;

function prepare(root: string, stage: VerificationStage) {
  if (!isAbsolute(root)) reject('snapshot path must be absolute');
  try {
    const snapshot = realpathSync(root);
    for (const dir of ['tests', 'sample', 'src']) {
      if (!lstatSync(join(snapshot, dir)).isDirectory()) reject('invalid snapshot directory');
    }
    // Resolve dependencies at /node_modules, outside the snapshot bind. Never
    // allow snapshot-local dependencies to shadow the original installation.
    if (!lstatSync(join(snapshot, 'package.json')).isFile() ||
        lstatSync(join(snapshot, 'node_modules'), { throwIfNoEntry: false })) reject('invalid snapshot layout');
    const deps = realpathSync(fileURLToPath(new URL('../../node_modules/', import.meta.url)));
    if (!lstatSync(deps).isDirectory()) reject('invalid dependency directory');
    const files = stage === 'suite'
      ? readdirSync(join(snapshot, 'tests')).map(name => `tests/${name}`).filter(file => file.endsWith('.test.ts')).sort()
      : [regression];
    if (stage !== 'suite' && !lstatSync(join(snapshot, 'tests/regression')).isDirectory()) reject('invalid regression directory');
    const oracle = createHash('sha256');
    for (const file of files) {
      if ((stage === 'suite' && !suiteFile.test(file)) || !lstatSync(join(snapshot, file)).isFile()) {
        reject('invalid test entrypoint');
      }
      const digest = createHash('sha256').update(readFileSync(join(snapshot, file))).digest('hex');
      oracle.update(`${file}\0${digest}\n`);
    }
    return { snapshot, deps, files, oracleDigest: oracle.digest('hex') };
  } catch {
    reject('snapshot or trusted dependencies unavailable or invalid');
  }
}

export function verify(root: string, stage: VerificationStage) {
  checkStage(stage);
  if (process.platform !== 'linux' || !process.versions.node.startsWith('24.')) reject('Linux and Node 24 required');
  const start = performance.now();
  const deadline = start + (stage === 'suite' ? 120_000 : 20_000);
  const { snapshot, deps, files, oracleDigest } = prepare(root, stage);
  const bwrap = join(homedir(), '.local/bin/bwrap');
  const args = [
    '--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--clearenv', '--setenv', 'HOME', '/nonexistent', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'LANG', 'C', '--setenv', 'NODE_NO_WARNINGS', '1',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind-try', '/usr/lib64', '/usr/lib64',
    '--ro-bind', process.execPath, node, '--ro-bind', snapshot, '/work',
    '--ro-bind', deps, '/node_modules', '--remount-ro', '/', '--chdir', '/work',
    '--', node, '--no-warnings', '--input-type=commonjs', '--eval', bootstrap, '--',
  ];

  function* runFiles(): Generator<TestRun> {
    for (const file of files) {
      const timeout = Math.floor(deadline - performance.now());
      if (timeout <= 0) reject('deadline exceeded');
      const run = spawnSync(bwrap, [...args, `/work/${file}`], {
        cwd: '/', env: {}, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8', timeout, maxBuffer: outputLimit, killSignal: 'SIGKILL',
      });
      if (performance.now() >= deadline) reject('deadline exceeded');
      yield { file, ...run };
    }
  }

  const counts = checkTestRuns(stage, files, runFiles());
  if (performance.now() >= deadline) reject('deadline exceeded');
  return { stage, status: stage === 'red' ? 'expected-failure' : 'passed', ...counts,
    oracleDigest, durationMs: Math.ceil(performance.now() - start) };
}
