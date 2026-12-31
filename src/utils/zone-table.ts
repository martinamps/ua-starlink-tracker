/**
 * How far a time zone is from UTC, read from the operating system's table.
 *
 * Bun carries a table of its own, fixed on the day it was built. On 1 Nov 2026
 * British Columbia, Alberta and Manitoba kept summer time for good; Bun 1.4.5's
 * table (2026a) didn't know, and every time we printed there was an hour early
 * until late December. The image's Debian already held the new rules, and keeps
 * getting them: the Dockerfile asks for its newest `tzdata` on each deploy that
 * changes a file, so the next change of the rules needs a new commit deployed,
 * and no edit here.
 *
 * Server only: a browser has just its own table (components/ui/format.ts).
 * Files are TZif, RFC 9636.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ZONEINFO_DIR = process.env.TZDIR || "/usr/share/zoneinfo";

interface Zone {
  /** Instants the offset changes, ascending, and the offset from each on. */
  at: number[];
  offsets: number[];
  before: number;
  /** The rules go on past the last instant listed ("PST8PDT,M3.2.0,M11.1.0"). */
  openEnded: boolean;
}

const HEADER_BYTES = 44;

function parseZone(file: Buffer): Zone | null {
  const counts = (at: number) => {
    if (file.toString("latin1", at, at + 4) !== "TZif") throw new Error("not a TZif file");
    const [utc, wall, leaps, changes, types, chars] = [20, 24, 28, 32, 36, 40].map((o) =>
      file.readUInt32BE(at + o)
    );
    return { utc, wall, leaps, changes, types, chars };
  };
  // Version 1 stops at 32-bit seconds; the 64-bit block follows it.
  if (file[4] < 0x32) return null;
  const v1 = counts(0);
  const second =
    HEADER_BYTES + v1.changes * 5 + v1.types * 6 + v1.chars + v1.leaps * 8 + v1.wall + v1.utc;
  const n = counts(second);
  const times = second + HEADER_BYTES;
  const indexes = times + n.changes * 8;
  const types = indexes + n.changes;
  const footer = types + n.types * 6 + n.chars + n.leaps * 12 + n.wall + n.utc;
  const offsetOf = (type: number) => file.readInt32BE(types + type * 6);
  const each = Array.from({ length: n.changes }, (_, i) => i);
  return {
    at: each.map((i) => Number(file.readBigInt64BE(times + i * 8))),
    offsets: each.map((i) => offsetOf(file[indexes + i])),
    before: offsetOf(0),
    openEnded: file.toString("latin1", footer).includes(","),
  };
}

/**
 * A reader over one directory of zone files: seconds east of UTC at an
 * instant, or null where the files don't say (no file, or one whose rules run
 * on past its list).
 */
export function zoneTable(dir: string): (zone: string, epochSec: number) => number | null {
  const zones = new Map<string, Zone | null>();
  const load = (zone: string): Zone | null => {
    if (!/^[\w+-]+(\/[\w+-]+)*$/.test(zone)) return null;
    try {
      return parseZone(readFileSync(join(dir, zone)));
    } catch {
      return null;
    }
  };
  return (name, epochSec) => {
    let zone = zones.get(name);
    if (zone === undefined) {
      zone = load(name);
      zones.set(name, zone);
    }
    if (!zone) return null;
    let lo = 0;
    let hi = zone.at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (zone.at[mid] <= epochSec) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return zone.before;
    return lo === zone.at.length && zone.openEnded ? null : zone.offsets[lo - 1];
  };
}

/** The table's release ("2026f"), or null when this machine has none. */
export function zoneTableRelease(dir = ZONEINFO_DIR): string | null {
  try {
    const head = readFileSync(join(dir, "tzdata.zi"), "latin1").slice(0, 40);
    return head.match(/^# version (\d{4}[a-z]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

const systemOffset = zoneTable(ZONEINFO_DIR);

const wallFormats = new Map<string, Intl.DateTimeFormat>();

/** The offset by Bun's own table, for a machine without one (Windows). */
function builtInOffset(zone: string, epochSec: number): number {
  let format = wallFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    wallFormats.set(zone, format);
  }
  const parts = format.formatToParts(new Date(epochSec * 1000));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  return wall / 1000 - Math.floor(epochSec);
}

/** Seconds east of UTC in a zone at an instant. */
export function zoneOffsetSec(zone: string, epochSec: number): number {
  return systemOffset(zone, epochSec) ?? builtInOffset(zone, epochSec);
}
