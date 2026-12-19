import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { RunStore } from '../src/store.ts';
import { startTriage, workflowIdentity } from '../src/workflow.ts';
import { diagnosis, fixtureProviders, supportedReview, temporaryState } from './fixtures.ts';

const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const transportGuard = 'data:text/javascript,' + encodeURIComponent(`
  globalThis.fetch = () => {
    process.stderr.write('unexpected CLI fixture network attempt\\n');
    throw new Error('network prohibited by CLI test fixture');
  };
`);
type Row = { event: string; pid: number; [key: string]: unknown };
const rows = (text: string): Row[] => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
function cli(root: string, status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--no-warnings', '--import', transportGuard, cliPath, ...args], {
    encoding: 'utf8', env: { NIGHTOPS_STATE_DIR: root }, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /unexpected CLI fixture network attempt/);
  assert.equal(result.status, status, result.stderr);
  return { pid: result.pid, stdout: rows(result.stdout), stderr: result.stderr };
}

// The CLI has no test-provider option. Seed its ledger using real Omega boundaries
// and explicit fixture providers, then run the unmodified CLI in fresh processes.
async function seedRun(runId: string, pauseAfterDetective = false) {
  const row = (event: string, fields: Record<string, unknown> = {}): Row => ({
    at: '2026-12-17T00:00:00.000Z', pid: process.pid, runId, incidentId: 'B01', event, ...fields,
  });
  const state = {
    schema: 1, graph: workflowIdentity, runId, incidentId: 'B01',
    checkpoint: null as AgentWorkflowCheckpoint | null, events: [row('run_started')],
  };
  const store = new RunStore(runId, 'start', state);
  const append = (event: Row) => {
    state.events.push(event);
    store.save(state);
  };
  const fixture = fixtureProviders();
  try {
    const result = await startTriage('B01', {
      ...fixture, pauseAfterDetective,
      beforeModelStart({ agentId }) { append(row('agent_call_reserved', { agentId, attempt: 1 })); },
      onCheckpoint(checkpoint) {
        if (checkpoint.phase !== 'after_superstep' || checkpoint.completedNodeIds.includes('handover')) return;
        state.checkpoint = checkpoint;
        const completed = checkpoint.completedNodeIds;
        const agentId = completed.at(-1);
        const outcome = agentId === 'detective' ? diagnosis : agentId === 'reviewer' ? supportedReview : undefined;
        append(row('checkpoint', { completed, next: checkpoint.nextNodeIds, ...(outcome && { agentId, outcome }) }));
      },
    });
    assert.equal(result.outcome.kind, pauseAfterDetective ? 'paused' : 'supported_diagnosis');
    assert.deepEqual(fixture.requests.map(entry => entry.fixture), pauseAfterDetective ? ['detective'] : ['detective', 'reviewer']);
    assert.deepEqual(state.checkpoint?.nextNodeIds, [pauseAfterDetective ? 'reviewer' : 'handover']);
    return { row, state };
  } finally { store.close(); }
}

test('fresh CLI process resumes the real Reviewer checkpoint; finished resume is a no-op', async t => {
  const root = temporaryState(t);
  const runId = 'resume-checkpoint';
  const { state } = await seedRun(runId);
  const resumed = cli(root, 0, 'resume', runId);
  assert.notEqual(resumed.pid, process.pid);
  assert.equal(resumed.stdout.length, 1);
  const [finished] = resumed.stdout;
  assert.equal(finished.pid, resumed.pid);
  assert.equal(finished.event, 'finished');
  assert.equal(finished.runId, runId);
  assert.equal(finished.outcome, 'supported_diagnosis');
  assert.deepEqual(finished.completed, ['incident', 'detective', 'reviewer', 'handover']);

  const statePath = join(root, runId, 'state.json');
  const timelinePath = join(root, runId, 'timeline.jsonl');
  const saved = readFileSync(statePath, 'utf8');
  const timeline = readFileSync(timelinePath, 'utf8');
  const expected = [...state.events, finished];
  assert.deepEqual(rows(timeline), expected);
  assert.deepEqual(cli(root, 0, 'inspect', runId).stdout, expected);
  assert.deepEqual(cli(root, 0, 'resume', runId).stdout, [finished]);
  assert.equal(readFileSync(statePath, 'utf8'), saved);
  assert.equal(readFileSync(timelinePath, 'utf8'), timeline);
});

test('CLI enforces the persisted attempt limit across fresh processes', async t => {
  const root = temporaryState(t);
  const runId = 'attempt-limit';
  const { state, row } = await seedRun(runId, true);
  // Represent two interrupted calls: durable reservations, with no Reviewer checkpoint.
  for (const attempt of [1, 2]) {
    state.events.push(row('agent_call_reserved', { agentId: 'reviewer', attempt }));
    const store = new RunStore(runId, 'resume');
    try { store.save(state); } finally { store.close(); }
    assert.deepEqual(cli(root, 0, 'inspect', runId).stdout, state.events);
  }
  const failure = cli(root, 1, 'resume', runId);
  assert.equal(failure.stdout.length, 1);
  const [failed] = failure.stdout;
  assert.equal(failed.event, 'failed');
  assert.equal(failed.reason, 'attempt_limit');
  assert.equal(failed.pid, failure.pid);
  assert.deepEqual(failed.completed, ['incident', 'detective']);
  assert.deepEqual(failed.next, ['reviewer']);
  assert.deepEqual(cli(root, 1, 'inspect', runId).stdout, [...state.events, failed]);
  assert.deepEqual(cli(root, 1, 'resume', runId).stdout, [failed]);
});

test('CLI rejects stale graph identity even when the state checksum is valid', async t => {
  const root = temporaryState(t);
  const runId = 'stale-graph';
  const { state } = await seedRun(runId, true);
  const store = new RunStore(runId, 'resume');
  try { store.save({ ...state, graph: { ...workflowIdentity, version: 'stale-fixture' } }); }
  finally { store.close(); }
  const result = cli(root, 1, 'resume', runId);
  assert.deepEqual(result.stdout, []);
  assert.equal(rows(result.stderr).at(-1)?.message, 'Invalid or stale run state');
});

test('an overlapping CLI writer is excluded by the lease while inspect still works', async t => {
  const root = temporaryState(t);
  const runId = 'writer-lease';
  const { state } = await seedRun(runId, true);
  const writer = new RunStore(runId, 'resume');
  try {
    const blocked = cli(root, 1, 'resume', runId);
    assert.deepEqual(blocked.stdout, []);
    assert.equal(rows(blocked.stderr).at(-1)?.message, 'Run is busy');
    assert.deepEqual(cli(root, 0, 'inspect', runId).stdout, state.events);
  } finally { writer.close(); }
  const reopened = new RunStore(runId, 'resume');
  try { assert.deepEqual(reopened.read(), JSON.parse(JSON.stringify(state))); } finally { reopened.close(); }
});
