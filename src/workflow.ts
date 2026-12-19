import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow, inputStep, outputStep,
  type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type AgentWorkflowRunnerOptions, type ModelProvider,
} from "@future-agi/omega-core";
import {
  MODEL_TIMEOUT_MS, boundedProvider, detective, parseDiagnosis, parseReview, reviewer,
  type AgentId, type Diagnosis, type ModelCall, type ModelStart, type Review,
} from "./agents.ts";
import { getIncident, incidentFromInput, incidentInput, record, type Incident, type IncidentId } from "./incident.ts";

export const workflowIdentity = Object.freeze({ id: "nightops-triage", version: "4" });
const agentStepOptions = { config: { timeoutMs: MODEL_TIMEOUT_MS + 5_000 }, retry: { maxAttempts: 1 } };
const { workflow } = defineWorkflow({
  ...workflowIdentity,
  name: "NightOps batch triage",
  steps: [
    inputStep("incident"),
    agentStep("detective", detective, {
      ...agentStepOptions,
      input: "Original incident facts:\n{{input}}\nWhich cause fits? Choose pagination if nextCursor throws TypeError, upstream if a remote cause is proven, unclear if multiple causes share one error. Cite the page and error observations.",
    }),
    agentStep("reviewer", reviewer, {
      ...agentStepOptions,
      input: "Original incident facts:\n{{input}}\nDetective's JSON diagnosis (a claim to check):\n{{nodes.detective.content}}\nIf there is a specific exception and the diagnosis explains it, choose supported, evidence_matches. If the facts explicitly say more than one failure shares the error, choose escalate, evidence_gap. Cite both the cause and symptom.",
    }),
    outputStep("handover", { input: { diagnosis: "{{nodes.detective.content}}", review: "{{nodes.reviewer.content}}" } }),
  ],
});

export interface TriageOptions {
  readonly onCheckpoint?: AgentWorkflowRunnerOptions["onCheckpoint"];
  /** Throw to refuse. Persist a start reservation here to enforce the budget across processes. */
  readonly beforeModelStart?: (start: ModelStart) => void | Promise<void>;
  /** Tests only. Omission uses the actual local Ollama adapter; no inference fallback. */
  readonly testProviders?: Readonly<Record<AgentId, ModelProvider>>;
}

export interface StartTriageOptions extends TriageOptions {
  readonly pauseAfterDetective?: boolean;
}

export type TriageOutcome =
  | { readonly kind: "paused" }
  | { readonly kind: "human_escalation"; readonly reason: "workflow_failed" | "invalid_handoff" }
  | { readonly kind: "human_escalation"; readonly reason: "ambiguous_upstream" | "unsupported_evidence"; readonly diagnosis: Diagnosis; readonly review: Review }
  | { readonly kind: "supported_diagnosis"; readonly diagnosis: Diagnosis; readonly review: Review };

type TimelineStep = Pick<AgentWorkflowRunOutput["steps"][number],
  "nodeId" | "status" | "superstep" | "startedAt" | "endedAt" | "attempts">;

export interface TriageResult {
  readonly incidentId: IncidentId;
  readonly workflowRunId: string;
  readonly traceId: string;
  readonly status: AgentWorkflowRunOutput["status"];
  readonly outcome: TriageOutcome;
  readonly timeline: readonly TimelineStep[];
  readonly frontier: Pick<AgentWorkflowCheckpoint, "completedNodeIds" | "nextNodeIds">;
  /** Usage and call starts for this invocation only; combine across resumes in the CLI ledger. */
  readonly modelCalls: readonly ModelCall[];
  /** Full private native snapshot. Do not include this in a redacted report. */
  readonly checkpoint: AgentWorkflowCheckpoint | undefined;
}

export async function startTriage(id: IncidentId, options: StartTriageOptions = {}): Promise<TriageResult> {
  const incident = getIncident(id);
  const { runner, calls } = createRunner(incident, options, [], options.pauseAfterDetective);
  return summarize(await runner.run(workflow, { input: incidentInput(id) }), incident, calls);
}

