import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export class RunError extends Error {}
export function requireRun(ok: unknown, message: string): asserts ok {
  if (!ok) throw new RunError(message);
}

const { O_RDONLY, O_WRONLY, O_NOFOLLOW, O_DIRECTORY, O_CREAT, O_EXCL, O_RDWR } = constants;
const uid = process.getuid?.();
const maxBytes = 4 * 1024 * 1024;
const repo = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function writeAll(fd: number, data: string | Buffer, position: number | null = null) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, position === null ? null : position + offset);
    requireRun(written > 0, 'Could not write run data');
    offset += written;
  }
}

function syncDir(path: string) {
  const fd = openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function privateDir(path: string) {
  const stat = lstatSync(path);
  requireRun(stat.isDirectory() && stat.uid === uid && !(stat.mode & 0o077), 'State directory must be private and not a symlink');
}

function stateRoot(create: boolean) {
  const input = process.env.NIGHTOPS_STATE_DIR ?? join(homedir(), '.local/state/nightops-ai');
  requireRun(uid !== undefined && isAbsolute(input) && !input.split(sep).includes('..'), 'Invalid state directory');
  const path = resolve(input);
  const rel = relative(repo, path);
  requireRun(rel === '..' || rel.startsWith(`..${sep}`), 'State directory must be outside the repository');
  requireRun(path !== sep, 'Invalid state directory');
  let current = sep;
  for (const part of path.split(sep).filter(Boolean)) {
    const parent = current;
    current = join(parent, part);
    if (create) {
      try { mkdirSync(current, 0o700); syncDir(parent); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(current);
    requireRun(stat.isDirectory() && (stat.uid === uid || stat.uid === 0) &&
      (!(stat.mode & 0o022) || (stat.uid === 0 && (stat.mode & 0o1000))), 'Unsafe state directory ancestor');
  }
  privateDir(path);
  return path;
}

function privateFile(path: string, flags: number) {
  // Refuse special files without blocking at open; the containing directory is private.
  if (!(flags & O_EXCL)) {
    try { verifyFile(lstatSync(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !(flags & O_CREAT)) throw error; }
  }
  const fd = openSync(path, flags | O_NOFOLLOW, 0o600);
  try { verifyFile(fstatSync(fd)); return fd; }
  catch (error) { closeSync(fd); throw error; }
}

function verifyFile(stat: Stats) {
  requireRun(stat.isFile() && stat.uid === uid && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= maxBytes,
    'Unsafe or oversized run file');
}

function atomicWrite(path: string, data: string) {
  requireRun(Buffer.byteLength(data) <= maxBytes, 'Run state is too large');
  const dir = dirname(path);
  const temp = join(dir, `.tmp-${randomUUID()}`);
  const fd = privateFile(temp, O_WRONLY | O_CREAT | O_EXCL);
  try {
    try { writeAll(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDir(dir);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* The rename may already have committed. */ }
    throw error;
  }
}

function saveState(dir: string, state: unknown) {
  const payload = JSON.stringify(state);
  atomicWrite(join(dir, 'state.json'), JSON.stringify({ checksum: sha256(payload), payload }));
}

export class RunStore {
  readonly dir: string;
  readonly lease?: DatabaseSync;

  constructor(runId: string, mode: 'start' | 'resume' | 'inspect', initial?: unknown) {
    requireRun(runId.length >= 1 && runId.length <= 64 && /^[a-zA-Z0-9]/.test(runId) &&
      !/[^a-zA-Z0-9_-]/.test(runId), 'Invalid run ID');
    const root = stateRoot(mode === 'start');
    this.dir = join(root, runId);
    requireRun(this.dir !== repo, 'Run directory must be outside the repository');
    if (mode !== 'start') privateDir(this.dir);
    if (mode === 'inspect') return;
    const lock = join(root, `.lease-${runId}.sqlite`);
    closeSync(privateFile(lock, O_RDWR | O_CREAT));
    this.lease = new DatabaseSync(lock);
    try {
      // A separate connection holds the OS-backed writer lock; it releases on death.
      this.lease.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
      if (mode === 'start') {
        try { lstatSync(this.dir); throw new RunError('Run ID already exists'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const staging = join(root, `.new-${randomUUID()}`);
        mkdirSync(staging, 0o700);
        saveState(staging, initial);
        renameSync(staging, this.dir);
        syncDir(root);
      }
    } catch (error) {
      this.lease.close();
      if ((error as { errcode?: number }).errcode === 5) throw new RunError('Run is busy');
      throw error;
    }
  }

  close() { this.lease?.close(); }

  read(): unknown {
    const fd = privateFile(join(this.dir, 'state.json'), O_RDONLY);
    try {
      const { checksum, payload } = JSON.parse(readFileSync(fd, 'utf8')) ?? {};
      requireRun(typeof payload === 'string' && checksum === sha256(payload), 'Corrupt run state checksum');
      return JSON.parse(payload);
    } finally { closeSync(fd); }
  }

  save(state: unknown) { saveState(this.dir, state); }

  // State is the durable outbox. Recover a missing or torn suffix without replaying whole lines.
  syncTimeline(lines: readonly string[]) {
    const wanted = Buffer.from(lines.map(line => `${line}\n`).join(''));
    requireRun(wanted.length <= maxBytes, 'Timeline is too large');
    const fd = privateFile(join(this.dir, 'timeline.jsonl'), O_RDWR | O_CREAT);
    try {
      const seen = readFileSync(fd);
      requireRun(wanted.subarray(0, seen.length).equals(seen), 'Corrupt or stale timeline');
      writeAll(fd, wanted.subarray(seen.length), seen.length);
      fsyncSync(fd);
      syncDir(this.dir);
    } finally { closeSync(fd); }
  }
}
