import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export class PrivateTempCleanupError extends Error {
  constructor() { super('private_temp_cleanup'); }
}

export async function removePrivateTemp(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    throw new PrivateTempCleanupError();
  }
}

export async function createPrivateTemp(home: string, ...worktrees: string[]): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(home) || resolve(home) !== home || home === sep) {
    throw new Error('unsafe_temp_home');
  }

  // Walk top-down so untrusted users cannot replace a validated path component.
  let path = sep;
  for (const part of home.slice(sep.length).split(sep)) {
    path = join(path, part);
    const info = await lstat(path);
    const owned = path === home ? info.uid === uid : info.uid === uid || info.uid === 0;
    const stickyAncestor = path !== home && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (!info.isDirectory() || !owned || ((info.mode & 0o022) !== 0 && !stickyAncestor)) {
      throw new Error('unsafe_temp_home');
    }
  }
  if (await realpath(home) !== home) throw new Error('unsafe_temp_home');

  const sourceTree = fileURLToPath(new URL('../../', import.meta.url));
  for (const tree of [sourceTree, ...worktrees]) {
    const rel = relative(await realpath(tree), home);
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      throw new Error('temp_home_in_worktree');
    }
  }

  const dir = await mkdtemp(join(home, '.nightops-'));
  try {
    // mkdtemp starts at 0700 or stricter; restore owner bits masked by umask.
    await chmod(dir, 0o700);
  } catch (error) {
    await removePrivateTemp(dir);
    throw error;
  }
  return dir;
}
