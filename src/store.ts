import { Database } from "bun:sqlite";
import type { GitHubEvent } from "./types";

export type StoredEvent = {
  id: string;
  type: string;
  action: string | null;
  actor: string;
  repo: string;
  number: number | null;
  title: string | null;
  body: string | null;
  url: string | null;
  reviewer: string | null;
  created_at: string;
  first_seen_at: string;
};

export type SearchQuery = {
  since?: string;
  repo?: string;
  number?: number;
  type?: string;
  actor?: string;
  text?: string;
  limit?: number;
};

export type ChangedThread = {
  repo: string;
  number: number;
  title: string | null;
  url: string;
  events: number;
  last_seen_at: string;
  last_type: string;
  last_action: string | null;
  last_actor: string;
  actors: string[];
  review_requested: string[];
  review_request_removed: string[];
};

export type FeedState = {
  path: string;
  etag: string | null;
  poll_interval: number;
  last_polled_at: string;
};

export type Gap = { feed: string; after: string; before: string };

const SCHEMA = `
create table if not exists events (
  id text primary key,
  type text not null,
  action text,
  actor text not null,
  repo text not null,
  number integer,
  title text,
  body text,
  url text,
  thread_url text,
  head_ref text,
  created_at text not null,
  first_seen_at text not null,
  payload text not null
);
create index if not exists events_first_seen_at on events(first_seen_at);
create index if not exists events_thread on events(repo, number, first_seen_at);
create index if not exists events_head_ref on events(repo, head_ref);
drop view if exists resolved_events;
create view resolved_events as
select id, type, action, actor, repo, number, title, body,
  coalesce(url, 'https://github.com/' || repo || '/pull/' || number) as url,
  coalesce(thread_url, 'https://github.com/' || repo || '/pull/' || number) as thread_url,
  reviewer, created_at, first_seen_at
from (
  select e.id, e.type, e.action, e.actor, e.repo, e.title, e.body, e.url, e.thread_url, e.created_at, e.first_seen_at,
    coalesce(json_extract(e.payload, '$.requested_reviewer.login'), 'team:' || json_extract(e.payload, '$.requested_team.slug')) as reviewer,
    coalesce(e.number, (
      select p.number from events p
      where e.number is null and p.repo = e.repo and p.head_ref = e.head_ref and p.number is not null
        and not exists (
          select 1 from events c
          where c.repo = p.repo and c.number = p.number and c.type = 'PullRequestEvent'
            and c.action in ('closed', 'merged') and c.first_seen_at <= e.first_seen_at
        )
      order by p.first_seen_at desc limit 1
    )) as number
  from events e
);
create table if not exists feed_events (
  feed text not null,
  id text not null,
  primary key (feed, id)
);
create table if not exists feeds (
  path text primary key,
  etag text,
  poll_interval integer not null,
  last_polled_at text not null
);
create table if not exists gaps (
  feed text not null,
  after text not null,
  before text not null
);
`;

const COLUMNS = "id, type, action, actor, repo, number, title, body, url, created_at, first_seen_at";
const RESOLVED_COLUMNS = "id, type, action, actor, repo, number, title, body, url, reviewer, created_at, first_seen_at";

function threadUrl(repo: string, number: number, payload: Record<string, any>): string {
  const kind = payload.issue && !payload.issue.pull_request ? "issues" : "pull";
  return `https://github.com/${repo}/${kind}/${number}`;
}

