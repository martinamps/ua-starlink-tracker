// Alaska prices a mainline number by the aircraft its departures flew. Our
// polls of the planes we list follow Alaska's Starlink MAX 8s, so they say
// nothing of the other types a number flies: before the mark, their departures
// made 64% of the typed ones on Alaska's pages against 8% of the fleet. But
// they record every flight those planes fly, so the departures they flew count
// as Starlink ones, a floor under the odds. The types of the rest come from
// departures picked without regard to the plane: a lookup's, and since the
// roster lap (10 Dec 2026) its polls of every mainline plane we don't list.
// The flown record past the log's week counts too, for a month.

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

// The shared store reaches past the month (AS610's oldest lookup), so the
// window is the whole month.
const flownShare = (k: number) => k / (SIGHTED_DAYS + 1);
// Alaska's mainline at this chart: MAX 8 2 and MAX 9 2 connected, of 14. The
// departures of the two MAX 8s we name are counted on their own, so the rest
// is priced among the 12 aircraft we don't name: the MAX 9s' 2.
const UNNAMED_BAND = 2 / 12;

describe("Starlink departures are a floor; our polls of listed planes never price the rest", () => {
  test("our polls of a Starlink MAX 8 count; the flown record's lookups price the rest", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS610");
    expect(answer.kind).toBe("penetration");
    if (answer.kind !== "penetration") throw new Error("no share");
    // Both looked-up departures were -900ERs, which Alaska counts none of.
    expect(answer.pen.pct).toBeCloseTo(flownShare(3), 6);
    expect(answer.aircraft?.basis).toBe("logged");
    const said = answer.aircraft?.sentence ?? "";
    expect(said).toContain(
      `Planes that likely have Starlink flew 3 of its departures in the ${SIGHTED_DAYS} days since ${formatFactDate(day(-(SIGHTED_DAYS - 1)))}`
    );
    expect(said).toContain("on both other departures in that time");
    expect(said).not.toContain("MAX 8 is on");
  });

  test("a number only our polls have seen reads the band's share, raised by its Starlink departures", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS620");
    if (answer.kind !== "penetration") throw new Error("no share");
    const f = flownShare(3);
    expect(answer.pen.pct).toBeCloseTo(f + (1 - f) * UNNAMED_BAND, 6);
    expect(answer.aircraft?.sentence).toContain(
      "aircraft as connected; that leaves 2 connected among the 12 we don't name by tail"
    );
  });

  test("a lookup that found one of our Starlink planes counts as a Starlink departure", () => {
    const answer = carrierPrediction(AIRLINES.AS, reader(), "AS630");
    if (answer.kind !== "penetration") throw new Error("no share");
    // One MAX 9 lookup is too few to price the rest by type: the band does.
    const f = flownShare(1);
    expect(answer.pen.pct).toBeCloseTo(f + (1 - f) * UNNAMED_BAND, 6);
  });

  test("the route board's row reads the same departures as the page it links to", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "LAX", { nowSec: now });
    for (const fn of ["AS610", "AS620"]) {
      const page = carrierPrediction(AIRLINES.AS, reader(), fn);
      if (page.kind !== "penetration") throw new Error("no share");
      const row = board.flights.find((f) => f.flight_number === fn);
      expect(row?.probability).toBeCloseTo(page.pen.pct, 6);
      expect(row?.odds_label).not.toBe("None");
    }
  });
});

