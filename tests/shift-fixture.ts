import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { childIdFor, hash, priorHead, type Investigation, type Profile, type Sample } from '../src/shift/ledger.ts';
import { runShift, type ShiftServices } from '../src/shift/runner.ts';

// Synthetic test data only. No provider, remote review, real sleep, or production report writer.
export function mockShiftServices() {
  let wall = Date.parse('2026-01-01T00:00:00.000Z');
  let elapsed = 0;
  const samples: Sample[] = [];
  let investigations: Investigation[] = [0, 1, 2].map(() => ({ state: 'pending', outcome: null, childId: null }));
  const calls = { batch: [] as { command: string; id: string }[], sleep: [] as number[], review: 0, report: 0, progress: [] as number[] };
  function advance(ms: number, wallMs = ms) {
    elapsed += ms;
    wall += wallMs;
  }
  const services = {
    now: () => wall,
    monotonic: () => elapsed,
    async sleep(ms) { calls.sleep.push(ms); advance(ms); },
    async batch(command, id, intent) {
      calls.batch.push({ command, id });
      if (command === 'start' || command === 'collect') {
        for (const group of [null, 0, 0, 1, 2, 2]) {
          const n = samples.length + 1;
          samples.push({ id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`,
            at: intent.at, group, digest: hash(['synthetic-shift-sample', n]) });
        }
      } else if (command === 'investigate') {
        investigations = [0, 1, 2].map(i => ({ state: 'finished', childId: childIdFor(id, i),
          outcome: i === 2 ? 'ambiguous_upstream' : 'supported_diagnosis' }));
      }
      return structuredClone({ samples, investigations });
    },
    async review() {
      calls.review++;
      return { status: 'available', pr: 1, head: priorHead, base: 'a'.repeat(40), runId: 1, sonar: 'OK',
        gate: 'blocked', releaseBlocked: true, missingCoverage: true, red: { pass: 3, fail: 1 },
        green: { pass: 4, fail: 0 }, suite: { pass: 33, fail: 0, files: 1, suites: 0 } };
    },
    report(dir, state) {
      calls.report++;
      const name = 'synthetic-shift-report.json';
      writeFileSync(join(dir, name), JSON.stringify({ syntheticTestFixture: true, state }), { mode: 0o600 });
      return name;
    },
    progress(pass) { calls.progress.push(pass.index); },
  } satisfies Required<ShiftServices>;
  return { advance, calls, services };
}

// Caller must set up an isolated temporaryState. This runs only the synthetic services above.
export async function simulateShift(id: string, profile: Profile = 'rehearsal', review = true) {
  const { services } = mockShiftServices();
  return (await runShift({ command: 'start', id, profile, review }, services)).state;
}