function headRef(e: GitHubEvent): string | null {
  if (e.type === "PushEvent") return e.payload.ref?.replace(/^refs\/heads\//, "") ?? null;
  return e.payload.pull_request?.head?.ref ?? null;
}

function normalize(e: GitHubEvent) {
  const p = e.payload;
  const number: number | null = p.issue?.number ?? p.pull_request?.number ?? p.number ?? null;
  const thread = number === null ? null : threadUrl(e.repo.name, number, p);
  return {
    id: e.id,
    type: e.type,
    action: p.action ?? null,
    actor: e.actor.login,
    repo: e.repo.name,
    number,
    title: p.issue?.title ?? p.pull_request?.title ?? null,
    body: p.comment?.body ?? p.review?.body ?? p.issue?.body ?? null,
    url: p.comment?.html_url ?? p.review?.html_url ?? thread,
    thread_url: thread,
    head_ref: headRef(e),
    created_at: e.created_at,
    payload: JSON.stringify(p),
  };
}

export function openStore(path: string) {
  const db = new Database(path, { create: true });
  db.run("pragma journal_mode = wal");
  db.exec(SCHEMA);

  const insert = db.prepare(
    `insert or ignore into events (${COLUMNS}, thread_url, head_ref, payload)
     values ($id, $type, $action, $actor, $repo, $number, $title, $body, $url, $created_at, $first_seen_at, $thread_url, $head_ref, $payload)`,
  );

  const insertFeedEvent = db.prepare("insert or ignore into feed_events (feed, id) values (?, ?)");

  return {
    db,

    insertEvents(feed: string, events: GitHubEvent[], seenAt: string): number {
      return db.transaction(() => {
        let inserted = 0;
        for (const e of events) {
          const n = normalize(e);
          const params = Object.fromEntries(Object.entries({ ...n, first_seen_at: seenAt }).map(([k, v]) => [`$${k}`, v]));
          inserted += insert.run(params as any).changes;
          insertFeedEvent.run(feed, e.id);
        }
        return inserted;
      })();
    },

    hasSeenAny(feed: string): boolean {
      return db.query("select 1 from feed_events where feed = ? limit 1").get(feed) !== null;
    },

    markSeen(feed: string, ids: string[]) {
      db.transaction(() => {
        for (const id of ids) insertFeedEvent.run(feed, id);
      })();
    },

    seenInFeed(feed: string, ids: string[]): Set<string> {
      if (ids.length === 0) return new Set();
      const rows = db
        .query(`select id from feed_events where feed = ? and id in (${ids.map(() => "?").join(",")})`)
        .all(feed, ...ids) as { id: string }[];
      return new Set(rows.map((r) => r.id));
    },

    search(q: SearchQuery): StoredEvent[] {
      const { where, params } = conditions(q);
      if (q.type) {
        where.push("type = ?");
        params.push(q.type);
      }
      if (q.actor) {
        where.push("actor = ?");
        params.push(q.actor);
      }
      if (q.text) {
        where.push("(title like ? or body like ?)");
        params.push(`%${q.text}%`, `%${q.text}%`);
      }
      const sql = `select ${RESOLVED_COLUMNS} from resolved_events ${where.length ? `where ${where.join(" and ")}` : ""}
        order by first_seen_at desc, created_at desc, id desc limit ?`;
      return db.query(sql).all(...params, q.limit ?? 100) as StoredEvent[];
    },

    changed(q: { since: string; repo?: string }): ChangedThread[] {
      const { where, params } = conditions(q);
      where.push("number is not null");
      const rows = db
        .query(
          `select ${RESOLVED_COLUMNS}, thread_url from resolved_events where ${where.join(" and ")} order by first_seen_at desc, created_at desc, id desc`,
        )
        .all(...params) as (StoredEvent & { thread_url: string })[];
      const threads = new Map<string, ChangedThread>();
      for (const r of rows) {
        const key = `${r.repo}#${r.number}`;
        const t = threads.get(key) ?? {
          repo: r.repo,
          number: r.number!,
          title: null,
          url: r.thread_url,
          events: 0,
          last_seen_at: r.first_seen_at,
          last_type: r.type,
          last_action: r.action,
          last_actor: r.actor,
          actors: [],
          review_requested: [],
          review_request_removed: [],
        };
        t.events += 1;
        if (!t.actors.includes(r.actor)) t.actors.push(r.actor);
        if (r.action === "review_requested" || r.action === "review_request_removed") t[r.action].unshift(r.reviewer!);
        threads.set(key, t);
      }
      const title = db.query(
        "select title from events where repo = ? and number = ? and title is not null order by first_seen_at desc, created_at desc limit 1",
      );
      for (const t of threads.values()) {
        const row = title.get(t.repo, t.number) as { title: string } | null;
        t.title = row?.title ?? null;
        t.review_requested = [...new Set(t.review_requested)];
        t.review_request_removed = [...new Set(t.review_request_removed)];
      }
      return [...threads.values()];
    },

    feeds(paths?: string[]): { path: string; last_polled_at: string }[] {
      const rows = db.query("select path, last_polled_at from feeds order by path").all() as { path: string; last_polled_at: string }[];
      return paths ? rows.filter((r) => paths.includes(r.path)) : rows;
    },

    cursor(paths?: string[]): string | null {
      return this.feeds(paths).reduce<string | null>((min, f) => (min === null || f.last_polled_at < min ? f.last_polled_at : min), null);
    },

    getFeed(path: string): FeedState | null {
      return (db.query("select path, etag, poll_interval, last_polled_at from feeds where path = ?").get(path) as FeedState) ?? null;
    },

    saveFeed(f: FeedState) {
      db.query(
        `insert into feeds (path, etag, poll_interval, last_polled_at) values (?, ?, ?, ?)
         on conflict(path) do update set etag = excluded.etag, poll_interval = excluded.poll_interval,
           last_polled_at = excluded.last_polled_at`,
      ).run(f.path, f.etag, f.poll_interval, f.last_polled_at);
    },

    recordGap(g: Gap) {
      db.query("insert into gaps (feed, after, before) values (?, ?, ?)").run(g.feed, g.after, g.before);
    },

    gaps(q: { since: string }): Gap[] {
      return db.query("select feed, after, before from gaps where before >= ? order by after").all(q.since) as Gap[];
    },
  };
}

function conditions(q: { since?: string; repo?: string; number?: number }) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.since) {
    where.push("first_seen_at >= ?");
    params.push(q.since);
  }
  if (q.repo) {
    where.push("repo = ?");
    params.push(q.repo);
  }
  if (q.number !== undefined) {
    where.push("number = ?");
    params.push(q.number);
  }
  return { where, params };
}

export type Store = ReturnType<typeof openStore>;
