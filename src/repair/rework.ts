import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { EditorRework, EditorUsage, runEditor } from './editor.ts';
import { candidate, checkEdit, prepare } from './guard.ts';
import { verify } from './verify.ts';

const priorLoosePatch = '0e8b8a6fd19aca43b877b30413196e9a4cfe578fdc1260fc4dddb453d8a6428c';
const instructions = {
  new_maintainability_rating: 'b01_strict_cursor',
  new_security_rating: 'b01_strict_cursor',
  new_reliability_rating: 'b01_strict_cursor',
} as const satisfies Record<string, EditorRework>;
const regression = 'tests/regression/pagination.test.ts';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const usageKeys = ['inputTokens', 'outputTokens', 'estimatedUsdMicros', 'subscriptionCoveredUsdMicros'] as const;

type Result = { ok: boolean; error?: string; patchSha?: string; usage: EditorUsage | null };
type Dependencies = {
  prepare: typeof prepare;
  verify: typeof verify;
  runEditor: typeof runEditor;
  checkEdit: typeof checkEdit;
  candidate: typeof candidate;
};

function readUsage(value: unknown): EditorUsage | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== usageKeys.length || !usageKeys.every(key => Object.hasOwn(row, key))) return null;
  const { inputTokens, outputTokens, estimatedUsdMicros, subscriptionCoveredUsdMicros } = row;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!count(inputTokens) || !count(outputTokens) || !count(estimatedUsdMicros) || !count(subscriptionCoveredUsdMicros)) return null;
  return { inputTokens, outputTokens, estimatedUsdMicros, subscriptionCoveredUsdMicros };
}

function strictCursorPatch(patch: string): boolean {
  // candidate() has already pinned the location and every other source byte.
  const additions = patch.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++ '));
  if (additions.length !== 1) return false;
  const match = /^\+    if \(([^\r\n]*)\) \{$/.exec(additions[0]);
  if (!match) return false;
  const terms = match[1].replace(/[ \t]/g, '').split('||');
  return terms.length === 2 &&
    terms.some(term => term === 'page.nextCursor===null' || term === 'null===page.nextCursor') &&
    terms.some(term => term === 'page.nextCursor===undefined' || term === 'undefined===page.nextCursor');
}

function savePatch(dir: string, path: string, bytes: Buffer) {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_RDONLY, O_DIRECTORY } = constants;
  const fd = openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const parent = openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

/** Dependency seam for offline tests; the recovery entry point always uses the real services. */
export function createRework(deps: Dependencies) {
  return async (dir: string, priorPatchSha: string, metric: string): Promise<Result> => {
    let usage: EditorUsage | null = null;
    const fail = (error: string): Result => ({ ok: false, error, usage });
    if (priorPatchSha !== priorLoosePatch) return fail('rework_prior_refused');
    if (typeof metric !== 'string' || !Object.hasOwn(instructions, metric)) return fail('rework_metric_refused');
    const instruction = instructions[metric as keyof typeof instructions];

    let stage = 'rework_directory_refused';
    try {
      if (!isAbsolute(dir) || resolve(dir) !== dir || realpathSync(dir) !== dir) return fail(stage);
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return fail(stage);
      const path = join(dir, 'retry.patch');
      if (lstatSync(path, { throwIfNoEntry: false })) return fail(stage);
      const base = join(dir, `base-${randomUUID()}`);
      const edit = join(dir, `edit-${randomUUID()}`);
      const head = join(dir, `head-${randomUUID()}`);
      stage = 'rework_prepare_failed';
      const { sourceSha, oracleSha } = deps.prepare(base, edit);
      const oracleDigest = sha(`${regression}\0${oracleSha}\n`);
      stage = 'rework_red_failed';
      const red = deps.verify(base, 'red');
      if (red.stage !== 'red' || red.status !== 'expected-failure' || red.oracleDigest !== oracleDigest) return fail(stage);

      stage = 'rework_editor_failed';
      const receipt = await deps.runEditor(edit, 'build', instruction);
      usage = readUsage(receipt?.usage);
      if (receipt?.mode !== 'build' || receipt.patchCalls !== 1 || typeof receipt.sessionId !== 'string' ||
          !/^sess_[0-9a-fA-F]{1,128}(?![\s\S])/.test(receipt.sessionId) || !usage ||
          usage.estimatedUsdMicros !== usage.subscriptionCoveredUsdMicros) return fail(stage);

      stage = 'rework_edit_failed';
      const checked = deps.checkEdit(edit, 'build');
      if (checked.sourceSha === sourceSha) return fail(stage);
      stage = 'rework_candidate_failed';
      const next = deps.candidate(base, edit, head);
      const bytes = Buffer.from(next.patch);
      if (next.sourceSha !== checked.sourceSha || !bytes.length || bytes.length > 64 * 1024 ||
          next.patchSha !== sha(bytes) || next.patchSha === priorPatchSha || !strictCursorPatch(next.patch)) return fail(stage);

      stage = 'rework_green_failed';
      const green = deps.verify(head, 'green');
      if (green.stage !== 'green' || green.status !== 'passed' || green.oracleDigest !== oracleDigest) return fail(stage);
      stage = 'rework_suite_failed';
      const suite = deps.verify(head, 'suite');
      if (suite.stage !== 'suite' || suite.status !== 'passed') return fail(stage);
      stage = 'rework_patch_write_failed';
      savePatch(dir, path, bytes);
      return { ok: true, patchSha: next.patchSha, usage };
    } catch (error) {
      if (stage === 'rework_editor_failed' && error instanceof Error && error.name === 'EditorError' && 'usage' in error) {
        usage = readUsage(error.usage);
      }
      return fail(stage);
    }
  };
}

const runRework = createRework({
  prepare, verify, checkEdit, candidate,
  async runEditor(root, mode, instruction) {
    const editor = await import('./editor.ts');
    return editor.runEditor(root, mode, instruction);
  },
});

/** Called under the recovery lease after the durable, one-shot retry reservation. */
export async function rework(dir: string, priorPatchSha: string, metric: string): Promise<Result> {
  return runRework(dir, priorPatchSha, metric);
}
