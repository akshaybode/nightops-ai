import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { candidate, checkEdit } from '../src/repair/guard.ts';

const sourcePath = 'sample/importer.ts';
const oraclePath = 'tests/regression/pagination.test.ts';
const originalSha = '84718349d6115a8afc249a5fc6d920e2b137cdd9bdc65d62b6a4ef16c290ee55';
const source = readFileSync(new URL(`../${sourcePath}`, import.meta.url), 'utf8');
const oracle = readFileSync(new URL(`../${oraclePath}`, import.meta.url));
const condition = /^    if \([^\n]*\bpage\.nextCursor\b[^\n]*\) \{$/m;
// Restore just the original predicate for negative tests, even in a repaired snapshot.
const original = source.replace(condition, '    if (page.nextCursor === null) {');
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function temporaryEdit(t: TestContext) {
  const root = mkdtempSync(join('/tmp', 'nightops-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const edit = join(root, 'edit');
  const file = join(edit, sourcePath);
  mkdirSync(join(edit, 'sample'), { recursive: true, mode: 0o700 });
  writeFileSync(file, original);
  return { root, edit, file };
}

function temporaryBase(root: string) {
  const base = join(root, 'base');
  for (const dir of ['sample', 'src', 'tests/regression']) {
    mkdirSync(join(base, dir), { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(base, sourcePath), original);
  writeFileSync(join(base, oraclePath), oracle);
  writeFileSync(join(base, 'src/fixture.ts'), 'export {};\n');
  writeFileSync(join(base, 'package.json'), '{"type":"module"}\n');
  return base;
}

test('ask accepts the pinned original and build rejects it', t => {
  const { edit } = temporaryEdit(t);
  assert.deepEqual(checkEdit(edit, 'ask'), { sourceSha: originalSha });
  assert.throws(() => checkEdit(edit, 'build'), /Build must change/);
});

test('ask rejects changed bytes and build rejects executable or overbroad conditions', t => {
  const { edit, file } = temporaryEdit(t);
  for (const expression of ['page.nextCursor === null || Boolean(page.rows)', '!page.nextCursor', 'true']) {
    writeFileSync(file, original.replace(condition, `    if (${expression}) {`));
    assert.throws(() => checkEdit(edit, 'ask'), /Ask changed/);
    assert.throws(() => checkEdit(edit, 'build'), /broaden/);
  }
  writeFileSync(file, `${original}\n`);
  assert.throws(() => checkEdit(edit, 'ask'), /Ask changed/);
});

test('rejects extra files, extra directories and oversized edits', t => {
  const { edit, file } = temporaryEdit(t);
  const extra = join(edit, 'sample', '.extra');
  writeFileSync(extra, 'extra');
  assert.throws(() => checkEdit(edit, 'ask'), /layout/);
  unlinkSync(extra);
  mkdirSync(join(edit, 'extra'));
  assert.throws(() => checkEdit(edit, 'build'), /layout/);
  rmSync(join(edit, 'extra'), { recursive: true });
  writeFileSync(file, Buffer.alloc(1024 * 1024));
  assert.throws(() => checkEdit(edit, 'build'), /size limit/);
});

test('rejects file symlinks, hard links, directory path escapes and non-files', t => {
  const { root, edit, file } = temporaryEdit(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const target = join(outside, 'importer.ts');
  writeFileSync(target, original);
  unlinkSync(file);
  symlinkSync(target, file);
  assert.throws(() => checkEdit(edit, 'ask'), /regular file/);
  unlinkSync(file);
  linkSync(target, file);
  assert.throws(() => checkEdit(edit, 'ask'), /hard links/);
  unlinkSync(file);
  mkdirSync(file);
  assert.throws(() => checkEdit(edit, 'ask'), /regular file/);
  rmSync(join(edit, 'sample'), { recursive: true });
  symlinkSync(outside, join(edit, 'sample'));
  assert.throws(() => checkEdit(edit, 'ask'), /real directory/);
  assert.equal(readFileSync(target, 'utf8'), original);
});

test('candidate refuses an overlapping output, an unchanged build and a tampered oracle', t => {
  const { root, edit } = temporaryEdit(t);
  const base = temporaryBase(root);
  const head = join(root, 'head');
  assert.throws(() => candidate(base, edit, join(base, 'sample', 'head')), /disjoint/);
  assert.throws(() => candidate(base, edit, head), /Build must change/);
  writeFileSync(join(base, oraclePath), 'tampered');
  assert.throws(() => candidate(base, edit, head), /oracle digest mismatch/);
  assert.equal(existsSync(head), false);
});

test('rejects the supplied unchanged importer or packages the repair without changing the frozen base', t => {
  const { root, edit, file } = temporaryEdit(t);
  const base = temporaryBase(root);
  const head = join(root, 'head');
  if (source === original) {
    writeFileSync(file, source);
    assert.throws(() => candidate(base, edit, head), /Build must change/);
    assert.equal(existsSync(head), false);
    return;
  }
  writeFileSync(file, `${source}\n`);
  assert.throws(() => checkEdit(edit, 'build'), /outside the B01 end condition/);
  writeFileSync(file, source);
  assert.deepEqual(checkEdit(edit, 'build'), { sourceSha: sha(source) });
  const result = candidate(base, edit, head);
  assert.equal(result.sourceSha, sha(source));
  assert.equal(result.patchSha, sha(result.patch));
  assert.match(result.patch, /^diff --git a\/sample\/importer\.ts b\/sample\/importer\.ts\n--- a\/sample\/importer\.ts\n\+\+\+ b\/sample\/importer\.ts\n@@ -\d+,7 \+\d+,7 @@\n/);
  assert.ok(result.patch.includes(`\n-${original.match(condition)?.[0]}\n+${source.match(condition)?.[0]}\n`));
  assert.deepEqual(readdirSync(head).sort(), ['package.json', 'sample', 'src', 'tests']);
  assert.equal(readFileSync(join(head, sourcePath), 'utf8'), source);
  assert.deepEqual(readFileSync(join(head, oraclePath)), oracle);
  assert.equal(readFileSync(join(head, 'src/fixture.ts'), 'utf8'), 'export {};\n');
  assert.equal(readFileSync(join(base, sourcePath), 'utf8'), original);
  assert.equal(statSync(head).mode & 0o777, 0o700);
  assert.throws(() => candidate(base, edit, head), { code: 'EEXIST' });
});
