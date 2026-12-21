import { randomUUID } from 'node:crypto';
import { importPages, UpstreamFetchError } from '../../sample/importer.ts';
import type { FetchPage, Page, PageObservation, Publication } from '../../sample/importer.ts';
import { getIncident } from '../incident.ts';
import type { Fact } from '../incident.ts';

export type { PageObservation } from '../../sample/importer.ts';
export type JobName = 'daily-import' | 'reconcile-import';
export type PublicationState = 'published' | 'prior-unchanged';

interface JobBase {
  readonly job: JobName;
  readonly requestId: string;
  readonly at: string;
  readonly pages: readonly PageObservation[];
}

export type JobRecord = JobBase & (
  | { readonly outcome: 'succeeded'; readonly publication: 'published' }
  | {
    readonly outcome: 'failed';
    readonly publication: 'prior-unchanged';
    readonly frame: 'sample/importer.ts#importPages';
    readonly facts: readonly Fact[];
  } & (
    | { readonly incidentId: 'B01'; readonly family: 'pagination'; readonly code: 'TypeError' }
    | { readonly incidentId: 'B05'; readonly family: 'upstream'; readonly code: 'UpstreamFetchError' }
  )
  | { readonly outcome: 'unclassified'; readonly publication: PublicationState }
);

const frame = 'sample/importer.ts#importPages';
const firstPage: Page = { rows: [{ id: 'row-1' }, { id: 'row-2' }], nextCursor: 'second' };

function twoPages(last: Page): FetchPage {
  return async cursor => {
    if (cursor === null) return firstPage;
    if (cursor === 'second') return last;
    throw new Error('Unexpected synthetic cursor');
  };
}

async function capture(job: JobName, fetchPage: FetchPage): Promise<JobRecord> {
  const requestId = randomUUID();
  const prior = [{ id: 'prior' }];
  const publication: Publication = { rows: prior };
  const pages: PageObservation[] = [];
  const base = (): JobBase => ({ job, requestId, at: new Date().toISOString(), pages });
  try {
    await importPages(fetchPage, publication, page => pages.push(page));
  } catch (error) {
    if (publication.rows === prior) {
      const failure = { ...base(), outcome: 'failed', publication: 'prior-unchanged', frame } as const;
      if (error instanceof UpstreamFetchError && pages.length === 0) {
        return { ...failure, incidentId: 'B05', family: 'upstream', code: 'UpstreamFetchError',
          facts: getIncident('B05').facts.slice(0, 1) };
      }
      if (error instanceof TypeError && pages.length === 2 &&
          pages[0].rowCount === 2 && pages[0].cursor === 'next' &&
          pages[1].rowCount === 1 && pages[1].cursor === 'missing') {
        return { ...failure, incidentId: 'B01', family: 'pagination', code: 'TypeError',
          facts: getIncident('B01').facts };
      }
    }
    return { ...base(), outcome: 'unclassified',
      publication: publication.rows === prior ? 'prior-unchanged' : 'published' };
  }
  return publication.rows === prior
    ? { ...base(), outcome: 'unclassified', publication: 'prior-unchanged' }
    : { ...base(), outcome: 'succeeded', publication: 'published' };
}

async function captureUpstreamPair(): Promise<JobRecord[]> {
  const missing = await capture('daily-import', async () => {
    throw new Error('Synthetic source missing');
  });
  const timeout = await capture('daily-import', async () => {
    throw new DOMException('Synthetic source timed out', 'TimeoutError');
  });
  // The comparison fact requires both independent fetch failures to have been observed.
  if (missing.outcome === 'failed' && missing.incidentId === 'B05' &&
      timeout.outcome === 'failed' && timeout.incidentId === 'B05') {
    return [{ ...missing, facts: getIncident('B05').facts }, { ...timeout, facts: getIncident('B05').facts }];
  }
  return [missing, timeout];
}

const truncated = twoPages({ rows: [{ id: 'row-3' }] });
const healthy = twoPages({ rows: [{ id: 'row-3' }], nextCursor: null });

export async function captureBatch(): Promise<JobRecord[]> {
  return [await capture('daily-import', truncated), await capture('daily-import', truncated),
    await capture('reconcile-import', truncated), ...await captureUpstreamPair(), await capture('daily-import', healthy)];
}

export const rollingPassCount = 7;
export const jobsPerPass = 6;

// This is only the input schedule; investigation eligibility comes from the sentinel.
export function rollingCapturePlan(pass: number) {
  if (!Number.isInteger(pass) || pass < 1 || pass > rollingPassCount) throw new Error('Invalid rolling pass');
  const reconciliation = pass >= 4;
  const upstream = pass >= 6;
  return { reconciliation, upstream, controls: 4 - Number(reconciliation) - 2 * Number(upstream) };
}

export async function captureRollingPass(pass: number): Promise<JobRecord[]> {
  const { reconciliation, upstream, controls } = rollingCapturePlan(pass);
  const records = [await capture('daily-import', truncated), await capture('daily-import', truncated)];
  if (reconciliation) records.push(await capture('reconcile-import', truncated));
  if (upstream) records.push(...await captureUpstreamPair());
  for (let i = 0; i < controls; i++) records.push(await capture('daily-import', healthy));
  return records;
}
