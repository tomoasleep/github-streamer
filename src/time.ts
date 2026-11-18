const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseSince(value: string, now: Date): string {
  const relative = value.match(/^(\d+)([mhd])$/);
  const ms = relative ? now.getTime() - Number(relative[1]) * UNITS[relative[2]!]! : Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`invalid --since: ${value}`);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
