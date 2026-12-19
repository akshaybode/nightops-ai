/**
 * Node 24: node src/cli.ts start RUN_ID [B01|B05] [--hold-after-detective]
 *          node src/cli.ts resume RUN_ID
 *          node src/cli.ts inspect RUN_ID
 * B01 is the default. State lives in ~/.local/state/nightops-ai unless NIGHTOPS_STATE_DIR
 * names an absolute, private directory outside the repository. Inspect needs no running Ollama.
 * The hold marker includes the PID to kill externally; otherwise the run proceeds after 60s.
 * Human escalation is an outcome, not a process failure.
 */
import { setTimeout } from 'node:timers/promises';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { parseDiagnosis, parseReview, type AgentId } from './agents.ts';
import { getIncident, incidentFromInput, record, type Incident } from './incident.ts';
import { requireRun, RunError, RunStore, writeAll } from './store.ts';
import { resumeTriage, startTriage, workflowIdentity, type TriageOptions } from './workflow.ts';

const order = ['incident', 'detective', 'reviewer', 'handover'] as const;
const maxAttempts = 2; // One initial reservation and at most one interrupted-call retry per agent.
const holdMs = 60_000;
const schema = 1;
const outcomes = ['supported_diagnosis', 'ambiguous_upstream', 'unsupported_evidence'] as const;
const failures = ['workflow_failed', 'invalid_handoff', 'attempt_limit'] as const;
type State = ReturnType<typeof initialState>;
type Event = ReturnType<typeof event>;
type Fields = Record<string, unknown>;

function event(runId: string, incident: Incident, event: string, fields: Fields = {}) {
  return { at: new Date().toISOString(), pid: process.pid, runId, incidentId: incident.id, event, ...fields };
}

function initialState(runId: string, incident: Incident) {
  return {
    schema, graph: workflowIdentity, runId, incidentId: incident.id,
    checkpoint: null as AgentWorkflowCheckpoint | null,
    events: [event(runId, incident, 'run_started')],
  };
}

function boundary(stage: number) {
  return { completed: order.slice(0, stage), next: order.slice(stage, stage + 1) };
}

function checkpointStage(input: unknown, incident: Incident) {
  const checkpoint = record(input);
  const state = record(checkpoint?.state);
  const completed = checkpoint?.completedNodeIds;
  const next = checkpoint?.nextNodeIds;
  requireRun(checkpoint?.phase === 'after_superstep' && Array.isArray(completed) && completed.length >= 1 &&
    completed.length <= order.length && checkpoint.superstep === completed.length - 1 && Array.isArray(next) &&
    completed.every((id, index) => id === order[index]) && next.length === (completed.length < order.length ? 1 : 0) &&
    (!next.length || next[0] === order[completed.length]) && incidentFromInput(state?.input).id === incident.id,
  'Invalid or stale workflow checkpoint');
  return completed.length;
}

function evidence(agent: AgentId, content: unknown, incident: Incident) {
  return agent === 'detective' ? parseDiagnosis(content, incident) : parseReview(content, incident);
}

function checkpointEvidence(input: unknown, agent: AgentId, incident: Incident) {
  const nodes = record(record(record(input)?.state)?.nodes);
  return evidence(agent, record(nodes?.[agent])?.content, incident);
}

