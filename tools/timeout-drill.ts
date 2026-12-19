// Standalone T06 drill: run with the trusted Node 24 install on Linux/WSL2, not via npm test.
import { CommandSubagentRunner, createShellSubagentProfile } from '@future-agi/omega-core/subagents';
import { LocalSandbox, type SandboxRunCommand } from '@future-agi/omega-core';
import { constants, rmSync } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPrivateTemp, PrivateTempCleanupError, removePrivateTemp } from '../src/repair/private-temp.ts';

const TIMEOUT_MS = 1500;
const CANCEL_LIMIT_MS = 3000;
const REAP_GRACE_MS = 750;
const NATURAL_MS = 6000;
const NODE = '/bin/node';
const ROLES = ['parent', 'child'] as const;
const LIB_DIR = '/lib/x86_64-linux-gnu';
const LOADER = 'ld-linux-x86-64.so.2';
const LIBS = [LOADER, 'libc.so.6', 'libm.so.6', 'libdl.so.2', 'libpthread.so.0', 'librt.so.1', 'libstdc++.so.6', 'libgcc_s.so.1'];

// No signal cooperation, IPC, user code, or shell. The markers are atomic and each
// describes the process that wrote it. Both processes also have independent exit timers.
function payload(role: (typeof ROLES)[number]): string {
  return `
    const fs = require('node:fs');
    setTimeout(() => process.exit(0), ${NATURAL_MS});
    process.on('SIGTERM', () => {});
    fs.writeFileSync('/proof/${role}.tmp', [process.pid,
      fs.readlinkSync('/proc/self/ns/pid'), fs.readlinkSync('/proc/self/ns/net')].join(' '), { flag: 'wx' });
    fs.renameSync('/proof/${role}.tmp', '/proof/${role}');
  `;
}
const PARENT = `${payload('parent')}
  require('node:child_process').spawn(${JSON.stringify(NODE)},
    ['-e', ${JSON.stringify(payload('child'))}], { env: {}, shell: false, stdio: 'inherit' });
`;

function requireProof(condition: unknown, code: string): asserts condition {
  if (!condition) throw new DrillFailure(code);
}
class DrillFailure extends Error {}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function trustedFile(path: string, owner: number, executable = false): Promise<string> {
  const canonical = await realpath(path);
  const info = await lstat(canonical);
  requireProof(info.isFile() && info.uid === owner && (info.mode & 0o6022) === 0 &&
    (!executable || (info.mode & 0o100) !== 0), 'untrusted_runtime_file');
  return canonical;
}

async function namespaceArgs(bwrap: string, home: string, uid: number): Promise<string[]> {
  const node = await trustedFile(join(home, '.local/opt/node-v24.24.0-linux-x64/bin/node'), uid, true);
  requireProof(bwrap.startsWith(`${home}/.local/`) && node.startsWith(`${home}/.local/opt/`), 'runtime_location');
  const mounts: string[] = [];
  for (const lib of LIBS) {
    const source = await trustedFile(`${LIB_DIR}/${lib}`, 0);
    requireProof(source.startsWith(`${LIB_DIR}/`) || source.startsWith(`/usr${LIB_DIR}/`), 'library_location');
    mounts.push('--ro-bind', source, `${LIB_DIR}/${lib}`);
    if (lib === LOADER) mounts.push('--ro-bind', source, `/lib64/${LOADER}`);
  }
  return [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
    '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL',
    '--proc', '/proc', '--ro-bind', node, NODE, ...mounts,
  ];
}

async function missingAsUndefined<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ESRCH') return undefined;
    throw error;
  }
}

function procPath(handle: FileHandle, name: string): string {
  return `/proc/self/fd/${handle.fd}/${name}`;
}

async function procState(handle: FileHandle): Promise<string | undefined> {
  const text = await missingAsUndefined(readFile(procPath(handle, 'stat'), 'utf8'));
  if (text === undefined) return undefined;
  const match = /^\) ([A-Za-z]) /.exec(text.slice(text.lastIndexOf(')')));
  requireProof(match, 'proc_stat');
  return match[1];
}

