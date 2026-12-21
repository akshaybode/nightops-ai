import { runShift, type ShiftRequest } from './shift/runner.ts';
import { isProfile, validId } from './shift/ledger.ts';

const [command, id, profile, option, ...extra] = process.argv.slice(2);
const usage = 'Usage: node src/shift.ts start ID rehearsal|overnight [--review] | resume|inspect|export ID';
let request: ShiftRequest | undefined;
if (validId(id) && !extra.length) {
  if (command === 'start' && isProfile(profile) && (option === undefined || option === '--review')) {
    request = { command, id, profile, review: option === '--review' };
  } else if ((command === 'resume' || command === 'inspect' || command === 'export') && profile === undefined) {
    request = { command, id };
  }
}

try {
  if (!request) {
    process.exitCode = 1;
    console.error(JSON.stringify({ ok: false, error: usage }));
  } else {
    const result = await runShift(request, {
      progress: pass => console.log(JSON.stringify({ event: 'pass_finished', id, pass: pass.index,
        start: pass.intent, end: pass.end, durationMs: pass.durationMs, driftMs: pass.driftMs, metrics: pass.metrics })),
    });
    if (!result.ok) process.exitCode = 1;
    if ('reportPath' in result && request.command === 'export') console.log(result.reportPath);
    else if (request.command === 'inspect') console.log(JSON.stringify(result));
    else console.log(JSON.stringify({ event: 'shift_status', id, ok: result.ok, status: result.state.status,
      failure: result.state.failure, start: result.state.start, end: result.state.end,
      reportPath: 'reportPath' in result ? result.reportPath : undefined,
      reportUnavailable: 'reportUnavailable' in result ? result.reportUnavailable : undefined }));
  }
} catch {
  process.exitCode = 1;
  console.error(JSON.stringify({ ok: false, error: 'Shift stopped; check private state, lease, and report availability.' }));
}
