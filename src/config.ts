export type FeedConfig = { path: string; keep: (repo: string) => boolean };
export type Config = { db?: string; feeds: FeedConfig[] };

type RawFeed = { org?: string; received?: boolean; repo?: string; issue_events?: string; path?: string; repos?: string[] };
type RawConfig = { user?: string; db?: string; feeds?: RawFeed[]; exclude?: string[] };

const matchesAny = (globs: string[], repo: string) => globs.some((g) => new Bun.Glob(g).match(repo));

export function parseConfig(text: string, home: string): Config {
  const raw = (Bun.YAML.parse(text) ?? {}) as RawConfig;
  const exclude = raw.exclude ?? [];
  const user = () => {
    if (!raw.user) throw new Error("config: user is required");
    return raw.user;
  };
  const feedPath = (f: RawFeed): string => {
    if (f.org) return `users/${user()}/events/orgs/${f.org}`;
    if (f.received) return `users/${user()}/received_events`;
    if (f.repo) return `repos/${f.repo}/events`;
    if (f.issue_events) return `repos/${f.issue_events}/issues/events`;
    if (f.path) return f.path;
    throw new Error(`config: unknown feed ${JSON.stringify(f)}`);
  };
  return {
    db: raw.db?.replace(/^~(?=\/)/, home),
    feeds: (raw.feeds ?? []).map((f) => ({
      path: feedPath(f),
      keep: (repo) => (!f.repos || matchesAny(f.repos, repo)) && !matchesAny(exclude, repo),
    })),
  };
}

export function renderInitialConfig(user: string, orgs: string[]): string {
  return `user: ${user}

# db: ~/.local/share/github-streamer/events.db

feeds:
${orgs.map((o) => `  - org: ${o}`).join("\n")}
  # - received: true        # watch / follow している repo・人の event
  #   repos: ["owner/*"]    # 省略すると全部
  # - repo: owner/name
  # - issue_events: owner/name  # その repo の PR に付いたレビュー依頼（Events API には出ない）

# exclude:                  # どの feed から来た event でも保存しない
#   - "owner/*"
`;
}
