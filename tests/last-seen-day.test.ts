/**
 * The day in "last seen Dec 31, 2026", in a flight page's list of routes. The
 * hour we last read a schedule was given its UTC day: from late afternoon in
 * the United States that is tomorrow, and on New Year's Eve next year.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { shortDate } from "../src/components/ui/format";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { airportLocalDate, airportTimezone } from "../src/utils/airport-tz";
import { addFleet, addPlane, bodyOf, makeFreshDb, readableText, sectionOf } from "./helpers";

type Pair = [from: string, to: string];

const HOUR = 3600;
const DAY = 24 * HOUR;
const sec = (iso: string) => Date.parse(iso) / 1000;

const PAIRS: Record<string, Pair> = {
  UA740: ["SFO", "EWR"],
  UA741: ["EWR", "SFO"],
  UA742: ["HNL", "GUM"],
  UA743: ["GUM", "HNL"],
  UA744: ["MAJ", "HNL"],
  UA745: ["SYD", "LAX"],
  UA746: ["ZZZ", "DEN"],
};
/** UA154's case: the page reads four from the cache and adds the last two. */
const ISLANDS: Pair[] = [
  ["TKK", "GUM"],
  ["PNI", "TKK"],
  ["KSA", "PNI"],
  ["KWA", "KSA"],
  ["MAJ", "KWA"],
  ["HNL", "MAJ"],
];

let db: Database | null = null;

function cached(fn: string, [from, to]: Pair, seen: number, times = 20) {
  db?.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 18000, ?, ?, ?)`
  ).run(fn, from, to, seen - 90 * DAY, seen, times);
}

function flown(fn: string, [from, to]: Pair, departure: number) {
  db?.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, 'N111UA', 1, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(from, departure),
    from,
    to,
    departure,
    departure + 5 * HOUR,
    departure - DAY,
    departure
  );
}

/** The site at `iso`, every schedule read `ago` seconds before. */
function openAt(iso: string, ago = HOUR / 2) {
  const now = sec(iso);
  setSystemTime(new Date(now * 1000));
  db?.close();
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737 MAX 8" });
  addFleet(db, "N111UA", "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
    aircraftType: "Boeing 737 MAX 8",
  });
  for (const [fn, pair] of Object.entries(PAIRS)) cached(fn, pair, now - ago);
  ISLANDS.forEach((pair, i) => {
    for (const d of [4, 5, 6]) flown("UA747", pair, now - d * DAY + i * HOUR);
    cached("UA747", pair, now - ago, 60 - i);
  });
  // UA748: silent for months. The airline's newest record is UA749's.
  cached("UA748", ["SFO", "EWR"], sec("2026-08-04T03:00:00Z"));
  cached("UA748", ["EWR", "SFO"], sec("2026-08-02T15:00:00Z"));
  flown("UA749", ["DEN", "ORD"], now - 3 * HOUR);
  const app = createApp(db);
  return async (fn: string) => {
    const { status, text } = await bodyOf(app, `/check-flight/${fn}`, SITES.united.canonicalHost);
    expect(status, fn).toBe(200);
    const list = sectionOf(readableText(text.replace(/<!-- -->/g, "")), `Routes ${fn} flies`);
    const [above, ...rows] = list.split("<li");
    const day = (s: string) => s.match(/last seen (\w{3} \d+, \d{4})/i)?.[1] ?? null;
    return {
      above: day(above),
      rows: Object.fromEntries(rows.map((li) => [li.match(/([A-Z]{3}) → /)?.[1] ?? "", day(li)])),
    };
  };
}

beforeAll(() => setAssignmentFetcher(async () => []));
afterEach(() => setSystemTime());
afterAll(() => {
  setAssignmentFetcher(null);
  db?.close();
});

describe("a schedule read on an evening in the United States", () => {
  for (const [when, iso, today, tomorrow] of [
    ["04:00 UTC", "2026-12-29T04:00:00Z", "Dec 28, 2026", "Dec 29, 2026"],
    ["New Year's Eve", "2027-01-01T04:00:00Z", "Dec 31, 2026", "Jan 1, 2027"],
  ])
    test(`${when}: today at the airport it leaves, not tomorrow`, async () => {
      const read = openAt(iso);
      expect((await read("UA740")).rows).toEqual({ SFO: today });
      expect((await read("UA741")).rows).toEqual({ EWR: today });
      expect((await read("UA742")).rows).toEqual({ HNL: today });
      // Over the date line it is the 29th, or the 1st, by both clocks.
      for (const fn of ["UA743", "UA744", "UA745"])
        expect((await read(fn)).rows, fn).toEqual({ [PAIRS[fn][0]]: tomorrow });
      // The rows the page adds to the first four say the same as those.
      expect((await read("UA747")).rows).toEqual({
        ...Object.fromEntries(ISLANDS.map(([from]) => [from, tomorrow])),
        HNL: today,
      });
    });
});

test("over the date line, where tomorrow has begun and the UTC day has not ended", async () => {
  const read = openAt("2026-12-31T14:00:00Z");
  for (const fn of ["UA743", "UA744", "UA745"])
    expect(Object.values((await read(fn)).rows), fn).toEqual(["Dec 31, 2026"]);
  expect(new Set(Object.values((await read("UA747")).rows))).toEqual(new Set(["Dec 31, 2026"]));
});

test("an airport whose zone we don't know has the UTC day", async () => {
  expect(airportTimezone("ZZZ")).toBeUndefined();
  const read = openAt("2027-01-01T04:00:00Z");
  expect((await read("UA746")).rows).toEqual({ ZZZ: "Jan 1, 2027" });
});

test("no hour of New Year's Eve or New Year's Day names a day the airport hasn't reached", async () => {
  for (let hour = 0; hour < 48; hour += 3) {
    const iso = new Date(Date.UTC(2026, 11, 31, hour)).toISOString();
    const read = openAt(iso, 60);
    for (const fn of ["UA740", "UA741", "UA742", "UA743", "UA744", "UA745", "UA747"])
      for (const [from, day] of Object.entries((await read(fn)).rows)) {
        const today = airportLocalDate(from, sec(iso)) ?? "";
        expect(Date.parse(`${day} UTC`), `${iso} ${fn} ${from}`).toBeLessThanOrEqual(
          Date.parse(today)
        );
      }
  }
});

test("a number long silent: the line above the list has the newest day in it", async () => {
  const { above, rows } = await openAt("2026-12-29T04:00:00Z")("UA748");
  expect(rows).toEqual({ SFO: "Aug 3, 2026", EWR: "Aug 2, 2026" });
  expect(above).toBe(shortDate("2026-08-03"));
});