// The separate look's cases on #635 at d3f4795, at this chart's scale: rows
// stored before the mark, as the live store holds them, over ten dates.
describe("flights our Starlink planes fly most read high, not low", () => {
  let look: Database;
  const lookReader = () => createReaderFactory(look)("AS");

  beforeAll(async () => {
    look = makeSyntheticDb();
    seedRoster(look, "Boeing 737-800", 2, "50");
    seedRoster(look, "Boeing 737 MAX 8", 4, "80");
    seedRoster(look, "Boeing 737-990ER", 3, "40");
    seedRoster(look, "Boeing 737 MAX 9", 5, "90");
    name(look, "N800AS");
    name(look, "N801AS");
    // AS650: our Starlink MAX 8 on every departure, nine to date and one ahead.
    for (let off = -8; off <= 1; off++) legacyRow(look, "AS650", "N800AS", at(off, 16));
    // AS660: ours on 7 of 9; lookups found a -800 and a -900ER on the other two.
    for (let off = -8; off <= -2; off++) legacyRow(look, "AS660", "N801AS", at(off, 18));
    legacyRow(look, "AS660", "N500AS", at(-1, 18));
    legacyRow(look, "AS660", "N400AS", at(0, 18));
    // AS680: ours on 5 days; lookups found the two MAX 8s we don't name on
    // two others.
    for (let off = -8; off <= -4; off++) legacyRow(look, "AS680", "N800AS", at(off, 14));
    lookup(look, "N802AS", "AS680", at(-2, 14));
    lookup(look, "N803AS", "AS680", at(-1, 14));
    // AS690: ours on 3 days, nothing else seen.
    for (let off = -8; off <= -6; off++) legacyRow(look, "AS690", "N801AS", at(off, 13));
    // AS670: lookups found a MAX 9 eight and four days back, and yesterday a
    // plane whose type we don't know.
    lookup(look, "N900AS", "AS670", at(-8, 20));
    lookup(look, "N901AS", "AS670", at(-4, 20));
    lookup(look, "N999AS", "AS670", at(-1, 20));
    await runAlaskaTrackerSync(look, async () => chartHtml());
  });

  afterAll(() => look.close());

  // The store's first day is eight back: a nine-day window through today.
  const flown = (k: number) => k / (9 + 1);

  test("a Starlink MAX 8 on every departure reads high, not the band", () => {
    const answer = carrierPrediction(AIRLINES.AS, lookReader(), "AS650");
    if (answer.kind !== "penetration") throw new Error("no share");
    expect(isBandShare(answer)).toBe(false);
    const f = flown(9);
    expect(answer.pen.pct).toBeCloseTo(f + (1 - f) * UNNAMED_BAND, 6);
    expect(answer.pen.pct).toBeGreaterThan(0.9);
  });

  test("a Starlink MAX 8 on seven of nine, -800 and -900ER on the rest, is no None", () => {
    const answer = carrierPrediction(AIRLINES.AS, lookReader(), "AS660");
    if (answer.kind !== "penetration") throw new Error("no share");
    // Alaska counts no -800 or -900ER connected: the rest adds nothing.
    expect(answer.pen.pct).toBeCloseTo(flown(7), 6);
    const board = buildRouteFlightBoard(AIRLINES.AS, lookReader(), "SEA", "LAX", { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === "AS660");
    expect(row?.probability).toBeCloseTo(flown(7), 6);
    expect(row?.odds_label).not.toBe("None");
  });

  test("the rest's MAX 8s are those we don't name: our own are counted once", () => {
    const answer = carrierPrediction(AIRLINES.AS, lookReader(), "AS680");
    if (answer.kind !== "penetration") throw new Error("no share");
    // Alaska counts 2 of 4 MAX 8s connected and we name both: the other two,
    // which the lookups found, have none.
    expect(answer.pen.pct).toBeCloseTo(flown(5), 6);
    expect(answer.aircraft?.sentence).toContain(
      "That leaves none connected among the 2 we don't name"
    );
  });

  test("the band prices the rest among the aircraft we don't name", () => {
    const answer = carrierPrediction(AIRLINES.AS, lookReader(), "AS690");
    if (answer.kind !== "penetration") throw new Error("no share");
    const f = flown(3);
    expect(answer.pen.pct).toBeCloseTo(f + (1 - f) * UNNAMED_BAND, 6);
    const board = buildRouteFlightBoard(AIRLINES.AS, lookReader(), "SEA", "LAX", { nowSec: now });
    expect(board.flights.find((r) => r.flight_number === "AS690")?.probability).toBeCloseTo(
      answer.pen.pct,
      6
    );
  });

  test("each Starlink departure seen raises a flight's odds, from none upward", async () => {
    const walk = makeSyntheticDb();
    seedRoster(walk, "Boeing 737-800", 2, "50");
    seedRoster(walk, "Boeing 737 MAX 8", 4, "80");
    seedRoster(walk, "Boeing 737-990ER", 3, "40");
    seedRoster(walk, "Boeing 737 MAX 9", 5, "90");
    name(walk, "N800AS");
    name(walk, "N801AS");
    // The store starts eight days back; AS700 has one departure, a lookup
    // that found a -800, and none of ours.
    legacyRow(walk, "AS701", "N401AS", at(-8, 12));
    legacyRow(walk, "AS700", "N500AS", at(-3, 12));
    await runAlaskaTrackerSync(walk, async () => chartHtml());
    const odds = () => {
      const a = carrierPrediction(AIRLINES.AS, createReaderFactory(walk)("AS"), "AS700");
      if (a.kind !== "penetration") throw new Error("no share");
      return a.pen.pct;
    };
    // None of ours flew it, so the rest is priced among the aircraft we
    // don't name, as it is once one of ours has.
    const seen = [odds()];
    for (const off of [-8, -7, -6, -5, -4]) {
      legacyRow(walk, "AS700", "N800AS", at(off, 12));
      seen.push(odds());
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
    expect(seen[0]).toBeCloseTo(UNNAMED_BAND, 6);
    walk.close();
  });

  test("the since date is the window's first day, never a later lookup's", () => {
    const answer = carrierPrediction(AIRLINES.AS, lookReader(), "AS670");
    if (answer.kind !== "penetration") throw new Error("no share");
    expect(answer.pen.pct).toBeCloseTo(2 / 5, 6);
    expect(answer.aircraft?.sentence).toContain(
      `both departures since ${formatFactDate(departureLocalDate("SEA", at(-8, 20)))} whose aircraft type we know`
    );
  });
});

describe("a poll's Starlink plane is a dated fact on the page", () => {
  test("the newest flown departure on a plane we held as Starlink", () => {
    expect(starlinkFlown(AIRLINES.AS, reader(), "AS610", { nowMs: now * 1000 })).toEqual({
      tail: "N800AS",
      airline: "AS",
      aircraftType: "Boeing 737 MAX 8",
      flightNumber: "AS610",
      depDate: departureLocalDate("SEA", at(-1)),
      likely: true,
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
      `N800AS, a 737 MAX 8 that likely has Starlink (listed, not confirmed), flew AS610 on ${formatFactDate(departureLocalDate("SEA", at(-1)))}.`
    );
    expect(text).not.toContain("MAX 8 is on");
  });

  test("United reads its own checks, never this line", () => {
    const ua = createReaderFactory(db)("UA");
    expect(starlinkFlown(AIRLINES.UA, ua, "UA1")).toBeNull();
  });
});

// The roster lap (rosterPollLap) polls every mainline plane we don't list,
// once a day, so its rows are no sample of the planes we follow: they say
// which types the number flies, as a lookup's do.
describe("the roster lap's polls price the rest by type", () => {
  let lap: Database;
  const lapReader = () => createReaderFactory(lap)("AS");

  beforeAll(async () => {
    lap = makeSyntheticDb();
    seedRoster(lap, "Boeing 737-800", 2, "50");
    seedRoster(lap, "Boeing 737 MAX 8", 4, "80");
    seedRoster(lap, "Boeing 737-990ER", 3, "40");
    seedRoster(lap, "Boeing 737 MAX 9", 5, "90");
    name(lap, "N800AS");
    name(lap, "N801AS");
    // AS710: the lap found a MAX 9 on three days and a -900ER on one.
    for (const off of [-5, -4, -3]) poll(lap, "N900AS", "AS710", at(off, 15));
    poll(lap, "N400AS", "AS710", at(-2, 15));
    // AS720: our Starlink MAX 8 on two days, the lap's MAX 9 on two.
    for (const off of [-5, -4]) poll(lap, "N800AS", "AS720", at(off, 16));
    for (const off of [-3, -2]) poll(lap, "N901AS", "AS720", at(off, 16));
    // AS740: a lookup found a -800, the lap a MAX 9.
    lookup(lap, "N500AS", "AS740", at(-3, 18));
    poll(lap, "N902AS", "AS740", at(-2, 18));
    await runAlaskaTrackerSync(lap, async () => chartHtml());
  });

  afterAll(() => lap.close());

  // The store's first day is five back: a six-day window on one leg.
  const flown = (k: number) => k / (6 + 1);
  // Alaska counts 2 of its 5 MAX 9s connected and we name none; no -800 or
  // -900ER.
  const MAX9 = 2 / 5;

  test("the lap polls the planes we don't list, never the ones we do", () => {
    expect(lapReader().isRosterLapTail("N900AS")).toBe(true);
    expect(lapReader().isRosterLapTail("N800AS")).toBe(false);
  });

  test("a number only the lap has seen is priced by its types, not the band", () => {
    const answer = carrierPrediction(AIRLINES.AS, lapReader(), "AS710");
    if (answer.kind !== "penetration") throw new Error("no share");
    expect(isBandShare(answer)).toBe(false);
    expect(answer.pen.pct).toBeCloseTo((3 * MAX9 + 0) / 4, 6);
    expect(answer.pen.pct).not.toBeCloseTo(UNNAMED_BAND, 6);
    expect(answer.aircraft?.basis).toBe("logged");
    expect(answer.aircraft?.sentence).toContain(
      `AS710 is on more than one aircraft type across the 4 departures since ${formatFactDate(departureLocalDate("SEA", at(-5, 15)))} whose aircraft type we know`
    );
  });

  test("our Starlink plane's polls stay a floor; the lap's price the rest", () => {
    const answer = carrierPrediction(AIRLINES.AS, lapReader(), "AS720");
    if (answer.kind !== "penetration") throw new Error("no share");
    const f = flown(2);
    expect(answer.pen.pct).toBeCloseTo(f + (1 - f) * MAX9, 6);
    expect(answer.aircraft?.sentence).toContain("on both other departures in that time");
  });

  test("a lookup's departure and the lap's weigh alike", () => {
    const answer = carrierPrediction(AIRLINES.AS, lapReader(), "AS740");
    if (answer.kind !== "penetration") throw new Error("no share");
    expect(answer.pen.pct).toBeCloseTo((0 + MAX9) / 2, 6);
  });

  // A plane we list but hold as not Starlink is polled for that reason, not
  // picked by the flight, and the lap skips it: its departures say nothing of
  // the number's types, whatever type it is.
  test("a listed plane we hold as not Starlink stays out of the type mix", async () => {
    const d = makeSyntheticDb();
    seedRoster(d, "Boeing 737-800", 2, "50");
    seedRoster(d, "Boeing 737 MAX 8", 4, "80");
    seedRoster(d, "Boeing 737-990ER", 3, "40");
    seedRoster(d, "Boeing 737 MAX 9", 5, "90");
    name(d, "N800AS");
    name(d, "N801AS");
    d.query(
      `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737-800', 'None', ?, 'N500AS', 'Alaska Airlines', 'mainline', 'None', 'AS')`
    ).run(day(-60));
    // AS750: the lap's MAX 9 on two days, our listed -800 on three.
    for (const off of [-5, -4]) poll(d, "N900AS", "AS750", at(off, 17));
    for (const off of [-3, -2, -1]) poll(d, "N500AS", "AS750", at(off, 17));
    await runAlaskaTrackerSync(d, async () => chartHtml());
    const r = createReaderFactory(d)("AS");
    expect(r.isRosterLapTail("N500AS")).toBe(false);
    const rows = getSightedAircraft(d, ["AS"], variants("AS750"), day(-SIGHTED_DAYS));
    expect(
      rows.filter((x) => x.tail_number === "N500AS").map((x) => [x.looked_up, x.equipped])
    ).toEqual([
      [false, false],
      [false, false],
      [false, false],
    ]);
    const answer = carrierPrediction(AIRLINES.AS, r, "AS750");
    if (answer.kind !== "penetration") throw new Error("no share");
    // Counted, the -800's three would pull the rest to 2 MAX 9 of 5 typed.
    expect(answer.pen.pct).toBeCloseTo(MAX9, 6);
    expect(answer.aircraft?.sentence).toContain("both departures since");
    d.close();
  });

  test("the route board's row reads the same departures as the page it links to", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, lapReader(), "SEA", "LAX", { nowSec: now });
    for (const fn of ["AS710", "AS720", "AS740"]) {
      const page = carrierPrediction(AIRLINES.AS, lapReader(), fn);
      if (page.kind !== "penetration") throw new Error("no share");
      expect(board.flights.find((f) => f.flight_number === fn)?.probability).toBeCloseTo(
        page.pen.pct,
        6
      );
    }
  });
});
