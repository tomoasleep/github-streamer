import { expect, test } from "bun:test";
import { fromIssueEvents, isIssueEventsPath } from "./issue-events";

const raw = (id: number, event: string, extra: Record<string, unknown> = {}) => ({
  id,
  event,
  created_at: "2026-11-19T01:14:20Z",
  actor: { login: "alice" },
  issue: {
    number: 7,
    title: "検索を速くする",
    body: "long body",
    repository_url: "https://api.github.com/repos/acme/webapp",
    pull_request: { url: "https://api.github.com/repos/acme/webapp/pulls/7" },
  },
  ...extra,
});

test("converts review request events to pull request events and keeps ids of every event", () => {
  const page = fromIssueEvents([
    raw(3, "review_requested", { requested_reviewer: { login: "bob" } }),
    raw(2, "review_request_removed", { requested_team: { slug: "reviewers", name: "reviewers" } }),
    raw(1, "mentioned"),
  ]);

  expect(page.ids).toEqual(["issue-event-3", "issue-event-2", "issue-event-1"]);
  expect(page.events).toEqual([
    {
      id: "issue-event-3",
      type: "PullRequestEvent",
      actor: { login: "alice" },
      repo: { name: "acme/webapp" },
      created_at: "2026-11-19T01:14:20Z",
      payload: {
        action: "review_requested",
        number: 7,
        pull_request: { number: 7, title: "検索を速くする" },
        requested_reviewer: { login: "bob" },
        requested_team: null,
      },
    },
    {
      id: "issue-event-2",
      type: "PullRequestEvent",
      actor: { login: "alice" },
      repo: { name: "acme/webapp" },
      created_at: "2026-11-19T01:14:20Z",
      payload: {
        action: "review_request_removed",
        number: 7,
        pull_request: { number: 7, title: "検索を速くする" },
        requested_reviewer: null,
        requested_team: { slug: "reviewers" },
      },
    },
  ]);
});

test("recognizes repository issue events paths", () => {
  expect(isIssueEventsPath("repos/acme/webapp/issues/events")).toBe(true);
  expect(isIssueEventsPath("https://api.github.com/repositories/123/issues/events?per_page=100&page=2")).toBe(true);
  expect(isIssueEventsPath("users/u/events/orgs/acme")).toBe(false);
  expect(isIssueEventsPath("repos/acme/issues/events")).toBe(false);
});
