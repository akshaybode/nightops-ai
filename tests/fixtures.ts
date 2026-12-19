import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ModelProvider, ModelRequest } from '@future-agi/omega-core';
import type { AgentId } from '../src/agents.ts';

export const diagnosis = { cause: 'pagination', evidence: ['B01-E1', 'B01-E2'] };
export const supportedReview = { verdict: 'supported', finding: 'evidence_matches', evidence: ['B01-E1', 'B01-E2'] };
export const challengedReview = { verdict: 'escalate', finding: 'evidence_gap', evidence: ['B01-E3'] };

export function fixtureProviders(
  responses: Partial<Record<AgentId, string | (() => never)>> = {},
) {
  const requests: { fixture: AgentId; request: ModelRequest }[] = [];
  const defaults = { detective: JSON.stringify(diagnosis), reviewer: JSON.stringify(supportedReview) };
  const provider = (fixture: AgentId): ModelProvider => ({
    id: `nightops-test-fixture-${fixture}`,
    supports: ['text'],
    async generate(request) {
      requests.push({ fixture, request });
      const response = responses[fixture] ?? defaults[fixture];
      return { content: typeof response === 'function' ? response() : response };
    },
  });
  return { requests, testProviders: { detective: provider('detective'), reviewer: provider('reviewer') } };
}

// The store targets Linux/WSL. Use a newly reserved private path regardless of TMPDIR.
export function temporaryState(t: TestContext) {
  const root = mkdtempSync(join('/tmp', 'nightops-n02-test-'));
  const previous = process.env.NIGHTOPS_STATE_DIR;
  process.env.NIGHTOPS_STATE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.NIGHTOPS_STATE_DIR;
    else process.env.NIGHTOPS_STATE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}