export async function resumeTriage(checkpoint: AgentWorkflowCheckpoint, options: TriageOptions = {}): Promise<TriageResult> {
  const input = checkpoint.state.input;
  const incident = incidentFromInput(input);
  const { completedNodeIds, nextNodeIds } = checkpoint;
  // Only resume committed serial boundaries. Failed calls must not be replayed from failed checkpoints.
  const order = ["incident", "detective", "reviewer", "handover"];
  if (checkpoint.phase !== "after_superstep" || nextNodeIds.length !== 1 ||
      completedNodeIds.length < 1 || completedNodeIds.length >= order.length ||
      checkpoint.superstep !== completedNodeIds.length - 1 ||
      completedNodeIds.some((id, index) => id !== order[index]) || nextNodeIds[0] !== order[completedNodeIds.length]) {
    throw new Error("Checkpoint is not a resumable triage boundary");
  }
  const nodes = record(checkpoint.state.nodes);
  if (completedNodeIds.includes("detective")) parseDiagnosis(record(nodes?.detective)?.content, incident);
  if (completedNodeIds.includes("reviewer")) parseReview(record(nodes?.reviewer)?.content, incident);
  const { runner, calls } = createRunner(incident, options, completedNodeIds);
  return summarize(await runner.resume(workflow, { input }, { checkpoint }), incident, calls);
}

function createRunner(incident: Incident, options: TriageOptions, completed: readonly string[], pause = false) {
  const calls: ModelCall[] = [];
  const providers = new ProviderRegistry();
  for (const id of ["detective", "reviewer"] as const) {
    const testProvider = options.testProviders?.[id];
    if (options.testProviders && !testProvider) throw new Error("Missing test provider");
    providers.register(boundedProvider(id, incident, completed.includes(id),
      start => options.beforeModelStart?.(start), calls, testProvider));
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers, maxTurns: 1, onTurnLimit: "error", modelRetry: false }),
    agents: [detective.spec, reviewer.spec], journal: false,
    maxSupersteps: 4, maxConcurrency: 1,
    durability: "sync", onCheckpoint: options.onCheckpoint,
    ...(pause ? { breakpoints: { after: ["detective"] } } : {}),
  });
  return { runner, calls };
}

function decide(run: AgentWorkflowRunOutput, incident: Incident): TriageOutcome {
  if (run.status === "waiting") return { kind: "paused" };
  if (run.status !== "succeeded") return { kind: "human_escalation", reason: "workflow_failed" };
  try {
    const output = record(run.output);
    const diagnosis = parseDiagnosis(output?.diagnosis, incident);
    const review = parseReview(output?.review, incident);
    if (incident.id === "B05") return { kind: "human_escalation", reason: "ambiguous_upstream", diagnosis, review };
    if (diagnosis.cause !== "pagination" || review.verdict !== "supported" ||
        !(["B01-E1", "B01-E2"] as const).every(id => diagnosis.evidence.includes(id) && review.evidence.includes(id))) {
      return { kind: "human_escalation", reason: "unsupported_evidence", diagnosis, review };
    }
    return { kind: "supported_diagnosis", diagnosis, review };
  } catch {
    return { kind: "human_escalation", reason: "invalid_handoff" };
  }
}

function summarize(run: AgentWorkflowRunOutput, incident: Incident, modelCalls: ModelCall[]): TriageResult {
  const checkpoint = run.checkpoints.at(-1);
  return {
    incidentId: incident.id, workflowRunId: run.id, traceId: run.traceId, status: run.status,
    outcome: decide(run, incident), modelCalls,
    timeline: run.steps.map(({ nodeId, status, superstep, startedAt, endedAt, attempts }) =>
      ({ nodeId, status, superstep, startedAt, endedAt, attempts })),
    frontier: {
      completedNodeIds: [...(checkpoint?.completedNodeIds ?? [])],
      nextNodeIds: [...(checkpoint?.nextNodeIds ?? [])],
    },
    checkpoint,
  };
}