// Rebuild the allowlisted JSONL view and validate the ledger against the snapshot before using either.
function readState(input: unknown, runId: string) {
  const data = record(input);
  const graph = record(data?.graph);
  requireRun(data?.schema === schema && data.runId === runId && graph?.id === workflowIdentity.id &&
    graph?.version === workflowIdentity.version && Array.isArray(data.events) && data.events.length <= 11,
  'Invalid or stale run state');
  const incident = getIncident(data.incidentId);
  const attempts = { detective: 0, reviewer: 0 };
  let stage = 0;
  let held = false;
  let terminal: 'finished' | 'failed' | undefined;
  const results: Partial<Record<AgentId, unknown>> = {};
  const events = data.events.map((value, i) => {
    const row = record(value);
    requireRun(row && typeof row.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.at) &&
      typeof row.pid === 'number' && Number.isSafeInteger(row.pid) && row.pid > 0 &&
      !terminal && (i === 0) === (row.event === 'run_started'),
    'Invalid run timeline');
    let fields: Fields = {};
    switch (row.event) {
      case 'run_started': break;
      case 'agent_call_reserved': {
        const agentId = row.agentId;
        requireRun((agentId === 'detective' || agentId === 'reviewer') && order[stage] === agentId &&
          row.attempt === ++attempts[agentId] && attempts[agentId] <= maxAttempts, 'Invalid call ledger');
        fields = { agentId, attempt: attempts[agentId] };
        break;
      }
      case 'checkpoint': {
        stage++;
        requireRun(stage <= 3, 'Invalid checkpoint order');
        fields = boundary(stage);
        const agentId = order[stage - 1];
        if (agentId === 'detective' || agentId === 'reviewer') {
          requireRun(attempts[agentId] > 0, 'Unreserved agent completion');
          const outcome = evidence(agentId, JSON.stringify(row.outcome), incident);
          results[agentId] = outcome;
          fields = { ...fields, agentId, outcome };
        }
        break;
      }
      case 'hold_after_detective':
        requireRun(stage === 2 && !held && !attempts.reviewer, 'Invalid hold marker');
        held = true;
        fields = { ...boundary(stage), timeoutMs: holdMs };
        break;
      case 'finished':
        requireRun(stage === 3 && outcomes.some(outcome => outcome === row.outcome), 'Invalid terminal outcome');
        terminal = row.event;
        fields = { ...boundary(4), outcome: row.outcome };
        break;
      case 'failed':
        requireRun(failures.some(reason => reason === row.reason), 'Invalid failure reason');
        terminal = row.event;
        fields = { ...boundary(stage), reason: row.reason };
        break;
      default: throw new RunError('Invalid timeline event');
    }
    const safe = { ...event(runId, incident, row.event, fields), at: row.at, pid: row.pid };
    requireRun(JSON.stringify(safe) === JSON.stringify(row), 'Invalid timeline fields');
    return safe;
  });
  requireRun(events.length > 0, 'Missing run timeline');
  const nativeStage = data.checkpoint === null ? 0 : checkpointStage(data.checkpoint, incident);
  requireRun(nativeStage === stage || (terminal === 'finished' && nativeStage === 4), 'Stale run checkpoint');
  for (const agent of ['detective', 'reviewer'] as const) {
    if (results[agent]) requireRun(JSON.stringify(checkpointEvidence(data.checkpoint, agent, incident)) ===
      JSON.stringify(results[agent]), 'Checkpoint outcome does not match the ledger');
  }
  const state: State = { ...initialState(runId, incident), checkpoint: data.checkpoint as State['checkpoint'], events };
  return { state, incident, stage, attempts, terminal };
}

const usage = 'Usage: node src/cli.ts start RUN_ID [B01|B05] [--hold-after-detective] | resume RUN_ID | inspect RUN_ID';
const line = (value: Event) => JSON.stringify(value);
const print = (value: Event) => writeAll(1, `${line(value)}\n`);

