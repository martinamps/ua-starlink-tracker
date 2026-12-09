// Alaska prices a mainline number by the types its departures flew. Our own
// polls read only the planes we follow, Alaska's Starlink MAX 8s, so their
// departures said "MAX 8" on numbers that mostly fly other 737s: 64% of the
// typed departures on Alaska's pages against 8% of the fleet. Only departures
// a lookup of the flight chose may price it; a poll's sighting of a Starlink
// plane is a dated fact on the page, not odds. The flown record past the log's
// week counts too, for a month.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import {
  departureLocalDate,
  getSightedAircraft,
  logFlightAssignments,
  logResolvedAssignments,
  pruneAssignmentLog,
} from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import {
  SIGHTED_DAYS,
  carrierPrediction,
  isBandShare,
  starlinkFlown,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, readableText, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Alaska's chart of Dec 1, 2026, at a small scale: MAX 8 2 of 4, -900ER none.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];
const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-2))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 17) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
const SEA_LAX: [string, string] = ["SEA", "LAX"];

function seedRoster(d: Database, type: string, n: number, prefix: string): void {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, 'mainline', 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now);
}

function name(d: Database, tail: string): void {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES ('Boeing 737 MAX 8', 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', 'Starlink', 'AS')`
  ).run(day(-60), tail);
}

const leg = (fn: string, dep: number, pair = SEA_LAX) => ({
  flight_number: fn,
  departure_airport: pair[0],
  arrival_airport: pair[1],
  departure_time: dep,
  arrival_time: dep + 3 * 3600,
});

/** Our own poll of a tail we follow: the flight updater's write. */
const poll = (d: Database, tail: string, fn: string, dep: number, pair = SEA_LAX) =>
  logFlightAssignments(d, "AS", tail, [leg(fn, dep, pair)], now, now, "poll");

/** A traveller's check of the flight: the lookup's write. */
const lookup = (d: Database, tail: string, fn: string, dep: number, pair = SEA_LAX) =>
  logResolvedAssignments(
    d,
    ["AS"],
    fn,
    [
      {
        tail_number: tail,
        origin: pair[0],
        destination: pair[1],
        departure_time: dep,
        arrival_time: dep + 3 * 3600,
      },
    ],
    now
  );

function legacyRow(d: Database, fn: string, tail: string, dep: number): void {
  d.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('AS', ?, ?, 'SEA', 'LAX', ?, NULL, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate("SEA", dep), tail, dep, dep + 3 * 3600, now, now);
}

let db: Database;

