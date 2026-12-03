import type { Fetcher } from "./sync";
import { fromIssueEvents, isIssueEventsPath, type RawIssueEvent } from "./issue-events";
import type { GitHubEvent } from "./types";

async function resolveToken(): Promise<string> {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  return (await Bun.$`gh auth token`.text()).trim();
}

export async function createFetcher(): Promise<Fetcher> {
  const token = await resolveToken();
  return async (url, etag) => {
    const res = await fetch(url.startsWith("https://") ? url : `https://api.github.com/${url}?per_page=100`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        ...(etag ? { "if-none-match": etag } : {}),
      },
    });
    if (res.status !== 200 && res.status !== 304) {
      throw new Error(`GET ${url} failed: ${res.status} ${await res.text()}`);
    }
    const body = res.status === 200 ? await res.json() : [];
    const { ids, events } = isIssueEventsPath(url)
      ? fromIssueEvents(body as RawIssueEvent[])
      : { ids: (body as GitHubEvent[]).map((e) => e.id), events: body as GitHubEvent[] };
    return {
      status: res.status,
      etag: res.headers.get("etag"),
      pollInterval: Number(res.headers.get("x-poll-interval") ?? 60),
      next: res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null,
      ids,
      events,
    };
  };
}
