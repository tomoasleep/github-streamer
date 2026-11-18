import type { Store } from "./store";
import type { GitHubEvent } from "./types";

export type Page = {
  status: 200 | 304;
  etag: string | null;
  pollInterval: number;
  next: string | null;
  events: GitHubEvent[];
};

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
  let page = first;
  let pages = 1;
  let reachedSeen = false;
  while (true) {
    events.push(...page.events);
    if (store.seenInFeed(path, page.events.map((e) => e.id)).size > 0) {
      reachedSeen = true;
      break;
    }
    if (!page.next) break;
    page = await fetcher(page.next, null);
    pages += 1;
  }

  const keep = opts.keep ?? (() => true);
  const inserted = store.insertEvents(path, events.filter((e) => keep(e.repo.name)), polledAt);
  store.markSeen(path, events.map((e) => e.id));
  const gap = hadEvents && !reachedSeen;
  if (gap) store.recordGap({ feed: path, after: feed!.last_polled_at, before: polledAt });
  store.saveFeed({ path, etag: first.etag, poll_interval: first.pollInterval, last_polled_at: polledAt });
  return { status: "updated", inserted, pages, gap };
}
