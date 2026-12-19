import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { getIncident } from '../incident.ts';
import type { Fact } from '../incident.ts';
import type { JobRecord } from './capture.ts';

type Failure = Extract<JobRecord, { outcome: 'failed' }>;
type Decision =
  | { readonly kind: 'triage' }
  | { readonly kind: 'human-escalation'; readonly reason: string;
      readonly missingFacts: readonly string[]; readonly action: string };

export interface FailureGroup {
  readonly fingerprint: string;
  readonly job: Failure['job'];
  readonly incidentId: Failure['incidentId'];
  readonly frame: Failure['frame'];
  readonly family: Failure['family'];
  readonly code: Failure['code'];
  readonly facts: readonly Fact[];
  readonly requestIds: readonly string[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly occurrences: number;
  readonly suppressed: number;
  readonly editAllowed: false;
  readonly decision: Decision;
}

export interface SentinelResult {
  readonly records: readonly JobRecord[];
  readonly groups: readonly FailureGroup[];
  readonly totals: {
    readonly received: number;
    readonly unique: number;
    readonly healthy: number;
    readonly failed: number;
    readonly replayed: number;
    readonly alerts: number;
    readonly suppressed: number;
  };
}

const MAX_RECORDS = 512;
const MAX_JSON_BYTES = 512 * 1024;
const VERSION = 1;
const REPO = 'nightops-ai';
const FRAME = 'sample/importer.ts#importPages';
const BASE_KEYS = ['job', 'requestId', 'at', 'pages', 'outcome', 'publication'];
const FAILURE_KEYS = [...BASE_KEYS, 'incidentId', 'frame', 'family', 'code', 'facts'];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_UTC = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function invalid(): never {
  throw new Error('Invalid synthetic capture batch');
}

function parseBatch(text: string): unknown {
  if (text.length > MAX_JSON_BYTES || Buffer.byteLength(text) > MAX_JSON_BYTES) invalid();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid(); // Native syntax errors can include excerpts of the input.
  }
  // JSON.parse validates the grammar but silently accepts duplicate keys. Scan its
  // validated source for delimiters and strings; decode keys before comparing them.
  const stack: (Set<string> | null)[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"([ \t\r\n]*:)?|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') {
      stack.push(token === '{' ? new Set<string>() : null);
      if (stack.length > 4) invalid();
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (match[1]) {
      const keys = stack.at(-1);
      const key: string = JSON.parse(token.slice(0, -match[1].length));
      if (!keys || keys.has(key)) invalid();
      keys.add(key);
    }
  }
  return value;
}

function dataField(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function plainObject(value: unknown): object {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  return value;
}

function shape(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = plainObject(value);
  if (Reflect.ownKeys(object).length !== keys.length) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) result[key] = dataField(object, key);
  return result;
}

function array(value: unknown, limit: number): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > limit || Reflect.ownKeys(value).length !== value.length + 1) invalid();
  return Array.from({ length: value.length }, (_, index) => dataField(value, String(index)));
}

function canonicalBase(raw: Record<string, unknown>) {
  const { job, requestId, at } = raw;
  if (job !== 'daily-import' && job !== 'reconcile-import') invalid();
  if (typeof requestId !== 'string' || requestId.length !== 36 || !UUID_V4.test(requestId)) invalid();
  if (typeof at !== 'string' || (at.length !== 24 && at.length !== 27) || !ISO_UTC.test(at)) invalid();
  const time = new Date(at);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== at) invalid();
  return { job, requestId, at } as const;
}

function twoPageObservation(input: unknown, failed: boolean): JobRecord['pages'] {
  const pages = array(input, 2);
  if (pages.length !== 2) invalid();
  const first = shape(pages[0], ['rowCount', 'cursor']);
  const last = shape(pages[1], ['rowCount', 'cursor']);
  if (first.rowCount !== 2 || first.cursor !== 'next' || last.rowCount !== 1 ||
      (last.cursor !== 'missing' && (failed || last.cursor !== 'end'))) invalid();
  return [{ rowCount: 2, cursor: 'next' }, { rowCount: 1, cursor: last.cursor }];
}

function canonicalFacts(input: unknown, incidentId: Failure['incidentId']): readonly Fact[] {
  const expected = getIncident(incidentId).facts;
  const supplied = array(input, expected.length);
  if (supplied.length !== expected.length && !(incidentId === 'B05' && supplied.length === 1)) invalid();
  return expected.slice(0, supplied.length).map((fact, index) => {
    const raw = shape(supplied[index], fact.role ? ['id', 'observation', 'role'] : ['id', 'observation']);
    if (raw.id !== fact.id || raw.observation !== fact.observation || raw.role !== fact.role) invalid();
    return fact;
  });
}

