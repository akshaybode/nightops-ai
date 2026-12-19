import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  LocalSandbox,
  type SandboxRunCommand,
  type SubagentRunResult,
} from '@future-agi/omega-core';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { EditorMode, EditorUsage } from './editor.ts';
import { createPrivateTemp, PrivateTempCleanupError, removePrivateTemp } from './private-temp.ts';

export const MAX_OUTPUT_BYTES = 256 * 1024;
const TIMEOUT_MS = 210_000;
const TIRION = '/opt/bin/tirion';
const WORKSPACE_KEY = /^nightops-ai-[0-9a-fA-F]{32}(?![\s\S])/;

export class EditorError extends Error {
  readonly code: string;
  readonly usage: EditorUsage | null;
  constructor(code: string, usage: EditorUsage | null = null) {
    super(code);
    this.name = 'EditorError';
    this.code = code;
    this.usage = usage;
  }
}

function settings(mode: EditorMode): string {
  return `schema_version = 1

[permissions]
access = "workspace"
${mode === 'build' ? 'allow = ["Edit(sample/importer.ts)"]\n' : ''}
[permissions.shell_sandbox]
mode = "required"
network_isolation_policy = "deny_by_default"
hide_credentials_from_commands = true

[redaction]
enabled = true
mask_own_credentials = true

[provider_profiles.openai_codex]
authentication = { primary = { source = "oauth", scope = "local", id = "nightops_chatgpt" } }

[model_profiles.nightops]
provider_profile = "openai_codex"
base_model = "gpt-6.2-sol"
reasoning_effort = "medium"

[roles]
build = "nightops"
plan = "nightops"
ask = "nightops"
`;
}

function namespaceArgs(paths: {
  bwrap: string; tirion: string; git: string; profile: string; auth: string;
  key: string; root: string; checkout: string;
}, mode: EditorMode): string[] {
  const { bwrap, tirion, git, profile, auth, key, root, checkout } = paths;
  const systemPaths = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl/certs', '/etc/passwd', '/etc/group'];
  return [
    '--unshare-all', '--share-net', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dev', '/dev', '--proc', '/proc',
    // The nested doctor requires /tmp to be a real mount point.
    '--perms', '0700', '--tmpfs', '/tmp',
    '--perms', '0700', '--tmpfs', '/run/nightops',
    '--perms', '0700', '--dir', '/run/nightops/home', '--perms', '0700', '--dir', '/run/nightops/tmp',
    ...systemPaths.flatMap((path) => ['--ro-bind', path, path]),
    '--ro-bind', git, git,
    '--ro-bind', bwrap, '/opt/bin/bwrap', '--ro-bind', tirion, TIRION,
    '--bind', profile, '/tirion',
    '--bind', auth, `/tirion/workspaces/${key}/auth`,
    mode === 'ask' ? '--ro-bind' : '--bind', root, checkout,
    '--chdir', checkout,
    '--setenv', 'HOME', '/run/nightops/home', '--setenv', 'TMPDIR', '/run/nightops/tmp',
    '--setenv', 'TIRION_HOME', '/tirion',
    '--setenv', 'PATH', `${git}/bin:/opt/bin:/usr/bin:/bin`, '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'GIT_EXEC_PATH', `${git}/lib/git-core`,
    '--setenv', 'GIT_TEMPLATE_DIR', `${git}/share/git-core/templates`,
    '--', TIRION,
  ];
}

function checkDoctor(bwrap: string, args: readonly string[], root: string): void {
  const doctor = spawnSync(bwrap, [...args, 'doctor'], {
    cwd: root, env: {}, shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES,
  });
  if (doctor.error || doctor.signal || doctor.status !== 0) throw new EditorError('editor_doctor');
  const lines = `${doctor.stdout}\n${doctor.stderr}`.split(/\r?\n/);
  if (!lines.some((line) => /^\s*\+\s+ok\s+sandbox[\s·:]+backend[\s·:=—-]+linux-bwrap(?=[:\s]|$)/.test(line)) ||
      !lines.some((line) => /^\s*\+\s+ok\s+sandbox\s*·\s*start\s+a\s+sandboxed\s+process[\s·:=—-]+started(?:\s|$)/.test(line))) {
    throw new EditorError('editor_doctor');
  }
}

