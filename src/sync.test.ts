import { describe, expect, test } from "bun:test";
import { openStore } from "./store";
import { syncFeed, type Fetcher, type Page } from "./sync";
import type { GitHubEvent } from "./types";

const FEED = "users/u/events/orgs/o";

const ev = (id: string, created_at = "2026-11-18T09:00:00Z"): GitHubEvent => ({
  id,
  type: "IssuesEvent",
  actor: { login: "alice" },
  repo: { name: "o/r" },
  created_at,
  payload: { action: "opened", issue: { number: Number(id), title: `issue ${id}` } },
});

function fakeGitHub(pages: Record<string, Page>) {
  const calls: { url: string; etag: string | null }[] = [];
  const fetcher: Fetcher = async (url, etag) => {
    calls.push({ url, etag });
    return pages[url]!;
  };
  return { fetcher, calls };
}

const page = (events: GitHubEvent[], next: string | null = null, etag = 'W/"1"', ids = events.map((e) => e.id)): Page => ({
  status: 200,
  etag,
  pollInterval: 60,
  next,
  ids,
  events,
});

const polled = (at: string) => ({ path: FEED, etag: 'W/"1"', poll_interval: 60, last_polled_at: at });

describe("syncFeed", () => {
  test("first sync walks every page and stores events", async () => {
    const store = openStore(":memory:");
    const { fetcher, calls } = fakeGitHub({
      [FEED]: page([ev("3"), ev("2")], "p2"),
      p2: page([ev("1")]),
    });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 3, pages: 2, gap: false });
    expect(calls).toEqual([
      { url: FEED, etag: null },
      { url: "p2", etag: null },
    ]);
    expect(store.getFeed(FEED)).toEqual(polled("2026-11-18T09:01:00.000Z"));
    expect(store.gaps({ since: "2000-01-01T00:00:00Z" })).toEqual([]);
  });

  test("sends the etag and does nothing on 304", async () => {
    const store = openStore(":memory:");
    store.saveFeed(polled("2026-11-18T09:00:00.000Z"));
    const { fetcher, calls } = fakeGitHub({
      [FEED]: { status: 304, etag: 'W/"1"', pollInterval: 60, next: null, ids: [], events: [] },
    });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:02:00Z"));

    expect(result).toEqual({ status: "not_modified", inserted: 0, pages: 1, gap: false });
    expect(calls).toEqual([{ url: FEED, etag: 'W/"1"' }]);
    expect(store.getFeed(FEED)?.last_polled_at).toBe("2026-11-18T09:02:00.000Z");
  });

  test("stops paging once it reaches an event this feed has already seen", async () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [ev("2")], "2026-11-18T08:01:00Z");
    store.saveFeed(polled("2026-11-18T08:01:00.000Z"));
    const { fetcher, calls } = fakeGitHub({
      [FEED]: page([ev("3"), ev("2")], "p2", 'W/"2"'),
    });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 1, pages: 1, gap: false });
    expect(calls.map((c) => c.url)).toEqual([FEED]);
    expect(store.getFeed(FEED)?.etag).toBe('W/"2"');
  });

  test("keeps paging past events that only another feed has seen", async () => {
    const store = openStore(":memory:");
    store.insertEvents("other-feed", [ev("3")], "2026-11-18T08:59:00Z");
    store.insertEvents(FEED, [ev("1")], "2026-11-18T08:01:00Z");
    store.saveFeed(polled("2026-11-18T08:01:00.000Z"));
    const { fetcher, calls } = fakeGitHub({
      [FEED]: page([ev("3")], "p2"),
      p2: page([ev("2"), ev("1")], "p3"),
    });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 1, pages: 2, gap: false });
    expect(calls.map((c) => c.url)).toEqual([FEED, "p2"]);
  });

  test("does not record a gap for a feed that has never had events", async () => {
    const store = openStore(":memory:");
    store.saveFeed(polled("2026-11-18T01:00:00.000Z"));
    const { fetcher } = fakeGitHub({ [FEED]: page([ev("9")]) });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 1, pages: 1, gap: false });
  });

  test("records a gap when the last page is reached without a seen event", async () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [ev("1")], "2026-11-18T01:00:00Z");
    store.saveFeed(polled("2026-11-18T01:00:00.000Z"));
    const { fetcher } = fakeGitHub({
      [FEED]: page([ev("9")], "p2"),
      p2: page([ev("8")]),
    });

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 2, pages: 2, gap: true });
    expect(store.gaps({ since: "2000-01-01T00:00:00Z" })).toEqual([
      { feed: FEED, after: "2026-11-18T01:00:00.000Z", before: "2026-11-18T09:01:00.000Z" },
    ]);
  });

  test("stores only kept events but counts excluded ones as seen", async () => {
    const store = openStore(":memory:");
    const other = (id: string): GitHubEvent => ({ ...ev(id), repo: { name: "other/r" } });
    const first = fakeGitHub({ [FEED]: page([ev("2"), other("1")]) });

    expect(
      await syncFeed(store, first.fetcher, FEED, new Date("2026-11-18T09:01:00Z"), { keep: (repo) => repo === "o/r" }),
    ).toEqual({ status: "updated", inserted: 1, pages: 1, gap: false });
    expect(store.search({}).map((e) => e.id)).toEqual(["2"]);

    const second = fakeGitHub({ [FEED]: page([other("4"), other("3")], "p2", 'W/"2"'), p2: page([ev("2")]) });
    const result = await syncFeed(store, second.fetcher, FEED, new Date("2026-11-18T09:03:00Z"), { keep: (repo) => repo === "o/r" });
    expect(result).toEqual({ status: "updated", inserted: 0, pages: 2, gap: false });

    const third = fakeGitHub({ [FEED]: page([other("5"), other("4")], "p2", 'W/"3"') });
    expect(
      await syncFeed(store, third.fetcher, FEED, new Date("2026-11-18T09:05:00Z"), { keep: (repo) => repo === "o/r" }),
    ).toEqual({ status: "updated", inserted: 0, pages: 1, gap: false });
  });

  test("uses ids of events the fetcher does not ask to store to find where it left off", async () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [ev("1")], "2026-11-18T01:00:00Z");
    store.saveFeed(polled("2026-11-18T01:00:00.000Z"));
    const first = fakeGitHub({ [FEED]: page([ev("3")], "p2", 'W/"2"', ["3", "2"]), p2: page([ev("1")]) });
    expect(await syncFeed(store, first.fetcher, FEED, new Date("2026-11-18T09:01:00Z"))).toMatchObject({ inserted: 1, pages: 2, gap: false });

    const second = fakeGitHub({ [FEED]: page([], "p2", 'W/"3"', ["4", "2"]) });
    expect(await syncFeed(store, second.fetcher, FEED, new Date("2026-11-18T09:03:00Z"))).toMatchObject({ pages: 1, gap: false });
  });

  test("stops after 10 pages and records a gap", async () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [ev("1")], "2026-11-18T01:00:00Z");
    store.saveFeed(polled("2026-11-18T01:00:00.000Z"));
    const pages = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [i === 0 ? FEED : `p${i + 1}`, page([ev(String(100 + i))], `p${i + 2}`)]),
    );
    const { fetcher, calls } = fakeGitHub(pages);

    const result = await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:01:00Z"));

    expect(result).toEqual({ status: "updated", inserted: 10, pages: 10, gap: true });
    expect(calls).toHaveLength(10);
  });

  test("skips polling within the poll interval unless forced", async () => {
    const store = openStore(":memory:");
    store.saveFeed(polled("2026-11-18T09:00:00.000Z"));
    const { fetcher, calls } = fakeGitHub({ [FEED]: page([]) });

    expect(await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:00:30Z"))).toEqual({
      status: "skipped",
      inserted: 0,
      pages: 0,
      gap: false,
    });
    expect(calls).toEqual([]);

    await syncFeed(store, fetcher, FEED, new Date("2026-11-18T09:00:30Z"), { force: true });
    expect(calls).toHaveLength(1);
  });
});