function canonicalRecord(input: unknown): JobRecord {
  const outcome = dataField(plainObject(input), 'outcome');
  if (outcome === 'unclassified') throw new Error('Unclassified synthetic capture blocks the batch');
  if (outcome === 'succeeded') {
    const raw = shape(input, BASE_KEYS);
    if (raw.publication !== 'published') invalid();
    return { ...canonicalBase(raw), outcome, publication: 'published', pages: twoPageObservation(raw.pages, false) };
  }
  if (outcome !== 'failed') invalid();
  const raw = shape(input, FAILURE_KEYS);
  if (raw.publication !== 'prior-unchanged' || raw.frame !== FRAME) invalid();
  const base = { ...canonicalBase(raw), outcome, publication: 'prior-unchanged', frame: FRAME } as const;
  if (raw.incidentId === 'B01' && raw.family === 'pagination' && raw.code === 'TypeError') {
    return { ...base, incidentId: 'B01', family: 'pagination', code: 'TypeError',
      pages: twoPageObservation(raw.pages, true), facts: canonicalFacts(raw.facts, 'B01') };
  }
  if (raw.incidentId === 'B05' && raw.family === 'upstream' && raw.code === 'UpstreamFetchError') {
    array(raw.pages, 0);
    return { ...base, incidentId: 'B05', family: 'upstream', code: 'UpstreamFetchError',
      pages: [], facts: canonicalFacts(raw.facts, 'B05') };
  }
  return invalid();
}

function fingerprint(record: Failure): string {
  return createHash('sha256').update(JSON.stringify([VERSION, REPO, record.job, record.frame,
    record.family, record.code])).digest('hex');
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function describeGroup(key: string, occurrences: readonly Failure[]): FailureGroup {
  const first = occurrences[0];
  const last = occurrences[occurrences.length - 1];
  const facts = occurrences.reduce((best, item) => item.facts.length > best.length ? item.facts : best, first.facts);
  return {
    fingerprint: key, job: first.job, incidentId: first.incidentId, frame: first.frame,
    family: first.family, code: first.code, facts,
    requestIds: occurrences.map(item => item.requestId), firstSeen: first.at, lastSeen: last.at,
    occurrences: occurrences.length, suppressed: occurrences.length - 1, editAllowed: false,
    decision: first.incidentId === 'B05'
      ? { kind: 'human-escalation', reason: 'The generic upstream failure does not identify the cause.',
        missingFacts: ['Source availability or upstream status for the failing request',
          'Fetch elapsed time and timeout deadline for the failing request'],
        action: 'Ask the source owner to verify availability and collect sanitized status and timing before reassessing.' }
      : { kind: 'triage' },
  };
}

/** Validate captureBatch() records or their JSON array encoding and group within this batch.
 * Returns one alert per failure group; exact request replays do not count as suppressed failures.
 * Throws without returning partial results. Cross-batch alert state belongs to the caller.
 */
export function groupBatch(input: unknown): SentinelResult {
  const items = array(typeof input === 'string' ? parseBatch(input) : input, MAX_RECORDS);
  const byId = new Map<string, JobRecord>();
  let replayed = 0;
  for (const item of items) {
    const record = canonicalRecord(item);
    const prior = byId.get(record.requestId);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(record)) throw new Error('Conflicting synthetic capture request ID');
      replayed++;
    } else {
      byId.set(record.requestId, record);
    }
  }
  const records = [...byId.values()].sort((a, b) =>
    new Date(a.at).getTime() - new Date(b.at).getTime() || compare(a.requestId, b.requestId));
  const byFingerprint = new Map<string, Failure[]>();
  let healthy = 0;
  for (const record of records) {
    if (record.outcome !== 'failed') {
      healthy++;
      continue;
    }
    const key = fingerprint(record);
    const group = byFingerprint.get(key);
    if (group) group.push(record);
    else byFingerprint.set(key, [record]);
  }
  const groups = [...byFingerprint].map(([key, occurrences]) => describeGroup(key, occurrences));
  const failed = records.length - healthy;
  return { records, groups, totals: { received: items.length, unique: records.length, healthy, failed,
    replayed, alerts: groups.length, suppressed: failed - groups.length } };
}
