import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPrivateTemp, PrivateTempCleanupError, removePrivateTemp } from '../src/repair/private-temp.ts';

const skip = process.getuid === undefined;

async function fixtureHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'nightops-private-temp-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await chmod(home, 0o700);
  return home;
}

test('creates distinct, owned 0700 directories directly under the fixture home and removes their contents', { skip }, async t => {
  const home = await fixtureHome(t);
  const first = await createPrivateTemp(home);
  const second = await createPrivateTemp(home);
  assert.notEqual(first, second);
  for (const dir of [first, second]) {
    assert.equal(dirname(dir), home);
    const info = await lstat(dir);
    assert.ok(info.isDirectory());
    assert.equal(info.uid, process.getuid?.());
    assert.equal(info.mode & 0o777, 0o700);
  }
  await writeFile(join(first, 'fixture'), 'temporary');
  await removePrivateTemp(first);
  await removePrivateTemp(first);
  await assert.rejects(lstat(first), { code: 'ENOENT' });
  assert.deepEqual(await readdir(second), []);
});

test('rejects noncanonical, symlinked, and non-directory homes without creating a leaf', { skip }, async t => {
  const home = await fixtureHome(t);
  const real = join(home, 'real');
  const link = join(home, 'link');
  const file = join(home, 'file');
  await mkdir(join(real, 'nested'), { recursive: true, mode: 0o700 });
  await symlink(real, link, 'dir');
  await writeFile(file, 'not a directory');
  for (const unsafe of ['relative', '/', `${real}/../real`, `${real}/`, link, join(link, 'nested'), file]) {
    await assert.rejects(createPrivateTemp(unsafe), { message: 'unsafe_temp_home' });
  }
  assert.deepEqual(await readdir(real), ['nested']);
  assert.deepEqual(await readdir(join(real, 'nested')), []);
});

test('rejects writable homes and unsafe ancestors but permits a non-writable shared home', { skip }, async t => {
  const home = await fixtureHome(t);
  const candidate = join(home, 'candidate');
  await mkdir(candidate, { mode: 0o700 });
  for (const mode of [0o720, 0o702, 0o1777]) {
    await chmod(candidate, mode);
    await assert.rejects(createPrivateTemp(candidate), { message: 'unsafe_temp_home' });
  }
  await chmod(candidate, 0o755);
  await chmod(home, 0o772);
  await assert.rejects(createPrivateTemp(candidate), { message: 'unsafe_temp_home' });
  await chmod(home, 0o700);
  assert.deepEqual(await readdir(candidate), []);
  await removePrivateTemp(await createPrivateTemp(candidate));
});

test('refuses homes in a worktree and normalizes cleanup failures', { skip }, async t => {
  const tree = await fixtureHome(t);
  const home = join(tree, 'home');
  await mkdir(home, { mode: 0o700 });
  for (const candidate of [tree, home]) {
    await assert.rejects(createPrivateTemp(candidate, tree), { message: 'temp_home_in_worktree' });
  }
  await assert.rejects(removePrivateTemp(`${home}\0`), PrivateTempCleanupError);
  assert.deepEqual(await readdir(home), []);
});
