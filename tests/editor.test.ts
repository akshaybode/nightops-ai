import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEditorResult, type EditorMode } from '../src/repair/editor.ts';
import { EditorError, MAX_OUTPUT_BYTES } from '../src/repair/isolation.ts';

type EditorResult = Parameters<typeof parseEditorResult>[0];

// Synthetic Tirion result-json and Omega runner fixtures, not recorded runs.
function syntheticEnvelope(mode: EditorMode = 'ask') {
  const patchCalls = Number(mode === 'build');
  return {
    session_id: 'sess_a1b2',
    final_text: 'NIGHTOPS_READY',
    exit_code: 0,
    approval_bypass: false,
    sandbox_degraded: false,
    outcome: { status: 'completed' },
    permissions: { mode: 'fail-on-ask', denied: 0 },
    tools: { calls: patchCalls, successes: patchCalls, errors: 0, denials: 0 },
    usage: { turn: {
      input_tokens: 12, output_tokens: 4,
      estimated_usd_micros: 8, subscription_covered_usd_micros: 8,
    } },
  };
}

function syntheticResult(envelope: unknown = syntheticEnvelope()): EditorResult {
  return { status: 'succeeded', timedOut: false, cancelled: false, exitCode: 0, stdout: JSON.stringify(envelope) };
}

function rejects(result: EditorResult, code: string, mode: EditorMode = 'ask', label = code) {
  assert.throws(() => parseEditorResult(result, mode), { name: 'EditorError', code }, label);
}

for (const mode of ['ask', 'build'] as const) {
  test(`synthetic ${mode} success returns only the editor receipt`, () => {
    assert.deepEqual(parseEditorResult(syntheticResult(syntheticEnvelope(mode)), mode), {
      mode, sessionId: 'sess_a1b2', patchCalls: Number(mode === 'build'),
      usage: { inputTokens: 12, outputTokens: 4, estimatedUsdMicros: 8, subscriptionCoveredUsdMicros: 8 },
    });
  });
}

test('synthetic results reject invalid session and failed, denied or degraded isolation', () => {
  const envelope = syntheticEnvelope();
  for (const session_id of ['run_a1b2', 'sess_a1b2\n', undefined]) {
    rejects(syntheticResult({ ...envelope, session_id }), 'editor_session');
  }
  rejects(syntheticResult({ ...envelope, outcome: { status: 'failed' } }), 'editor_outcome');
  rejects(syntheticResult({ ...envelope, permissions: { ...envelope.permissions, denied: 1 } }), 'editor_permissions');
  rejects(syntheticResult({ ...envelope, approval_bypass: true }), 'editor_isolation');
  rejects(syntheticResult({ ...envelope, sandbox_degraded: true }), 'editor_isolation');
});

test('synthetic results reject each nonzero exit independently at both layers', () => {
  const envelope = syntheticEnvelope();
  for (const exitCode of [1, 2, 3, 75, 130, 143]) {
    rejects({ ...syntheticResult(envelope), exitCode }, 'editor_process', 'ask', `runner exit ${exitCode}`);
    rejects(syntheticResult({ ...envelope, exit_code: exitCode }), 'editor_outcome', 'ask', `CLI exit ${exitCode}`);
  }
});

test('synthetic runner results reject timeout, cancellation and launch failure', () => {
  const result = syntheticResult();
  rejects({ ...result, status: 'timed_out', timedOut: true, exitCode: 143 }, 'editor_timeout');
  rejects({ ...result, status: 'cancelled', cancelled: true, exitCode: 130 }, 'editor_cancelled');
  rejects({ ...result, status: 'failed', exitCode: 1, stdout: '' }, 'editor_process', 'ask', 'launch failure');
});