function innerPid(status: string, hostPid: string): string | undefined {
  for (const line of status.split('\n')) {
    if (!line.startsWith('NSpid:')) continue;
    const [label, ...pids] = line.split(/[\t ]+/);
    if (label !== 'NSpid:' || pids[0] !== hostPid) return undefined;
    if (pids.at(-1) === '') pids.pop();
    let inner: string | undefined;
    for (const pid of pids) {
      if (!/^[1-9][0-9]*$/.test(pid)) return undefined;
      inner = pid;
    }
    return inner;
  }
  return undefined;
}

async function findProcesses(root: string, deadline: number, pinned: FileHandle[], done: () => boolean): Promise<boolean> {
  while (!done() && performance.now() < deadline) {
    const markers = await Promise.all(ROLES.map((role) => missingAsUndefined(readFile(join(root, role), 'utf8'))));
    if (markers.every((marker) => marker !== undefined)) {
      const matches = markers.map((marker) => /^([1-9]\d*) (pid:\[\d+\]) (net:\[\d+\])$/.exec(marker!));
      const [parent, child] = matches;
      requireProof(parent && child && parent[1] !== child[1] && parent[2] === child[2] && parent[3] === child[3] &&
        parent[2] !== await readlink('/proc/self/ns/pid') && parent[3] !== await readlink('/proc/self/ns/net'), 'namespace_markers');
      const wanted = new Set([parent[1], child[1]]);
      // The marker PIDs are namespace-local. Translate by namespace identity and
      // NSpid, then hold proc directory FDs so PID reuse cannot confuse the reap check.
      for await (const entry of await opendir('/proc')) {
        if (done() || performance.now() >= deadline) break;
        if (!/^[1-9]\d*$/.test(entry.name)) continue;
        const path = `/proc/${entry.name}`;
        const ns = await missingAsUndefined(readlink(`${path}/ns/pid`).catch((error: unknown) => {
          if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') return undefined;
          throw error;
        }));
        if (ns !== parent[2]) continue;
        const handle = await missingAsUndefined(open(path, constants.O_RDONLY | constants.O_DIRECTORY));
        if (!handle) continue;
        let keep = false;
        try {
          if (await missingAsUndefined(readlink(procPath(handle, 'ns/pid'))) !== parent[2]) continue;
          const status = await missingAsUndefined(readFile(procPath(handle, 'status'), 'utf8'));
          const inner = status === undefined ? undefined : innerPid(status, entry.name);
          if (inner === undefined || !wanted.has(inner)) continue;
          const state = await procState(handle);
          if (state === undefined || /[ZXx]/.test(state)) continue;
          wanted.delete(inner);
          pinned.push(handle);
          keep = true;
          if (!wanted.size) {
            const states = await Promise.all(pinned.map(procState));
            return states.every((value) => value !== undefined && !/[ZXx]/.test(value)) &&
              !done() && performance.now() < deadline;
          }
        } finally {
          if (!keep) await handle.close();
        }
      }
      return false;
    }
    await sleep(10);
  }
  return false;
}

