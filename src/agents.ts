import {
  agent, createOllamaChatProvider, withModelProviderOperationDeadline,
  type JsonObject, type ModelProvider, type ModelUsage,
} from "@future-agi/omega-core";
import { record, type EvidenceId, type Incident } from "./incident.ts";

export type AgentId = "detective" | "reviewer";
const causes = ["pagination", "upstream", "unclear"] as const;
const verdicts = ["supported", "escalate"] as const;
const findings = ["evidence_matches", "evidence_gap", "alternative_cause"] as const;

export interface Diagnosis {
  readonly cause: typeof causes[number];
  readonly evidence: readonly EvidenceId[];
}

export interface Review {
  readonly verdict: typeof verdicts[number];
  readonly finding: typeof findings[number];
  readonly evidence: readonly EvidenceId[];
}

export interface ModelStart {
  readonly agentId: AgentId;
  readonly incidentId: Incident["id"];
  readonly maxOutputTokens: number;
}

export interface ModelCall extends ModelStart {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: "valid" | "invalid" | "failed";
  readonly usage?: ModelUsage;
}

const MODEL = "qwen2.5:1.5b";
const BASE_URL = "http://127.0.0.1:11434";
const TOKEN_LIMIT = 180;
export const MODEL_TIMEOUT_MS = 60_000;
const providerId = (id: AgentId) => `nightops-ollama-${id}`;

export const detective = agent({
  id: "detective", name: "Detective", model: providerId("detective"), tools: [], temperature: 0,
  instructions: "Classify a batch failure. Cite fact IDs in evidence. Return only JSON.",
});

export const reviewer = agent({
  id: "reviewer", name: "Reviewer", model: providerId("reviewer"), tools: [], temperature: 0,
  instructions: "You audit incident reports. Do the cited facts rule out another plausible cause? Reply in JSON.",
});

export function generationSchema(id: AgentId, incident: Incident): JsonObject {
  const enumField = (values: readonly string[]): JsonObject => ({ type: "string", enum: [...values] });
  const observations = incident.facts.filter(fact => fact.role !== "impact");
  const evidence: JsonObject = {
    type: "array", items: enumField(observations.map(fact => fact.id)),
    minItems: observations.length >= 2 ? 2 : 1, maxItems: observations.length, uniqueItems: true,
  };
  const properties: JsonObject = id === "detective"
    ? { cause: enumField(causes), evidence }
    : { verdict: enumField(verdicts), finding: enumField(findings), evidence };
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

function parseFields(content: unknown, incident: Incident, keys: readonly string[]) {
  if (typeof content !== "string" || content.length > 1024) throw new Error("Invalid structured model output");
  const value = record(JSON.parse(content));
  if (!value || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error("Invalid structured model output");
  }
  const ids = value.evidence;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > incident.facts.length || new Set(ids).size !== ids.length) {
    throw new Error("Invalid evidence references");
  }
  const evidence = ids.map(id => {
    const fact = incident.facts.find(fact => fact.id === id);
    if (!fact) throw new Error("Unknown evidence reference");
    return fact.id;
  });
  return { value, evidence };
}

function enumValue<T extends string>(values: readonly T[], input: unknown): T {
  const value = values.find(value => input === value);
  if (value === undefined) throw new Error("Invalid structured model enum");
  return value;
}

export function parseDiagnosis(content: unknown, incident: Incident): Diagnosis {
  const { value, evidence } = parseFields(content, incident, ["cause", "evidence"]);
  return { cause: enumValue(causes, value.cause), evidence };
}

export function parseReview(content: unknown, incident: Incident): Review {
  const { value, evidence } = parseFields(content, incident, ["verdict", "finding", "evidence"]);
  const verdict = enumValue(verdicts, value.verdict);
  const finding = enumValue(findings, value.finding);
  if ((verdict === "supported") !== (finding === "evidence_matches")) throw new Error("Inconsistent review");
  return { verdict, finding, evidence };
}

export function boundedProvider(
  id: AgentId,
  incident: Incident,
  completed: boolean,
  beforeModelStart: (start: ModelStart) => void | Promise<void>,
  calls: ModelCall[],
  testProvider?: ModelProvider,
): ModelProvider {
  const transport = withModelProviderOperationDeadline(testProvider ?? createOllamaChatProvider({
    model: MODEL, baseUrl: BASE_URL, format: generationSchema(id, incident),
    timeoutMs: MODEL_TIMEOUT_MS, totalTimeoutMs: MODEL_TIMEOUT_MS,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  }), MODEL_TIMEOUT_MS);
  let reserved = completed;
  return {
    id: providerId(id), supports: ["text"], honorsMaxOutputTokens: true,
    async generate(request) {
      if (reserved || request.agent.id !== id || request.tools.length !== 0) throw new Error("Model start refused");
      reserved = true;
      const start = { agentId: id, incidentId: incident.id, maxOutputTokens: TOKEN_LIMIT };
      await beforeModelStart(start);
      request.signal?.throwIfAborted();
      const startedAt = new Date().toISOString();
      let status: ModelCall["status"] = "failed";
      let usage: ModelUsage | undefined;
      try {
        const response = await transport.generate({ ...request, temperature: 0, maxOutputTokens: TOKEN_LIMIT });
        usage = safeUsage(response.usage);
        status = "invalid";
        const raw = record(response.raw);
        if (response.toolCalls?.length || response.handoff || response.decline || response.truncation ||
            (!testProvider && (raw?.done !== true || (raw.done_reason !== undefined && raw.done_reason !== "stop")))) {
          throw new Error("Unusable model response");
        }
        const value = id === "detective" ? parseDiagnosis(response.content, incident) : parseReview(response.content, incident);
        status = "valid";
        return { content: JSON.stringify(value), ...(usage && { usage }) };
      } catch {
        throw new Error(status === "invalid" ? "Invalid structured model output" : "Model call failed");
      } finally {
        calls.push({ ...start, startedAt, endedAt: new Date().toISOString(), status, ...(usage && { usage }) });
      }
    },
  };
}

function safeUsage(usage: ModelUsage | undefined): ModelUsage | undefined {
  if (!usage) return undefined;
  const counts: ModelUsage = Object.fromEntries(
    (["inputTokens", "outputTokens", "reasoningTokens", "totalTokens"] as const)
      .flatMap(key => {
        const value = usage[key];
        return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : [];
      }),
  );
  return Object.keys(counts).length ? counts : undefined;
}
