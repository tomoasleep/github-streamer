import { describe, expect, test } from "bun:test";
import { openStore } from "./store";
import type { GitHubEvent } from "./types";

const FEED = "users/u/events/orgs/o";

const issueComment = (id: string, created_at: string, overrides: Partial<GitHubEvent> = {}): GitHubEvent => ({
  id,
  type: "IssueCommentEvent",
  actor: { login: "alice" },
  repo: { name: "acme/webapp" },
  created_at,
  payload: {
    action: "created",
    issue: { number: 10, title: "ログイン画面の不具合", html_url: "https://github.com/acme/webapp/issues/10" },
    comment: { body: "再現手順を追記しました", html_url: "https://github.com/acme/webapp/issues/10#issuecomment-1" },
  },
  ...overrides,
});

const prClosed = (id: string, created_at: string): GitHubEvent => ({
  id,
  type: "PullRequestEvent",
  actor: { login: "bob" },
  repo: { name: "acme/tools" },
  created_at,
  payload: { action: "closed", number: 5, pull_request: { number: 5 } },
});

describe("store", () => {
  test("saves events normalized and ignores duplicates", () => {
    const store = openStore(":memory:");
    expect(store.insertEvents(FEED, [issueComment("1", "2026-11-18T09:00:00Z")], "2026-11-18T09:01:00Z")).toBe(1);
    expect(store.insertEvents(FEED, [issueComment("1", "2026-11-18T09:00:00Z")], "2026-11-18T09:02:00Z")).toBe(0);

    expect(store.search({})).toEqual([
      {
        id: "1",
        type: "IssueCommentEvent",
        action: "created",
        actor: "alice",
        repo: "acme/webapp",
        number: 10,
        title: "ログイン画面の不具合",
        body: "再現手順を追記しました",
        url: "https://github.com/acme/webapp/issues/10#issuecomment-1",
        reviewer: null,
        created_at: "2026-11-18T09:00:00Z",
        first_seen_at: "2026-11-18T09:01:00Z",
      },
    ]);
  });

  test("builds a url for pull request events whose payload lacks one", () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [prClosed("2", "2026-11-18T09:00:00Z")], "2026-11-18T09:01:00Z");
    expect(store.search({})[0]).toMatchObject({ number: 5, url: "https://github.com/acme/tools/pull/5" });
  });

  test("tracks which feed has seen which event", () => {
    const store = openStore(":memory:");
    store.insertEvents("feed-a", [issueComment("1", "2026-11-18T09:00:00Z")], "2026-11-18T09:01:00Z");
    store.insertEvents("feed-b", [issueComment("1", "2026-11-18T09:00:00Z"), issueComment("2", "2026-11-18T09:00:00Z")], "2026-11-18T09:02:00Z");

    expect(store.seenInFeed("feed-a", ["1", "2"])).toEqual(new Set(["1"]));
    expect(store.seenInFeed("feed-b", ["1", "2"])).toEqual(new Set(["1", "2"]));
    expect(store.search({}).find((e) => e.id === "1")?.first_seen_at).toBe("2026-11-18T09:01:00Z");
  });

  test("filters by when events were first seen, not by created_at", () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [issueComment("1", "2026-11-18T08:00:00Z")], "2026-11-18T08:01:00Z");
    store.insertEvents(FEED, [prClosed("2", "2026-11-17T07:00:00Z")], "2026-11-18T09:01:00Z");
    store.insertEvents(FEED, [issueComment("3", "2026-11-18T10:00:00Z", { actor: { login: "carol" } })], "2026-11-18T10:01:00Z");
    const ids = (q: Parameters<typeof store.search>[0]) => store.search(q).map((e) => e.id);

    expect(ids({})).toEqual(["3", "2", "1"]);
    expect(ids({ since: "2026-11-18T09:00:00Z" })).toEqual(["3", "2"]);
    expect(ids({ repo: "acme/tools" })).toEqual(["2"]);
    expect(ids({ repo: "acme/webapp", number: 10 })).toEqual(["3", "1"]);
    expect(ids({ type: "PullRequestEvent" })).toEqual(["2"]);
    expect(ids({ actor: "carol" })).toEqual(["3"]);
    expect(ids({ text: "不具合" })).toEqual(["3", "1"]);
    expect(ids({ limit: 1 })).toEqual(["3"]);
  });

  test("lists threads that saw new events since a time", () => {
    const store = openStore(":memory:");
    store.insertEvents(FEED, [issueComment("1", "2026-11-18T08:00:00Z")], "2026-11-18T08:01:00Z");
    store.insertEvents(
      FEED,
      [
        issueComment("2", "2026-11-18T09:30:00Z", { actor: { login: "carol" } }),
        prClosed("3", "2026-11-17T07:00:00Z"),
        { id: "4", type: "PushEvent", actor: { login: "bob" }, repo: { name: "acme/tools" }, created_at: "2026-11-18T09:40:00Z", payload: {} },
      ],
      "2026-11-18T10:00:00Z",
    );

    expect(store.changed({ since: "2026-11-18T08:30:00Z" })).toEqual([
      {
        repo: "acme/webapp",
        number: 10,
        title: "ログイン画面の不具合",
        url: "https://github.com/acme/webapp/issues/10",
        events: 1,
        last_seen_at: "2026-11-18T10:00:00Z",
        last_type: "IssueCommentEvent",
        last_action: "created",
        last_actor: "carol",
        actors: ["carol"],
        review_requested: [],
        review_request_removed: [],
      },
      {
        repo: "acme/tools",
        number: 5,
        title: null,
        url: "https://github.com/acme/tools/pull/5",
        events: 1,
        last_seen_at: "2026-11-18T10:00:00Z",
        last_type: "PullRequestEvent",
        last_action: "closed",
        last_actor: "bob",
        actors: ["bob"],
        review_requested: [],
        review_request_removed: [],
      },
    ]);
    expect(store.changed({ since: "2026-11-18T08:30:00Z", repo: "acme/tools" }).map((t) => t.number)).toEqual([5]);
  });

  test("attributes pushes to the pull request with the same head branch", () => {
    const store = openStore(":memory:");
    const push = (id: string, ref: string): GitHubEvent => ({
      id,
      type: "PushEvent",
      actor: { login: "bob" },
      repo: { name: "acme/tools" },
      created_at: "2026-11-18T09:00:00Z",
      payload: { ref, head: "abc" },
    });
    store.insertEvents(FEED, [push("1", "refs/heads/feature")], "2026-11-18T08:00:00Z");
    store.insertEvents(
      FEED,
      [
        {
          id: "2",
          type: "PullRequestEvent",
          actor: { login: "bob" },
          repo: { name: "acme/tools" },
          created_at: "2026-11-18T08:30:00Z",
          payload: { action: "opened", number: 5, pull_request: { number: 5, head: { ref: "feature" }, base: { ref: "main" } } },
        },
      ],
      "2026-11-18T08:31:00Z",
    );
    store.insertEvents(FEED, [push("3", "refs/heads/feature"), push("4", "refs/heads/no-pr")], "2026-11-18T09:01:00Z");

    expect(store.changed({ since: "2026-11-18T09:00:00Z" })).toEqual([
      {
        repo: "acme/tools",
        number: 5,
        title: null,
        url: "https://github.com/acme/tools/pull/5",
        events: 1,
        last_seen_at: "2026-11-18T09:01:00Z",
        last_type: "PushEvent",
        last_action: null,
        last_actor: "bob",
        actors: ["bob"],
        review_requested: [],
        review_request_removed: [],
      },
    ]);
    expect(store.search({ repo: "acme/tools", number: 5 }).map((e) => e.id)).toEqual(["3", "2", "1"]);
  });

  test("does not attribute pushes to a pull request already seen merged or closed", () => {
    const store = openStore(":memory:");
    const pr = (id: string, action: string): GitHubEvent => ({
      id,
      type: "PullRequestEvent",
      actor: { login: "bob" },
      repo: { name: "acme/webapp" },
      created_at: "2026-11-17T07:00:00Z",
      payload: { action, number: 9, pull_request: { number: 9, head: { ref: "feature" }, base: { ref: "main" } } },
    });
    store.insertEvents(FEED, [pr("1", "opened")], "2026-11-18T07:00:00Z");
    store.insertEvents(FEED, [pr("2", "merged")], "2026-11-18T08:00:00Z");
    store.insertEvents(
      FEED,
      [{ id: "3", type: "PushEvent", actor: { login: "bob" }, repo: { name: "acme/webapp" }, created_at: "2026-11-18T09:00:00Z", payload: { ref: "refs/heads/feature" } }],
      "2026-11-18T09:01:00Z",
    );

    expect(store.changed({ since: "2026-11-18T09:00:00Z" })).toEqual([]);
  });

  test("shows who was asked for a review and who was removed", () => {
    const store = openStore(":memory:");
    const review = (id: string, action: string, to: { requested_reviewer?: { login: string }; requested_team?: { slug: string } }): GitHubEvent => ({
      id,
      type: "PullRequestEvent",
      actor: { login: "alice" },
      repo: { name: "acme/webapp" },
      created_at: "2026-11-18T09:00:00Z",
      payload: { action, number: 7, pull_request: { number: 7, title: "検索を速くする" }, requested_reviewer: null, requested_team: null, ...to },
    });
    store.insertEvents(FEED, [review("1", "review_requested", { requested_reviewer: { login: "old" } })], "2026-11-18T08:00:00Z");
    store.insertEvents(
      FEED,
      [
        review("2", "review_requested", { requested_team: { slug: "reviewers" } }),
        review("3", "review_request_removed", { requested_team: { slug: "reviewers" } }),
        review("4", "review_requested", { requested_reviewer: { login: "bob" } }),
        review("5", "review_requested", { requested_reviewer: { login: "carol" } }),
        review("6", "review_requested", { requested_reviewer: { login: "bob" } }),
      ],
      "2026-11-18T09:01:00Z",
    );

    expect(store.search({ since: "2026-11-18T09:00:00Z" }).map((e) => [e.id, e.action, e.reviewer])).toEqual([
      ["6", "review_requested", "bob"],
      ["5", "review_requested", "carol"],
      ["4", "review_requested", "bob"],
      ["3", "review_request_removed", "team:reviewers"],
      ["2", "review_requested", "team:reviewers"],
    ]);
    expect(store.changed({ since: "2026-11-18T09:00:00Z" })).toMatchObject([
      {
        number: 7,
        title: "検索を速くする",
        review_requested: ["team:reviewers", "bob", "carol"],
        review_request_removed: ["team:reviewers"],
      },
    ]);
  });

  test("gives the oldest last poll as the cursor for the next query", () => {
    const store = openStore(":memory:");
    expect(store.cursor()).toBeNull();
    store.saveFeed({ path: "a", etag: null, poll_interval: 60, last_polled_at: "2026-11-18T09:05:00Z" });
    store.saveFeed({ path: "b", etag: null, poll_interval: 60, last_polled_at: "2026-11-18T09:00:00Z" });
    expect(store.cursor()).toBe("2026-11-18T09:00:00Z");
    expect(store.cursor(["a"])).toBe("2026-11-18T09:05:00Z");
  });

  test("lists feeds with when they were last polled", () => {
    const store = openStore(":memory:");
    store.saveFeed({ path: "b", etag: null, poll_interval: 60, last_polled_at: "2026-11-18T09:00:00Z" });
    store.saveFeed({ path: "a", etag: null, poll_interval: 60, last_polled_at: "2026-11-18T09:05:00Z" });
    expect(store.feeds()).toEqual([
      { path: "a", last_polled_at: "2026-11-18T09:05:00Z" },
      { path: "b", last_polled_at: "2026-11-18T09:00:00Z" },
    ]);
    expect(store.feeds(["b", "c"])).toEqual([{ path: "b", last_polled_at: "2026-11-18T09:00:00Z" }]);
  });

  test("remembers feed state and gaps", () => {
    const store = openStore(":memory:");
    expect(store.getFeed(FEED)).toBeNull();
    store.saveFeed({ path: FEED, etag: 'W/"a"', poll_interval: 60, last_polled_at: "2026-11-18T09:00:00Z" });
    expect(store.getFeed(FEED)).toEqual({ path: FEED, etag: 'W/"a"', poll_interval: 60, last_polled_at: "2026-11-18T09:00:00Z" });
    store.recordGap({ feed: FEED, after: "2026-11-18T01:00:00Z", before: "2026-11-18T03:00:00Z" });
    expect(store.gaps({ since: "2026-11-18T02:00:00Z" })).toHaveLength(1);
    expect(store.gaps({ since: "2026-11-18T04:00:00Z" })).toHaveLength(0);
  });
});
