import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentWorkflowCheckpoint, ModelRequest } from '@future-agi/omega-core';
import { generationSchema } from '../src/agents.ts';
import { getIncident, incidentInput } from '../src/incident.ts';
import { resumeTriage, startTriage } from '../src/workflow.ts';
import { challengedReview, diagnosis, fixtureProviders, supportedReview } from './fixtures.ts';

const callIds = (fixture: ReturnType<typeof fixtureProviders>) =>
  fixture.requests.map(({ fixture, request }) => [fixture, request.agent.id, request.agent.name]);
const prompt = (request: ModelRequest, role: 'user' | 'system') =>
  request.messages.filter(message => message.role === role).flatMap(({ content }) =>
    typeof content === 'string' ? [content] : content.flatMap(part => part.type === 'text' ? [part.text] : []),
  ).join('\n');

test('local generation cites distinct observations without narrowing decision options', () => {
  const incident = getIncident('B01');
  assert.deepEqual(incident.facts.map(({ id, role }) => [id, role]), [
    ['B01-E1', undefined], ['B01-E2', undefined], ['B01-E3', 'impact'],
  ]);
  const evidence = {
    type: 'array', items: { type: 'string', enum: ['B01-E1', 'B01-E2'] },
    minItems: 2, maxItems: 2, uniqueItems: true,
  };
  const cause = { type: 'string', enum: ['pagination', 'upstream', 'unclear'] };
  assert.deepEqual(generationSchema('detective', incident).properties, { cause, evidence });
  assert.deepEqual(generationSchema('reviewer', incident).properties, {
    verdict: { type: 'string', enum: ['supported', 'escalate'] },
    finding: { type: 'string', enum: ['evidence_matches', 'evidence_gap', 'alternative_cause'] },
    evidence,
  });
  const oneObservation = { ...incident, facts: incident.facts.filter(({ id }) => id !== 'B01-E2') };
  assert.deepEqual(generationSchema('detective', oneObservation).properties, {
    cause,
    evidence: { ...evidence, items: { type: 'string', enum: ['B01-E1'] }, minItems: 1, maxItems: 1 },
  });
});

test('Omega sends the original facts and Detective handoff to the distinct Reviewer', async () => {
  const fixture = fixtureProviders({ reviewer: JSON.stringify(challengedReview) });
  const result = await startTriage('B01', fixture);
  assert.deepEqual(callIds(fixture), [['detective', 'detective', 'Detective'], ['reviewer', 'reviewer', 'Reviewer']]);
  const [detective, reviewer] = fixture.requests.map(entry => entry.request);
  for (const request of [detective, reviewer]) {
    assert.ok(prompt(request, 'user').includes(incidentInput('B01')));
    assert.deepEqual(request.tools, []);
    assert.equal(request.maxOutputTokens, 180);
  }
  assert.ok(!prompt(detective, 'user').includes(JSON.stringify(diagnosis)));
  assert.ok(prompt(reviewer, 'user').includes(JSON.stringify(diagnosis)));
  assert.match(prompt(reviewer, 'system'), /rule out another plausible cause/);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.outcome, {
    kind: 'human_escalation', reason: 'unsupported_evidence', diagnosis, review: challengedReview,
  });
});

test('B05 refuses an apparently supported diagnosis despite valid evidence IDs', async () => {
  const diagnosis = { cause: 'upstream', evidence: ['B05-E1'] };
  const review = { verdict: 'supported', finding: 'evidence_matches', evidence: ['B05-E1'] };
  const fixture = fixtureProviders({ detective: JSON.stringify(diagnosis), reviewer: JSON.stringify(review) });
  const result = await startTriage('B05', fixture);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.outcome, { kind: 'human_escalation', reason: 'ambiguous_upstream', diagnosis, review });
});

const invalidCases = [
  ['malformed JSON', { detective: '{' }, [['detective', 'invalid']]],
  ['foreign evidence ID', { reviewer: JSON.stringify({ ...supportedReview, evidence: ['B05-E1'] }) },
    [['detective', 'valid'], ['reviewer', 'invalid']]],
  ['duplicate evidence ID', { detective: JSON.stringify({ ...diagnosis, evidence: ['B01-E1', 'B01-E1'] }) },
    [['detective', 'invalid']]],
] as const;
for (const [label, responses, expectedCalls] of invalidCases) {
  test(`Omega rejects ${label} without retrying or allowing a handover`, async () => {
    const fixture = fixtureProviders(responses);
    const result = await startTriage('B01', fixture);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.outcome, { kind: 'human_escalation', reason: 'workflow_failed' });
    assert.deepEqual(result.modelCalls.map(({ agentId, status }) => [agentId, status]), expectedCalls);
    assert.deepEqual(fixture.requests.map(({ fixture }) => fixture), expectedCalls.map(([agent]) => agent));
    assert.ok(!result.frontier.completedNodeIds.includes('handover'));
  });
}

test('a fresh Omega runner resumes a serialized checkpoint without redoing Detective', async () => {
  const start = fixtureProviders({ reviewer: () => { throw new Error('unexpected Reviewer before pause'); } });
  const paused = await startTriage('B01', { ...start, pauseAfterDetective: true });
  assert.deepEqual(paused.outcome, { kind: 'paused' });
  assert.deepEqual(callIds(start), [['detective', 'detective', 'Detective']]);
  assert.ok(paused.checkpoint);
  const checkpoint: AgentWorkflowCheckpoint = JSON.parse(JSON.stringify(paused.checkpoint));
  assert.deepEqual(checkpoint.completedNodeIds, ['incident', 'detective']);
  assert.deepEqual(checkpoint.nextNodeIds, ['reviewer']);

  const resume = fixtureProviders({ detective: () => { throw new Error('unexpected Detective replay'); } });
  await assert.rejects(resumeTriage({ ...checkpoint, nextNodeIds: ['handover'] }, resume), /resumable triage boundary/);
  await assert.rejects(resumeTriage({ ...checkpoint, matchedEdgeIds: ['missing-edge'] }, resume), /unknown workflow edge/);
  assert.deepEqual(resume.requests, []);

  const result = await resumeTriage(checkpoint, resume);
  assert.deepEqual(callIds(resume), [['reviewer', 'reviewer', 'Reviewer']]);
  assert.deepEqual(result.modelCalls.map(({ agentId, status }) => [agentId, status]), [['reviewer', 'valid']]);
  assert.ok(prompt(resume.requests[0].request, 'user').includes(JSON.stringify(diagnosis)));
  assert.deepEqual(result.outcome, { kind: 'supported_diagnosis', diagnosis, review: supportedReview });
  assert.ok(result.checkpoint);
  await assert.rejects(resumeTriage(result.checkpoint, resume), /resumable triage boundary/);
  assert.equal(resume.requests.length, 1);
});
