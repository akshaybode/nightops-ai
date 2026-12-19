import { runRepair, RepairError } from './repair/pipeline.ts';
import { writeAll } from './store.ts';

const emit = (value: unknown) => writeAll(1, `${JSON.stringify(value)}\n`);
const [command, batchId, incidentId, ...flags] = process.argv.slice(2);
try {
  if ((command !== 'start' && command !== 'resume' && command !== 'inspect') || !batchId ||
      (incidentId !== 'B01' && incidentId !== 'B05') ||
      (flags.length && !(command === 'start' && flags.length === 1 && flags[0] === '--hold-after-edit'))) {
    throw new RepairError('input', 'invalid_usage');
  }
  const result = await runRepair(command, batchId, incidentId, { holdAfterEdit: flags.length === 1, emit });
  emit(result);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  const { stage, code } = error instanceof RepairError ? error : { stage: 'storage', code: 'repair_stopped' };
  emit({ ok: false, stage, error: code, ...(code === 'invalid_usage' ? {
    usage: 'npm run repair -- start|resume|inspect BATCH_ID B01|B05 [--hold-after-edit (start only)]',
  } : {}) });
}