export async function runIsolated(root: string, mode: EditorMode, task: string, stdin: string): Promise<SubagentRunResult> {
  let profileDir: string | undefined;
  let outcome: { result: SubagentRunResult } | { error: EditorError };
  let sandboxCleanupFailed = false;
  try {
    const home = homedir();
    const checkout = join(home, 'nightops-ai');
    if (process.platform !== 'linux' || !isAbsolute(home) || resolve(home) !== home || home === '/' ||
        root === checkout || root.startsWith(`${checkout}/`) || checkout.startsWith(`${root}/`)) {
      throw new EditorError('editor_platform');
    }
    const workspaces = join(home, '.tirion', 'workspaces');
    const matches = (await readdir(workspaces, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && WORKSPACE_KEY.test(entry.name));
    if (matches.length !== 1) throw new EditorError('editor_workspace_key');
    const key = matches[0].name;
    const auth = join(workspaces, key, 'auth');
    // Only inspect directory metadata. The provider handles OAuth inside the namespace.
    if (await realpath(auth) !== auth || !(await lstat(auth)).isDirectory()) {
      throw new EditorError('editor_workspace_auth');
    }
    const [bwrap, tirion] = await Promise.all(['bwrap', 'tirion'].map((name) => realpath(join(home, '.local/bin', name))));
    const git = join(home, '.local/opt/git-2.56.1/usr');
    profileDir = await createPrivateTemp(userInfo().homedir, root);
    const workspaceDir = join(profileDir, 'workspaces', key);
    const config = join(workspaceDir, 'config');
    await mkdir(config, { recursive: true, mode: 0o700 });
    await mkdir(join(workspaceDir, 'auth'), { mode: 0o700 });
    await writeFile(join(config, 'local-settings.toml'), settings(mode), { mode: 0o600, flag: 'wx' });

    const namespace = namespaceArgs({ bwrap, tirion, git, profile: profileDir, auth, key, root, checkout }, mode);
    checkDoctor(bwrap, namespace, root);
    const args = Object.freeze([
      ...namespace, '--mode', mode, '--access', 'workspace', '--shell-sandbox', 'required',
      '--prompt-permission-mode', 'fail-on-ask', '--max-model-requests', '6', '--no-subagents',
      '--no-memory-auto-save', '--timeout', '180', '--format', 'result-json',
      ...(mode === 'ask' ? ['--deny-tool', '*'] : ['--allow-tool', 'apply_patch']), '--prompt', '-',
    ]);
    let outputTruncated = false;
    // Use the native argv spawn and bounded capture. Only the fixed bwrap request
    // may reach it; the namespace above, not LocalSandbox's root, is the OS boundary.
    const sandbox = new class extends LocalSandbox {
      override async run(command: SandboxRunCommand) {
        if (command.command !== bwrap || command.cwd !== '.' || command.timeoutMs !== TIMEOUT_MS ||
            command.stdin !== stdin || command.args?.length !== args.length ||
            !args.every((arg, index) => arg === command.args?.[index])) {
          throw new EditorError('editor_launch');
        }
        const result = await super.run({
          command: bwrap, args: [...args], cwd: '.', stdin, timeoutMs: TIMEOUT_MS,
          ...(command.signal === undefined ? {} : { signal: command.signal }),
        });
        outputTruncated = result.truncated === true;
        return result;
      }
    }({ mode: 'local', root, confineShell: 'off', inheritEnv: false, maxOutputBytes: MAX_OUTPUT_BYTES, timeoutMs: TIMEOUT_MS });
    try {
      const profile = createShellSubagentProfile({ id: 'nightops-editor', command: bwrap, args, cwd: '.', timeoutMs: TIMEOUT_MS });
      const result = await new CommandSubagentRunner({ previewChars: 0 }).run({
        task, profile, sandbox, stdin, cwd: '.', timeoutMs: TIMEOUT_MS, traceValueFree: true,
      });
      if (outputTruncated) throw new EditorError('editor_output_cap');
      outcome = { result };
    } finally {
      try {
        await sandbox.dispose();
      } catch {
        sandboxCleanupFailed = true;
      }
    }
  } catch (error) {
    outcome = { error: error instanceof EditorError ? error : new EditorError(
      error instanceof PrivateTempCleanupError ? 'editor_profile_cleanup' : 'editor_launch',
    ) };
  }
  if (profileDir !== undefined) {
    try {
      await removePrivateTemp(profileDir);
    } catch {
      throw new EditorError('editor_profile_cleanup');
    }
  }
  if (sandboxCleanupFailed) throw new EditorError('editor_sandbox_cleanup');
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}