beforeAll(async () => {
  db = makeSyntheticDb();
  seedRoster(db, "Boeing 737-800", 2, "50");
  seedRoster(db, "Boeing 737 MAX 8", 4, "80");
  seedRoster(db, "Boeing 737-990ER", 3, "40");
  seedRoster(db, "Boeing 737 MAX 9", 5, "90");
  name(db, "N800AS");
  name(db, "N801AS");

  // AS610: our Starlink MAX 8 every day this week, by our own polls; travellers
  // looked it up twice, 12 and 9 days ago, and found a -900ER both times.
  for (const off of [-3, -2, -1]) poll(db, "N800AS", "AS610", at(off));
  lookup(db, "N400AS", "AS610", at(-12));
  lookup(db, "N401AS", "AS610", at(-9));
  // One lookup past the month: too old to count.
  lookup(db, "N402AS", "AS610", at(-(SIGHTED_DAYS + 5)));

  // AS620: only our polls, so no odds of its own.
  for (const off of [-3, -2, -1]) poll(db, "N801AS", "AS620", at(off, 19));

  // AS630: a lookup found our Starlink MAX 8 on it, and a MAX 9 another day:
  // a lookup picks the flight, so the MAX 8 counts there.
  lookup(db, "N800AS", "AS630", at(-2, 20));
  lookup(db, "N900AS", "AS630", at(-1, 20));

  // AS640: rows from before the mark. One on a tail we follow reads as a
  // poll, one on any other tail as a lookup's.
  legacyRow(db, "AS640", "N801AS", at(-3, 21));
  legacyRow(db, "AS640", "N901AS", at(-2, 21));
  legacyRow(db, "AS640", "N902AS", at(-1, 21));

  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('AS610', 'SEA', 'LAX', 10800, ?, ?, 5)`
  ).run(at(-12), at(-1));

  // Rows past the log's week move to the flown record, mark and all.
  pruneAssignmentLog(db, now);
  await runAlaskaTrackerSync(db, async () => chartHtml());
});

afterAll(() => db.close());

const reader = () => createReaderFactory(db)("AS");
const variants = (fn: string) => [fn];

describe("each stored sighting says who wrote it", () => {
  test("a poll and a lookup are told apart, and a lookup's mark survives a later poll", () => {
    const d = makeSyntheticDb();
    poll(d, "N800AS", "AS1", at(1));
    lookup(d, "N500AS", "AS2", at(1));
    lookup(d, "N801AS", "AS3", at(1));
    poll(d, "N801AS", "AS3", at(1));
    const mark = (fn: string) =>
      (
        d.query("SELECT looked_up FROM flight_assignment_log WHERE flight_number = ?").get(fn) as {
          looked_up: number;
        }
      ).looked_up;
    expect(mark("AS1")).toBe(0);
    expect(mark("AS2")).toBe(1);
    expect(mark("AS3")).toBe(1);
    d.close();
  });

  test("the flight updater's schedule write is a poll", () => {
    const d = makeSyntheticDb();
    name(d, "N800AS");
    updateFlights(d, "N800AS", [{ ...leg("AS19", at(1)) }]);
    const row = d
      .query("SELECT looked_up FROM flight_assignment_log WHERE tail_number = 'N800AS'")
      .get() as { looked_up: number } | null;
    expect(row?.looked_up).toBe(0);
    d.close();
  });

  test("the prune carries the mark into the flown record", () => {
    const rows = db
      .query(
        "SELECT tail_number, looked_up FROM flown_assignments WHERE flight_number = 'AS610' ORDER BY dep_date"
      )
      .all() as Array<{ tail_number: string; looked_up: number }>;
    expect(rows.map((r) => r.looked_up)).toEqual([1, 1, 1]);
  });
});

describe("the sightings read both stored tables, for a month", () => {
  test("newest first, the flown record included, nothing past the month", () => {
    const rows = getSightedAircraft(db, ["AS"], variants("AS610"), day(-SIGHTED_DAYS));
    expect(rows.map((r) => r.tail_number)).toEqual([
      "N800AS",
      "N800AS",
      "N800AS",
      "N401AS",
      "N400AS",
    ]);
    expect(rows.map((r) => r.looked_up)).toEqual([false, false, false, true, true]);
  });

  test("a row from before the mark is a poll on a tail we follow, else a lookup", () => {
    const rows = getSightedAircraft(db, ["AS"], variants("AS640"), day(-SIGHTED_DAYS));
    expect(rows.map((r) => [r.tail_number, r.looked_up])).toEqual([
      ["N902AS", true],
      ["N901AS", true],
      ["N801AS", false],
    ]);
  });
});

describe("only looked-up departures price a number", () => {
  test("our polls of a Starlink MAX 8 don't; the flown record's lookups do", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS610");
    expect(answer.kind).toBe("penetration");
    if (answer.kind !== "penetration") throw new Error("no share");
    // Both counted departures were -900ERs, which Alaska counts none of.
    expect(answer.pen.pct).toBe(0);
    expect(answer.aircraft?.basis).toBe("logged");
    expect(answer.aircraft?.sentence).toContain(
      `both departures looked up since ${formatFactDate(departureLocalDate("SEA", at(-12)))} whose aircraft type we know`
    );
    expect(answer.aircraft?.sentence).not.toContain("MAX 8");
  });

  test("a number only our polls have seen reads the band's share, per Alaska", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS620");
    expect(isBandShare(answer)).toBe(true);
    if (answer.kind !== "penetration" || answer.pen.synthetic) throw new Error("no band share");
    expect(answer.pen.chart?.asOf).toBe(day(-2));
  });

  test("a lookup that found one of our Starlink planes counts it at its type's share", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS630");
    if (answer.kind !== "penetration") throw new Error("no share");
    expect(answer.pen.pct).toBeCloseTo((2 / 4 + 2 / 5) / 2, 6);
  });

  test("the route board's row reads the same departures as the page it links to", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "LAX", { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === "AS610");
    expect(row?.probability).toBe(0);
    expect(row?.odds_label).toBe("None");
    const polled = board.flights.find((f) => f.flight_number === "AS620");
    expect(polled?.fleet_share?.per).toBe("Alaska");
  });
});

describe("a poll's Starlink plane is a dated fact on the page", () => {
  test("the newest flown departure on a plane we held as Starlink", () => {
    expect(starlinkFlown(AIRLINES.AS, reader(), "AS610", { nowMs: now * 1000 })).toEqual({
      tail: "N800AS",
      aircraftType: "Boeing 737 MAX 8",
      flightNumber: "AS610",
      depDate: departureLocalDate("SEA", at(-1)),
    });
    expect(starlinkFlown(AIRLINES.AS, reader(), "AS640")).toBeNull();
  });

  test("the page says it in a line of its own, and the answer leaves it out", async () => {
    const res = await createApp(db).dispatch(
      req("/check-flight/AS610", AS_HOST, { headers: { Accept: "text/html" } })
    );
    expect(res.status).toBe(200);
    const text = readableText(await res.text()).replace(/<[^>]+>/g, "");
    expect(text).toContain(
      `N800AS, a 737 MAX 8 with Starlink, flew AS610 on ${formatFactDate(departureLocalDate("SEA", at(-1)))}.`
    );
    expect(text).not.toContain("MAX 8 is on");
  });

  test("United reads its own checks, never this line", () => {
    const ua = createReaderFactory(db)("UA");
    expect(starlinkFlown(AIRLINES.UA, ua, "UA1")).toBeNull();
  });
});