test('synthetic results reject invalid JSON, missing usage and uncovered or out-of-range cost', () => {
  const envelope = syntheticEnvelope();
  rejects({ ...syntheticResult(envelope), stdout: '{' }, 'editor_result_json');
  rejects(syntheticResult({ ...envelope, usage: undefined }), 'editor_result_shape');
  const turn = envelope.usage.turn;
  for (const cost of [
    { estimated_usd_micros: 9 }, // More than the covered budget of 8.
    { estimated_usd_micros: Number.MAX_SAFE_INTEGER + 1, subscription_covered_usd_micros: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    rejects(syntheticResult({ ...envelope, usage: { turn: { ...turn, ...cost } } }), 'editor_usage');
  }
});

test('synthetic results reject extra, failed or denied tool calls and ask refusal', () => {
  const ask = syntheticEnvelope();
  const build = syntheticEnvelope('build');
  rejects(syntheticResult({ ...ask, tools: build.tools }), 'editor_tools');
  for (const tools of [
    { calls: 2, successes: 2, errors: 0, denials: 0 },
    { calls: 1, successes: 0, errors: 1, denials: 0 },
    { calls: 1, successes: 0, errors: 0, denials: 1 },
  ]) {
    rejects(syntheticResult({ ...build, tools }), 'editor_tools', 'build');
  }
  rejects(syntheticResult({ ...ask, final_text: 'I cannot comply.' }), 'editor_reply');
});

function rejectsWithUsage(result: EditorResult, code: string, usage: unknown, mode: EditorMode = 'ask') {
  assert.throws(() => parseEditorResult(result, mode), (error: unknown) => {
    assert.ok(error instanceof EditorError);
    assert.equal(error.message, code);
    assert.deepEqual({ ...error }, { name: 'EditorError', code, usage });
    assert.equal(error.cause, undefined);
    return true;
  });
}

test('N04a offline: rejected editor results retain only complete numeric usage', () => {
  const envelope = { ...syntheticEnvelope('build'), session_id: 'sess_bad', final_text: '/private/synthetic-path' };
  const usage = { inputTokens: 12, outputTokens: 4, estimatedUsdMicros: 8, subscriptionCoveredUsdMicros: 8 };
  const result = syntheticResult(envelope);
  const cases: [EditorResult, string][] = [
    [syntheticResult({ ...envelope, tools: { ...envelope.tools, successes: 0, denials: 1 } }), 'editor_tools'],
    [syntheticResult({ ...envelope, outcome: { status: 'failed', error: '/private/synthetic-path' } }), 'editor_outcome'],
    [syntheticResult({ ...envelope, session_id: '/private/synthetic-path' }), 'editor_session'],
    [{ ...result, exitCode: 1 }, 'editor_process'],
    [{ ...result, cancelled: true, exitCode: 130 }, 'editor_cancelled'],
    [{ ...result, timedOut: true, exitCode: 143 }, 'editor_timeout'],
  ];
  for (const [rejected, code] of cases) rejectsWithUsage(rejected, code, usage, 'build');
  rejectsWithUsage(syntheticResult({ ...envelope, usage: { turn: {
    ...envelope.usage.turn, subscription_covered_usd_micros: 0,
  } } }), 'editor_usage', { ...usage, subscriptionCoveredUsdMicros: 0 }, 'build');
});

test('N04a offline: unavailable or malformed usage stays unknown without replacing the failure code', () => {
  const envelope = syntheticEnvelope();
  rejectsWithUsage(syntheticResult({ ...envelope, usage: undefined }), 'editor_result_shape', null);
  for (const input_tokens of [undefined, null, '12', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    rejectsWithUsage(syntheticResult({ ...envelope, usage: { turn: { ...envelope.usage.turn, input_tokens } } }),
      'editor_usage', null);
  }
  const result = syntheticResult(envelope);
  rejectsWithUsage({ ...result, timedOut: true, stdout: '{' }, 'editor_timeout', null);
  rejectsWithUsage({ ...result, stdout: result.stdout + ' '.repeat(MAX_OUTPUT_BYTES) }, 'editor_output_cap', null);
});