async function runCase(root: string, mode: 'timeout' | 'cancel' | 'missing', command: string, args: readonly string[]) {
  const timeoutMs = mode === 'cancel' ? CANCEL_LIMIT_MS : TIMEOUT_MS;
  const controller = new AbortController();
  const signal = mode === 'cancel' ? controller.signal : undefined;
  let truncated = false;
  const sandbox = new class extends LocalSandbox {
    override async run(request: SandboxRunCommand) {
      requireProof(request.command === command && request.cwd === '.' && request.timeoutMs === timeoutMs &&
        request.stdin === '' && request.signal === signal && request.args?.length === args.length &&
        args.every((arg, i) => arg === request.args?.[i]), 'launch_mismatch');
      const result = await super.run({ command, args: [...args], cwd: '.', stdin: '', timeoutMs, ...(signal ? { signal } : {}) });
      truncated = result.truncated === true;
      return result;
    }
  }({ mode: 'local', root, confineShell: 'off', inheritEnv: false, maxOutputBytes: 4096,
    timeoutMs, env: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root, TMP: root, TEMP: root } });
  const pinned: FileHandle[] = [];
  const started = performance.now();
  let finished = false;
  const running = new CommandSubagentRunner({ previewChars: 0 }).run({
    task: 'NightOps local T06 drill', sandbox, stdin: '', traceValueFree: true,
    profile: createShellSubagentProfile({ id: `t06-${mode}`, command, args, cwd: '.', timeoutMs }),
    ...(signal ? { signal } : {}),
  }).finally(() => { finished = true; });
  // Keep an early unexpected rejection handled while proc evidence is collected.
  void running.catch(() => undefined);
  try {
    const ready = mode !== 'missing' && await findProcesses(root, started + timeoutMs - 100, pinned, () => finished);
    let stopAt = started + timeoutMs;
    if (mode === 'cancel' && ready) {
      stopAt = performance.now();
      controller.abort();
    }
    const result = await running;
    const elapsedMs = Math.round(performance.now() - started);
    requireProof(!truncated && result.exitCode !== 0 && result.timeoutMs === timeoutMs, 'unexpected_result');
    if (mode === 'missing') {
      requireProof(result.status === 'failed' && !result.timedOut && !result.cancelled &&
        /\bENOENT\b/.test(result.stderr), 'missing_not_confirmed');
      return { mode, status: result.status };
    }
    requireProof(ready && pinned.length === 2, 'startup_unproven');
    requireProof(mode === 'timeout'
      ? result.status === 'timed_out' && result.timedOut && !result.cancelled && performance.now() >= stopAt - 25
      : result.status === 'cancelled' && result.cancelled && !result.timedOut, 'unexpected_flags');
    const reapBy = stopAt + REAP_GRACE_MS;
    while (performance.now() < reapBy) {
      const states = await Promise.all(pinned.map(procState));
      if (states.every((state) => state === undefined) && performance.now() <= reapBy) {
        return { mode, status: result.status, timedOut: result.timedOut, cancelled: result.cancelled,
          elapsedMs, parentReaped: true, childReaped: true };
      }
      await sleep(10);
    }
    throw new DrillFailure('reap_deadline');
  } finally {
    await running.catch(() => undefined);
    try {
      await Promise.all(pinned.map((handle) => handle.close()));
    } finally {
      await sandbox.dispose();
      requireProof(sandbox.describeTempDirectory().leftovers.length === 0, 'sandbox_cleanup');
    }
  }
}

let root: string | undefined;
let stage = 'prerequisites';
const results: Awaited<ReturnType<typeof runCase>>[] = [];
// Ultimate bound if a dependency never resolves. Exiting triggers bwrap's
// parent-death containment; this script never signals a PID from proc evidence.
const watchdog = setTimeout(() => {
  try {
    if (root) rmSync(root, { recursive: true, force: true });
  } finally {
    console.log(JSON.stringify({ ok: false, stage, error: 'watchdog', results }));
    process.exit(1);
  }
}, 15_000);
try {
  requireProof(process.platform === 'linux' && process.arch === 'x64' && process.versions.node.startsWith('24.') &&
    process.argv.length === 2, 'requires_linux_x64_node24_no_arguments');
  const uid = process.getuid?.();
  const home = userInfo().homedir;
  requireProof(uid !== undefined && uid !== 0 && home.startsWith('/') && await realpath(home) === home, 'requires_local_user');
  const bwrap = await trustedFile(join(home, '.local/bin/bwrap'), uid, true);
  const base = await namespaceArgs(bwrap, home, uid);
  root = await createPrivateTemp(home);
  try {
    for (const mode of ['missing', 'timeout', 'cancel'] as const) {
      stage = mode;
      const dir = join(root, mode);
      await mkdir(dir, { mode: 0o700 });
      if (mode === 'missing') {
        results.push(await runCase(dir, mode, join(dir, 'absent-executable'), []));
      } else {
        const args = Object.freeze([...base, '--bind', dir, '/proof', '--chdir', '/proof', '--', NODE, '-e', PARENT]);
        results.push(await runCase(dir, mode, bwrap, args));
      }
    }
  } finally {
    await removePrivateTemp(root);
    root = undefined;
  }
  console.log(JSON.stringify({ ok: true, results }));
} catch (error) {
  process.exitCode = 1;
  const code = error instanceof DrillFailure || error instanceof PrivateTempCleanupError ? error.message : 'local_io_or_runtime';
  console.log(JSON.stringify({ ok: false, stage, error: code, results }));
} finally {
  clearTimeout(watchdog);
}
