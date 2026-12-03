import { describe, expect, test } from "bun:test";
import { parseConfig, renderInitialConfig } from "./config";

describe("parseConfig", () => {
  test("resolves feed shorthands to Events API paths", () => {
    const config = parseConfig(
      `
user: octocat
feeds:
  - org: acme
  - received: true
    repos: ["example-oss/*"]
  - repo: rails/rails
  - path: users/octocat/events
  - issue_events: rails/rails
exclude: ["noisy-org/*"]
`,
      "/home/me",
    );

    expect(config.feeds.map((f) => f.path)).toEqual([
      "users/octocat/events/orgs/acme",
      "users/octocat/received_events",
      "repos/rails/rails/events",
      "users/octocat/events",
      "repos/rails/rails/issues/events",
    ]);
    expect(config.db).toBeUndefined();
  });

  test("keeps events by per-feed repos and global exclude", () => {
    const config = parseConfig(
      `
user: u
feeds:
  - org: acme
  - received: true
    repos: ["example-oss/*", "rails/rails"]
exclude: ["acme/secret-*"]
`,
      "/home/me",
    );
    const [org, received] = config.feeds;

    expect(org!.keep("acme/webapp")).toBe(true);
    expect(org!.keep("acme/secret-repo")).toBe(false);
    expect(received!.keep("example-oss/lib")).toBe(true);
    expect(received!.keep("rails/rails")).toBe(true);
    expect(received!.keep("noisy-org/repo")).toBe(false);
  });

  test("expands ~ in the db path", () => {
    expect(parseConfig("user: u\nfeeds: []\ndb: ~/data/events.db\n", "/home/me").db).toBe("/home/me/data/events.db");
  });

  test("requires user when a feed needs it", () => {
    expect(() => parseConfig("feeds:\n  - org: acme\n", "/home/me")).toThrow("config: user is required");
  });

  test("rejects unknown feed entries", () => {
    expect(() => parseConfig("user: u\nfeeds:\n  - foo: bar\n", "/home/me")).toThrow('config: unknown feed {"foo":"bar"}');
  });
});

test("renderInitialConfig lists the user's orgs as feeds and parses back", () => {
  const text = renderInitialConfig("octocat", ["acme", "acme-labs"]);
  expect(parseConfig(text, "/home/me").feeds.map((f) => f.path)).toEqual([
    "users/octocat/events/orgs/acme",
    "users/octocat/events/orgs/acme-labs",
  ]);
});
