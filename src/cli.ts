#!/usr/bin/env bun
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { parseConfig, renderInitialConfig, type Config } from "./config";
import { createFetcher } from "./github";
import { openStore, type ChangedThread, type StoredEvent } from "./store";
import { syncFeed } from "./sync";
import { parseSince } from "./time";

const USAGE = `usage:
  github-streamer init
      writes the recommended config (every org you belong to) unless the config file already exists
  github-streamer sync [<feed>...] [--force]
      without feeds, syncs the feeds in the config file
      feed: GitHub Events API path, e.g. users/<you>/events/orgs/<org>, users/<you>/received_events, repos/<o>/<r>/events,
            or repos/<o>/<r>/issues/events (stores only review_requested / review_request_removed)
  github-streamer changed --since <2h|1d|ISO8601> [--repo owner/name] [--json]
  github-streamer search [--since ..] [--repo ..] [--number N] [--type T] [--actor A] [--text S] [--limit N] [--json]

--since and cursor:
  --since is compared with the time this tool first saw each event, not with created_at
  (the Events API delivers some events hours or a day late, and created_at of some events is wrong).
  --json output is { cursor, feeds, gaps, threads | events }.
  To poll for updates, save "cursor" from the response and pass it as the next --since.
  Do not use your own clock as the next --since: events written by a sync running while you read would be skipped.
  feeds: when each feed was last synced. gaps: periods whose events may be missing.

options:
  --config <path>  config file (default: $GITHUB_STREAMER_CONFIG or ~/.config/github-streamer/config.yaml)
  --db <path>      sqlite path (default: $GITHUB_STREAMER_DB, db in the config, or ~/.local/share/github-streamer/events.db)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    config: { type: "string" },
    db: { type: "string" },
    force: { type: "boolean" },
    json: { type: "boolean" },
    since: { type: "string" },
    repo: { type: "string" },
    number: { type: "string" },
    type: { type: "string" },
    actor: { type: "string" },
    text: { type: "string" },
    limit: { type: "string" },
  },
});

const [command, ...args] = values.help ? [] : positionals;
const configPath = values.config ?? process.env.GITHUB_STREAMER_CONFIG ?? join(homedir(), ".config/github-streamer/config.yaml");

if (command === "init") {
  if (existsSync(configPath)) {
    console.log(`config already exists: ${configPath}`);
    process.exit(0);
  }
  const user = (await Bun.$`gh api user --jq .login`.text()).trim();
  const orgs = (await Bun.$`gh api user/orgs --paginate --jq .[].login`.text()).split("\n").filter(Boolean);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, renderInitialConfig(user, orgs));
  console.log(`wrote ${configPath}`);
  process.exit(0);
}

const config: Config | null = existsSync(configPath) ? parseConfig(readFileSync(configPath, "utf8"), homedir()) : null;
const configuredPaths = config?.feeds.map((f) => f.path);
const dbPath =
  values.db ?? process.env.GITHUB_STREAMER_DB ?? config?.db ?? join(homedir(), ".local/share/github-streamer/events.db");
mkdirSync(dirname(dbPath), { recursive: true });
const store = openStore(dbPath);
const now = new Date();
const since = values.since ? parseSince(values.since, now) : undefined;

const short = (s: string | null, n: number) => (s ?? "").replace(/\s+/g, " ").slice(0, n);

function syncStatus(from: string | undefined) {
  const gaps = store.gaps({ since: from ?? "0000" }).filter((g) => !configuredPaths || configuredPaths.includes(g.feed));
  return { cursor: store.cursor(configuredPaths), feeds: store.feeds(configuredPaths), gaps };
}

function printStatus(from: string | undefined) {
  const { cursor, feeds, gaps } = syncStatus(from);
  console.error(`next --since: ${cursor}`);
  for (const f of feeds) console.error(`last synced: ${f.last_polled_at} ${f.path}`);
  for (const g of gaps) console.error(`warning: events between ${g.after} and ${g.before} may be missing (${g.feed})`);
}

switch (command) {
  case "sync": {
    const feeds = args.length > 0 ? args.map((path) => ({ path, keep: () => true })) : config?.feeds;
    if (!feeds) throw new Error(`config not found: ${configPath}. Run \`github-streamer init\` first.`);
    const fetcher = await createFetcher();
    for (const { path: feed, keep } of feeds) {
      const r = await syncFeed(store, fetcher, feed, now, { force: values.force, keep });
      console.log(`${feed}\t${r.status}\tinserted=${r.inserted}\tpages=${r.pages}${r.gap ? "\tGAP" : ""}`);
    }
    break;
  }
  case "changed": {
    if (!since) throw new Error("changed requires --since");
    const threads: ChangedThread[] = store.changed({ since, repo: values.repo });
    if (values.json) {
      console.log(JSON.stringify({ ...syncStatus(since), threads }, null, 2));
      break;
    }
    printStatus(since);
    for (const t of threads) {
      console.log(
        [
          t.last_seen_at,
          `${t.repo}#${t.number}`,
          `${t.last_type}:${t.last_action ?? "-"}`,
          `by ${t.actors.join(",")}`,
          `(${t.events})`,
          short(t.title, 60),
          t.url,
          ...(t.review_requested.length ? [`review_requested=${t.review_requested.join(",")}`] : []),
          ...(t.review_request_removed.length ? [`review_request_removed=${t.review_request_removed.join(",")}`] : []),
        ].join("\t"),
      );
    }
    break;
  }
  case "search": {
    const events: StoredEvent[] = store.search({
      since,
      repo: values.repo,
      number: values.number ? Number(values.number) : undefined,
      type: values.type,
      actor: values.actor,
      text: values.text,
      limit: values.limit ? Number(values.limit) : undefined,
    });
    if (values.json) {
      console.log(JSON.stringify({ ...syncStatus(since), events }, null, 2));
      break;
    }
    printStatus(since);
    for (const e of events) {
      console.log(
        [e.first_seen_at, e.created_at, e.number ? `${e.repo}#${e.number}` : e.repo, `${e.type}:${e.action ?? "-"}`, e.reviewer ? `${e.actor} -> ${e.reviewer}` : e.actor, short(e.title, 40), short(e.body, 60), e.url ?? ""].join("\t"),
      );
    }
    break;
  }
  default:
    console.log(USAGE);
    process.exit(command ? 1 : 0);
}
