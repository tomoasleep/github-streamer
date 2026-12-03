import type { GitHubEvent } from "./types";

const STORED = ["review_requested", "review_request_removed"];

export type RawIssueEvent = {
  id: number;
  event: string;
  created_at: string;
  actor: { login: string };
  issue: { number: number; title: string; repository_url: string };
  requested_reviewer?: { login: string } | null;
  requested_team?: { slug: string } | null;
};

export const isIssueEventsPath = (path: string) => /(^|\/)(repos\/[^/]+\/[^/]+|repositories\/\d+)\/issues\/events(\?|$)/.test(path);

export function fromIssueEvents(raw: RawIssueEvent[]): { ids: string[]; events: GitHubEvent[] } {
  const id = (e: RawIssueEvent) => `issue-event-${e.id}`;
  return {
    ids: raw.map(id),
    events: raw
      .filter((e) => STORED.includes(e.event))
      .map((e) => ({
        id: id(e),
        type: "PullRequestEvent",
        actor: { login: e.actor.login },
        repo: { name: e.issue.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//, "") },
        created_at: e.created_at,
        payload: {
          action: e.event,
          number: e.issue.number,
          pull_request: { number: e.issue.number, title: e.issue.title },
          requested_reviewer: e.requested_reviewer ? { login: e.requested_reviewer.login } : null,
          requested_team: e.requested_team ? { slug: e.requested_team.slug } : null,
        },
      })),
  };
}
