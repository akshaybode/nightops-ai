export interface Row {
  readonly id: string;
}

export interface Page {
  readonly rows: readonly Row[];
  readonly nextCursor?: string | null;
}

export type FetchPage = (cursor: string | null) => Promise<Page | null>;

export interface Publication {
  rows: readonly Row[];
}

export interface PageObservation {
  readonly rowCount: number;
  readonly cursor: 'next' | 'end' | 'missing';
}

export const MAX_PAGES = 32;

export class UpstreamFetchError extends Error {
  constructor() {
    super('Upstream fetch failed');
    this.name = 'UpstreamFetchError';
  }
}

export async function importPages(
  fetchPage: FetchPage,
  publication: Publication,
  observePage?: (page: PageObservation) => void,
): Promise<void> {
  const staged: Row[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let i = 0; i < MAX_PAGES; i++) {
    let page: Page | null;
    try {
      page = await fetchPage(cursor);
    } catch {
      throw new UpstreamFetchError();
    }

    if (page === null) {
      publication.rows = staged;
      return;
    }

    observePage?.({
      rowCount: page.rows.length,
      cursor: page.nextCursor === null ? 'end' : page.nextCursor === undefined ? 'missing' : 'next',
    });
    for (const { id } of page.rows) staged.push({ id });

    if (page.nextCursor === null || page.nextCursor === undefined) {
      publication.rows = staged;
      return;
    }
    const next = page.nextCursor!;
    if (next.length === 0) throw new Error('Pagination cursor is empty');
    if (seen.has(next)) throw new Error('Pagination cursor repeated');
    seen.add(next);
    cursor = next;
  }

  throw new Error('Pagination page limit reached');
}
