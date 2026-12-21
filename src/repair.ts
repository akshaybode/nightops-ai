import { runRepair, RepairError } from './repair/pipeline.ts';
import { writeAll } from './store.ts';

const emit = (value: unknown) => writeAll(1, `${JSON.stringify(value)}\n`);
const [command, batchId, incidentId, ...flags] = process.argv.slice(2);
try {
  const result = await (async () => {
    if (command === 'recover') {
      const [headSha, hold] = flags;
      if (!batchId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/.test(batchId) || incidentId !== 'B01' ||
          !/^[a-f0-9]{40}(?![\s\S])/.test(headSha) || !(flags.length === 1 ||
          (flags.length === 2 && hold === '--hold-after-draft'))) throw new RepairError('input', 'invalid_usage');
      const { recoverPublic } = await import('./repair/recovery.ts');
      return recoverPublic(batchId, headSha, { holdAfterDraft: flags.length === 2, emit });
    }
    if (command === 'gate') {
      const [prText, headSha] = flags;
      const pr = Number(prText);
      if (!batchId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/.test(batchId) || incidentId !== 'B01' ||
          flags.length !== 2 || !/^[1-9][0-9]{0,15}(?![\s\S])/.test(prText) || !Number.isSafeInteger(pr) ||
          !/^[a-f0-9]{40}(?![\s\S])/.test(headSha)) throw new RepairError('input', 'invalid_usage');
      const { gateRepairCandidate } = await import('./cloud/candidate.ts');
      return gateRepairCandidate(batchId, pr, headSha);
    }
    if ((command !== 'start' && command !== 'resume' && command !== 'inspect') || !batchId ||
        (incidentId !== 'B01' && incidentId !== 'B05') ||
        (flags.length && !(command === 'start' && flags.length === 1 && flags[0] === '--hold-after-edit'))) {
      throw new RepairError('input', 'invalid_usage');
    }
    return runRepair(command, batchId, incidentId, { holdAfterEdit: flags.length === 1, emit });
  })();
  emit(result);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  const { stage, code } = error instanceof RepairError ? error :
    command === 'gate' ? { stage: 'gate', code: 'gate_stopped' } :
      command === 'recover' ? { stage: 'recovery', code: 'recovery_stopped' } : { stage: 'storage', code: 'repair_stopped' };
  emit({ ok: false, stage, error: code, ...(command === 'gate' ? {
    outcome: 'gate_blocked', decision: 'blocked', humanReviewRequired: true, releaseBlocked: true,
  } : command === 'recover' ? {
    outcome: 'recovery_blocked', decision: 'blocked', humanReviewRequired: true, releaseBlocked: true,
    at: new Date().toISOString(), pid: process.pid,
  } : {}), ...(code === 'invalid_usage' ? {
    usage: command === 'gate' ? 'node src/repair.ts gate BATCH_ID B01 PR_NUMBER EXPECTED_HEAD_SHA' :
      command === 'recover' ? 'node src/repair.ts recover BATCH_ID B01 HEAD_SHA [--hold-after-draft]' :
      'npm run repair -- start|resume|inspect BATCH_ID B01|B05 [--hold-after-edit (start only)]',
  } : {}) });
}
