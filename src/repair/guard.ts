import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = 'sample/importer.ts';
const ORACLE = 'tests/regression/pagination.test.ts';
const BASE_SOURCE_SHA = '84718349d6115a8afc249a5fc6d920e2b137cdd9bdc65d62b6a4ef16c290ee55';
const ORACLE_SHA = 'a6dca89778367b8946c6d7f3a902b94df27751205453a4a31327e5208d93f910';
const EDIT_LIMIT = 4096;
const FILE_LIMIT = 1024 * 1024;
const GIT_LIMIT = 16 * FILE_LIMIT;
const REPO = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const SCOPE = ['package.json', 'sample', 'src', 'tests'];
const ORIGINAL_LINE = '    if (page.nextCursor === null) {';

type Files = Map<string, Buffer>;

function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sha(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex');
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`));
}

function separate(a: string, b: string) {
  requireThat(!contains(a, b) && !contains(b, a), 'Guard roots must be disjoint');
}

function external(path: string) {
  const root = resolve(path);
  separate(REPO, root);
  requireThat(realpathSync(dirname(root)) === dirname(root), 'Non-canonical guard parent');
  return root;
}

function privateDir(path: string) {
  mkdirSync(path, { mode: 0o700 }); // No recursive creation or reuse.
  chmodSync(path, 0o700);
}

function directory(path: string) {
  requireThat(lstatSync(path).isDirectory(), 'Expected a real directory');
  return readdirSync(path);
}

function readRegular(path: string, limit: number) {
  requireThat(lstatSync(path).isFile(), 'Expected a regular file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1, 'Expected a regular file without hard links');
    requireThat(stat.size <= limit, 'Guard file exceeds size limit');
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    requireThat(count === stat.size, 'Guard file size changed while reading');
    return bytes.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

function snapshot(root: string, repository = false) {
  const files: Files = new Map();
  let bytes = 0;
  function visit(path: string, dir: boolean) {
    const absolute = join(root, path);
    if (!dir) {
      const data = readRegular(absolute, path === SOURCE ? EDIT_LIMIT : FILE_LIMIT);
      bytes += data.length;
      requireThat(bytes <= GIT_LIMIT && files.size < 4096, 'Snapshot exceeds size limit');
      files.set(path, data);
      return;
    }
    const entries = directory(absolute);
    requireThat(entries.length > 0, 'Unexpected empty snapshot directory');
    for (const name of entries) {
      requireThat(/^[a-z0-9_][a-z0-9_.-]*$/i.test(name) &&
        !/^(?:node_modules|secrets?|credentials?)(?:\.|$)|\.(?:pem|key|p12|pfx)$/i.test(name), 'Invalid snapshot path');
      const child = `${path}/${name}`;
      requireThat(path !== 'sample' || child === SOURCE, 'Unexpected sample entry');
      visit(child, child !== SOURCE && lstatSync(join(root, child)).isDirectory());
    }
  }
  const roots = repository ? SCOPE : directory(root);
  requireThat(roots.length === SCOPE.length && roots.every(path => SCOPE.includes(path)), 'Unexpected snapshot root layout');
  for (const path of roots) visit(path, path !== 'package.json');
  return files;
}

function pinned(files: Files) {
  const source = files.get(SOURCE);
  const oracle = files.get(ORACLE);
  requireThat(source && sha(source) === BASE_SOURCE_SHA, 'B01 base source digest mismatch');
  requireThat(oracle && sha(oracle) === ORACLE_SHA, 'B01 oracle digest mismatch');
  return source;
}

function writeSnapshot(root: string, files: Files) {
  privateDir(root);
  const dirs = new Set([root]);
  function ensureDir(path: string) {
    if (dirs.has(path)) return;
    ensureDir(dirname(path));
    privateDir(path);
    dirs.add(path);
  }
  for (const [name, data] of files) {
    const path = join(root, name);
    ensureDir(dirname(path));
    writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
  }
}

function git(...args: string[]) {
  const executable = join(homedir(), '.local/bin/git');
  requireThat(isAbsolute(executable), 'Expected an absolute Git executable path');
  return execFileSync(executable, [
    `--git-dir=${join(REPO, '.git')}`, `--work-tree=${REPO}`, '-c', 'core.fsmonitor=false', ...args,
  ], {
    cwd: REPO,
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: GIT_LIMIT, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function prepare(baseRoot: string, editRoot: string) {
  const base = external(baseRoot);
  const edit = external(editRoot);
  separate(base, edit);
  for (const root of [base, edit]) {
    requireThat(lstatSync(root, { throwIfNoEntry: false }) === undefined, 'Guard root already exists');
  }
  const baseSha = git('rev-parse', '--verify', 'HEAD^{commit}').toString('ascii').trim();
  requireThat(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha), 'Invalid HEAD commit ID');
  const files = snapshot(REPO, true);
  const source = pinned(files);
  const tracked: Files = new Map();
  const expectedIndex = new Set<string>();
  for (const entry of git('ls-tree', '-r', '-z', baseSha, '--', ...SCOPE).toString('utf8').split('\0').slice(0, -1)) {
    const match = /^(100(?:644|755)) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/.exec(entry);
    requireThat(match && match[2].length === baseSha.length, 'Expected a regular tracked blob');
    const [, mode, oid, name] = match;
    const working = files.get(name);
    requireThat(working && !tracked.has(name), 'Unexpected or missing scoped file');
    const blob = git('cat-file', 'blob', oid);
    const executable = Boolean(lstatSync(join(REPO, name)).mode & 0o100);
    requireThat(working.equals(blob) && executable === (mode === '100755'), 'Scoped tracked worktree is dirty');
    tracked.set(name, blob);
    expectedIndex.add(`${mode} ${oid} 0\t${name}`);
  }
  requireThat(tracked.size === files.size, 'Unexpected untracked scoped file');
  const index = git('ls-files', '--stage', '-z', '--', ...SCOPE).toString('utf8').split('\0').slice(0, -1);
  requireThat(index.every(entry => expectedIndex.delete(entry)) && expectedIndex.size === 0, 'Scoped index is dirty');
  writeSnapshot(base, tracked);
  writeSnapshot(edit, new Map([[SOURCE, source]]));
  return { baseSha, sourceSha: BASE_SOURCE_SHA, oracleSha: ORACLE_SHA };
}

const CURSOR = String.raw`page\.nextCursor`;
const SP = '[ \\t]*';
const TYPEOF_CURSOR = `typeof[ \\t]+${CURSOR}`;
const TYPE_UNDEFINED = `(?:'undefined'|"undefined")`;

function comparison(left: string, op: string, right: string) {
  return new RegExp(`^${SP}(?:${left}${SP}${op}${SP}${right}|${right}${SP}${op}${SP}${left})${SP}$`);
}

const looseNull = comparison(CURSOR, '==', 'null');
const strictNull = comparison(CURSOR, '===', 'null');
const missing = [comparison(CURSOR, '===', 'undefined'), comparison(TYPEOF_CURSOR, '===', TYPE_UNDEFINED)];

function safeCondition(condition: string) {
  if (looseNull.test(condition)) return true;
  const terms = condition.split('||');
  if (terms.length !== 2) return false;
  const [a, b] = terms;
  return (strictNull.test(a) && missing.some(pattern => pattern.test(b))) ||
    (strictNull.test(b) && missing.some(pattern => pattern.test(a)));
}

function inspect(root: string, phase: 'ask' | 'build') {
  const top = directory(root);
  requireThat(top.length === 1 && top[0] === 'sample', 'Unexpected edit root layout');
  const sample = directory(join(root, 'sample'));
  requireThat(sample.length === 1 && sample[0] === 'importer.ts', 'Unexpected edit sample layout');
  const data = readRegular(join(root, SOURCE), EDIT_LIMIT);
  const sourceSha = sha(data);
  if (phase === 'ask') {
    requireThat(sourceSha === BASE_SOURCE_SHA, 'Ask changed the B01 source');
    return { data, sourceSha };
  }
  requireThat(phase === 'build' && sourceSha !== BASE_SOURCE_SHA, 'Build must change the B01 source');
  const text = data.toString('utf8');
  requireThat(Buffer.from(text).equals(data), 'Edit is not valid UTF-8');
  const lines = text.split('\n');
  // The pinned digest anchors both the position and every other byte, including the final LF.
  const line = lines.indexOf('    const next = page.nextCursor!;') - 4;
  const editedLine = lines[line];
  const match = /^    if \(([^\r\n]*)\) \{$/.exec(editedLine ?? '');
  requireThat(match && safeCondition(match[1]), 'Edit must only broaden the B01 end condition');
  lines[line] = ORIGINAL_LINE;
  requireThat(sha(lines.join('\n')) === BASE_SOURCE_SHA, 'Edit changed bytes outside the B01 end condition');
  return { data, sourceSha, lines, line, editedLine };
}

export function checkEdit(editRoot: string, phase: 'ask' | 'build') {
  const { sourceSha } = inspect(external(editRoot), phase);
  return { sourceSha };
}

export function candidate(baseRoot: string, editRoot: string, headRoot: string) {
  const base = external(baseRoot);
  const edit = external(editRoot);
  const head = external(headRoot);
  separate(base, edit);
  separate(head, base);
  separate(head, edit);
  const files = snapshot(base);
  pinned(files);
  const { data, sourceSha, lines, line, editedLine } = inspect(edit, 'build');
  requireThat(lines && line !== undefined && editedLine !== undefined, 'Missing guarded build edit');
  const start = line - 3;
  const patch = [
    `diff --git a/${SOURCE} b/${SOURCE}`, `--- a/${SOURCE}`, `+++ b/${SOURCE}`,
    `@@ -${start + 1},7 +${start + 1},7 @@`,
    ...lines.slice(start, line).map(text => ` ${text}`),
    `-${lines[line]}`, `+${editedLine}`,
    ...lines.slice(line + 1, line + 4).map(text => ` ${text}`),
    '',
  ].join('\n');
  files.set(SOURCE, data);
  writeSnapshot(head, files);
  return { sourceSha, patchSha: sha(patch), patch };
}
