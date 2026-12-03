import type { Store } from "./store";
import type { GitHubEvent } from "./types";

export type Page = {
  status: 200 | 304;
  etag: string | null;
  pollInterval: number;
  next: string | null;
  ids: string[];
  events: GitHubEvent[];
};

const MAX_PAGES = 10;

export type Fetcher = (url: string, etag: string | null) => Promise<Page>;

export type SyncResult = {
  status: "updated" | "not_modified" | "skipped";
  inserted: number;
  pages: number;
  gap: boolean;
};

export async function syncFeed(
  store: Store,
  fetcher: Fetcher,
  path: string,
  now: Date,
  opts: { force?: boolean; keep?: (repo: string) => boolean } = {},
): Promise<SyncResult> {
  const feed = store.getFeed(path);
  const hadEvents = store.hasSeenAny(path);
  if (feed && !opts.force && now.getTime() < Date.parse(feed.last_polled_at) + feed.poll_interval * 1000) {
    return { status: "skipped", inserted: 0, pages: 0, gap: false };
  }

  const first = await fetcher(path, feed?.etag ?? null);
  const polledAt = now.toISOString();
  if (first.status === 304) {
    store.saveFeed({ ...feed!, poll_interval: first.pollInterval, last_polled_at: polledAt });
    return { status: "not_modified", inserted: 0, pages: 1, gap: false };
  }

  const events: GitHubEvent[] = [];
  const ids: string[] = [];
  let page = first;
  let pages = 1;
  let reachedSeen = false;
  while (true) {
    events.push(...page.events);
    ids.push(...page.ids);
    if (store.seenInFeed(path, page.ids).size > 0) {
      reachedSeen = true;
      break;
    }
    if (!page.next || pages >= MAX_PAGES) break;
    page = await fetcher(page.next, null);
    pages += 1;
  }

  const keep = opts.keep ?? (() => true);
  const inserted = store.insertEvents(path, events.filter((e) => keep(e.repo.name)), polledAt);
  store.markSeen(path, ids);
  const gap = hadEvents && !reachedSeen;
  if (gap) store.recordGap({ feed: path, after: feed!.last_polled_at, before: polledAt });
  store.saveFeed({ path, etag: first.etag, poll_interval: first.pollInterval, last_polled_at: polledAt });
  return { status: "updated", inserted, pages, gap };
}
