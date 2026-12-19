import { runBatch } from './ingestion/pipeline.ts';

const usage = 'Usage: node src/batch.ts start|collect|replay|inspect|investigate ID';
const [command, id, ...extra] = process.argv.slice(2);
if (extra.length || !id || id.length > 64 || !/^[a-zA-Z0-9]/.test(id) || /[^a-zA-Z0-9_-]/.test(id) ||
    (command !== 'start' && command !== 'collect' && command !== 'replay' &&
      command !== 'inspect' && command !== 'investigate')) {
  process.exitCode = 1;
  console.error(JSON.stringify({ ok: false, error: usage }));
} else {
  try {
    const result = await runBatch(command, id);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
    console.error(JSON.stringify({ ok: false, error: 'Batch stopped; check the ledger ID, private state, lease, and capture limit.' }));
  }
}
