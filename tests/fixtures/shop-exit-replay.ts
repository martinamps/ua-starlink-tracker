/**
 * The shop-exit replay: each plane of the 8 Dec 2026 new-tail data file put
 * through the code that keeps an exit (noteShopExit) and the rule that counts
 * on it (shopExitSql), at the hour our own lookups first saw the ferry.
 *
 * shop-exit-replay.csv is that file's planes outside its 17 Nov outage batch,
 * plus N32404, the one miss, from a separate check of the file.
 * It keeps no other tracker's dates. `counted_utc` is when our count took the
 * plane under the rules of the day; `exit_departs_utc` is the first sighting
 * unless a later departure is known, since the file records when a ferry was
 * first seen scheduled, not when it left.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { noteShopExit } from "../../src/database/shop-exit";
import { SHOP_EXIT_STANDS_SECS, shopExitSql } from "../../src/database/sql/equipped";
import { makeFreshDb } from "../helpers";

export interface ReplayPlane {
  tail: string;
  type: string;
  listed_utc: string;
  counted_utc: string;
  united_at_exit: string;
  exit_route: string;
  exit_flight: string;
  exit_seen_utc: string;
  exit_departs_utc: string;
  note: string;
}

export interface ReplayResult {
  plane: ReplayPlane;
  listedAt: number | null;
  /** When the count took the plane under the rules of the day. */
  countedAt: number | null;
  /** When the shop-exit rule would have counted it; null if it would not. */
  exitCountAt: number | null;
  /** The earlier of the two. */
  newCountAt: number | null;
  /** When the exit's count ends unless united.com shows Starlink. */
  exitEndsAt: number | null;
}

export function utc(s: string): number {
  return Math.floor(Date.parse(`${s.replace(" ", "T")}:00Z`) / 1000);
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

export function replayPlanes(): ReplayPlane[] {
  const [header, ...rows] = parseCsv(
    readFileSync(join(import.meta.dir, "shop-exit-replay.csv"), "utf8")
  );
  return rows.map(
    (r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])) as unknown as ReplayPlane
  );
}

/** One plane, in a database of its own: its roster row, its listing, the exit as seen. */
export function replayPlane(p: ReplayPlane): ReplayResult {
  const listedAt = p.listed_utc ? utc(p.listed_utc) : null;
  const countedAt = p.counted_utc ? utc(p.counted_utc) : null;
  const db = makeFreshDb();
  try {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
         fleet, starlink_status, sheet_listed_at, airline)
       VALUES (?, ?, 'replay', 1, 1, 'mainline', 'unknown', ?, 'UA')`
    ).run(p.tail, p.type, listedAt);
    if (listedAt !== null) {
      // A listing held against another provider, so only the exit can count it here:
      // the count the rules of the day made is `counted_utc`, taken as it was.
      db.query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
           verified_wifi, airline)
         VALUES (?, 'StrLnk', '100', ?, ?, 'United Airlines', 'mainline', 'Viasat', 'UA')`
      ).run(p.type, p.listed_utc.slice(0, 10), p.tail);
    }
    let exitEndsAt: number | null = null;
    let exitCountAt: number | null = null;
    if (p.exit_route && p.exit_seen_utc) {
      const [from, to] = p.exit_route.split("-");
      const seenAt = utc(p.exit_seen_utc);
      const departs = utc(p.exit_departs_utc || p.exit_seen_utc);
      const kept = noteShopExit(
        db,
        p.tail,
        "UA",
        [
          {
            flight_number: p.exit_flight,
            departure_airport: from,
            arrival_airport: to,
            departure_time: departs,
          },
        ],
        seenAt
      );
      if (kept && listedAt !== null) {
        const at = Math.max(listedAt, seenAt);
        const counts = db
          .query(`SELECT 1 FROM starlink_planes sp WHERE ${shopExitSql("sp", String(at))}`)
          .get();
        if (counts) {
          exitCountAt = at;
          exitEndsAt = departs + SHOP_EXIT_STANDS_SECS;
        }
      }
    }
    const candidates = [countedAt, exitCountAt].filter((t): t is number => t !== null);
    return {
      plane: p,
      listedAt,
      countedAt,
      exitCountAt,
      newCountAt: candidates.length ? Math.min(...candidates) : null,
      exitEndsAt,
    };
  } finally {
    db.close();
  }
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
