import { expect, test } from "bun:test";
import { parseSince } from "./time";

const now = new Date("2026-11-18T10:00:00Z");

test("parses relative durations", () => {
  expect(parseSince("30m", now)).toBe("2026-11-18T09:30:00Z");
  expect(parseSince("2h", now)).toBe("2026-11-18T08:00:00Z");
  expect(parseSince("1d", now)).toBe("2026-11-17T10:00:00Z");
});

test("normalizes absolute times to UTC", () => {
  expect(parseSince("2026-11-18T18:00:00+09:00", now)).toBe("2026-11-18T09:00:00Z");
});

test("rejects unknown formats", () => {
  expect(() => parseSince("yesterday", now)).toThrow("invalid --since: yesterday");
});