async function main() {
  const [mode, runId, ...args] = process.argv.slice(2);
  requireRun((mode === 'start' || mode === 'resume' || mode === 'inspect') && runId, usage);
  const hold = mode === 'start' && args.at(-1) === '--hold-after-detective';
  if (hold) args.pop();
  requireRun(mode === 'start' ? args.length <= 1 : args.length === 0, usage);
  for (const [key, pinned] of [['OLLAMA_BASE_URL', 'http://127.0.0.1:11434'], ['OLLAMA_MODEL', 'qwen2.5:1.5b']]) {
    requireRun(process.env[key] === undefined || process.env[key] === pinned, `Conflicting ${key} override`);
  }
  const incidentId = args[0] ?? 'B01';
  requireRun(incidentId === 'B01' || incidentId === 'B05', usage);
  const initial = mode === 'start' ? initialState(runId, getIncident(incidentId)) : undefined;
  const store = new RunStore(runId, mode, initial);
  try {
    const { state, incident, attempts, terminal, stage: savedStage } = readState(store.read(), runId);
    if (mode === 'inspect') {
      state.events.forEach(print);
      if (terminal === 'failed') process.exitCode = 1;
      return;
    }
    const syncTimeline = () => store.syncTimeline(state.events.map(line));
    syncTimeline();
    if (terminal) {
      print(state.events.at(-1)!);
      if (terminal === 'failed') process.exitCode = 1;
      return;
    }
    if (mode === 'start') print(state.events[0]);
    let stage = savedStage;
    let hookFailed = false;
    function commit(kind: string, fields: Fields) {
      const row = event(runId, incident, kind, fields);
      state.events.push(row);
      store.save(state);
      syncTimeline();
      print(row);
    }
    function fail(reason: typeof failures[number]) {
      commit('failed', { ...boundary(stage), reason });
      process.exitCode = 1;
    }
    const next = order[stage];
    if ((next === 'detective' || next === 'reviewer') && attempts[next] >= maxAttempts) {
      fail('attempt_limit');
      return;
    }
    const options: TriageOptions = {
      beforeModelStart({ agentId, incidentId }) {
        try {
          requireRun(!hookFailed && order[stage] === agentId && incidentId === incident.id &&
            attempts[agentId] < maxAttempts, 'Model start refused by durable ledger');
          commit('agent_call_reserved', { agentId, attempt: ++attempts[agentId] });
        } catch (error) { hookFailed = true; throw error; }
      },
      async onCheckpoint(checkpoint) {
        // Ignore waiting/failed snapshots, re-emitted boundaries, and the final handoff.
        // Failed runs are recorded from the runner result without replacing the last good snapshot.
        if (checkpoint.phase !== 'after_superstep' || stage >= 3 ||
            checkpoint.completedNodeIds.length <= stage || checkpoint.nextNodeIds.length === 0) return;
        try {
          requireRun(!hookFailed, 'Run persistence previously failed');
          const completed = checkpointStage(checkpoint, incident);
          requireRun(completed === stage + 1, 'Out-of-order checkpoint');
          const agentId = order[completed - 1];
          let fields: Fields = {};
          if (agentId === 'detective' || agentId === 'reviewer') {
            requireRun(attempts[agentId] > 0, 'Unreserved agent completion');
            fields = { agentId, outcome: checkpointEvidence(checkpoint, agentId, incident) };
          }
          state.checkpoint = structuredClone(checkpoint);
          stage = completed;
          commit('checkpoint', { ...boundary(stage), ...fields });
          if (hold && checkpoint.nextNodeIds[0] === 'reviewer') {
            commit('hold_after_detective', { ...boundary(stage), timeoutMs: holdMs });
            await setTimeout(holdMs);
          }
        } catch (error) { hookFailed = true; throw error; }
      },
    };
    // No model can start before the first checkpoint. An initialized zero-call run can restart safely.
    const result = state.checkpoint
      ? await resumeTriage(state.checkpoint, options)
      : await startTriage(incident.id, options);
    requireRun(!hookFailed, 'Run stopped at a failed durability hook');
    if (result.status !== 'succeeded') { fail('workflow_failed'); return; }
    requireRun(stage === 3, 'Runner did not commit both agent checkpoints');
    if (result.outcome.kind === 'paused' || (result.outcome.kind === 'human_escalation' &&
        (result.outcome.reason === 'invalid_handoff' || result.outcome.reason === 'workflow_failed'))) {
      fail(result.outcome.kind === 'paused' ? 'workflow_failed' : result.outcome.reason);
      return;
    }
    if (result.checkpoint?.phase === 'after_superstep' && result.checkpoint.completedNodeIds.length === 4 &&
        checkpointStage(result.checkpoint, incident) === 4) {
      state.checkpoint = result.checkpoint;
    }
    commit('finished', { ...boundary(4), outcome: result.outcome.kind === 'supported_diagnosis'
      ? result.outcome.kind : result.outcome.reason });
  } finally { store.close(); }
}

try { await main(); }
catch (error) {
  process.exitCode = 1;
  writeAll(2, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event: 'error',
    message: error instanceof RunError ? error.message : 'Run failed: check state, checkpoint, or local runner availability' })}\n`);
}
