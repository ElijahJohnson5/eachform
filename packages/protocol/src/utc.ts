// UTC instants at second precision (`2026-12-03T10:00:00Z`), the time format of the Phase 3
// documents (`common.schema.json#/$defs/utcSeconds`). Mirrors crates/protocol/src/utc.rs: the
// shape must match exactly and the date must exist (no 2026-02-30); leap seconds are not
// representable.

const SHAPE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})Z$/u;

/** Parses `YYYY-MM-DDTHH:MM:SSZ` into Unix seconds, or `undefined` if it is not a real instant. */
export function parseUtcSeconds(text: string): number | undefined {
  const match = SHAPE.exec(text);
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((group) =>
    Number(match[group]),
  );
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined
  ) {
    return undefined;
  }
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return undefined;
  // Date.UTC maps years 0-99 to 1900-1999; setUTCFullYear does not.
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second));
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date.getTime() / 1000;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/** Formats Unix seconds as `YYYY-MM-DDTHH:MM:SSZ` (years 0000-9999), or `undefined`. */
export function formatUtcSeconds(seconds: number): string | undefined {
  if (!Number.isSafeInteger(seconds)) return undefined;
  const date = new Date(seconds * 1000);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(date.getTime()) || year < 0 || year > 9999) return undefined;
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}Z`;
}

/** The current time in Unix seconds. */
export function nowUnixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
