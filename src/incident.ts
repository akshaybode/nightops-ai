export type IncidentId = "B01" | "B05";
export type EvidenceId = "B01-E1" | "B01-E2" | "B01-E3" | "B05-E1" | "B05-E2";

export interface Fact {
  readonly id: EvidenceId;
  readonly observation: string;
  readonly role?: "impact";
}

export interface Incident {
  readonly id: IncidentId;
  readonly job: string;
  readonly facts: readonly Fact[];
}

const incidents: Record<IncidentId, Incident> = {
  B01: {
    id: "B01",
    job: "synthetic page import",
    facts: [
      { id: "B01-E1", observation: "Page 1 had two rows and a next cursor. Page 2 had one row and no next cursor." },
      { id: "B01-E2", observation: "While processing page 2, the importer raised a TypeError when reading nextCursor as a string." },
      { id: "B01-E3", observation: "The job failed before publishing the batch. The prior batch was unchanged.", role: "impact" },
    ],
  },
  B05: {
    id: "B05",
    job: "synthetic page import",
    facts: [
      { id: "B05-E1", observation: "The first fetch failed with a generic upstream failure. No page was received." },
      { id: "B05-E2", observation: "A missing source and a timeout share this error. No status or timing was recorded." },
    ],
  },
};

export function getIncident(id: unknown): Incident {
  if (id !== "B01" && id !== "B05") throw new Error("Unknown synthetic incident");
  return structuredClone(incidents[id]);
}

export function incidentInput(id: IncidentId): string {
  return JSON.stringify(getIncident(id));
}

export function incidentFromInput(input: unknown): Incident {
  for (const id of ["B01", "B05"] as const) {
    if (input === incidentInput(id)) return getIncident(id);
  }
  throw new Error("Checkpoint does not contain a built-in incident input");
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
