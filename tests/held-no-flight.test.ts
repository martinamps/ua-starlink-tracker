/**
 * A held tail that is due a re-read and has no flight to look it up by.
 *
 * The verifier reaches a tail only through a coming flight united.com will
 * answer for. A due tail with none is passed without a row, so the feed's
 * last_attempt_at stood still and the daily tail match read a parked plane as
 * a re-read that was missed (N74751, 4 Dec 2026: no flight since 3 Dec).
 * The feed now says whether such a flight is held, and the verifier's tick
 * reports how many due tails it could not try.
 *
 * Neither may add a check of united.com or move one: every tick here runs
 * against a stand-in checker and a fake clock, and no test reaches any host.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  getLastCheckTimes,
  getSettledStarlinkTails,
  getWifiMismatches,
  setMeta,
  verificationWindowHours,
} from "../src/database/database";
import {
  getCheckFlightStates,
  getLastAttempts,
  getLastCheckTimes as getLastCleanChecks,
} from "../src/database/tails";
import { GAUGES, metrics } from "../src/observability";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { dueAtOf, runVerifierTick } from "../src/scripts/starlink-verifier";
import {
  UNITED_RECONFIRM_HOURLY_PACE,
  unitedBudgetState,
} from "../src/scripts/united-check-budget";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, type SimFleet, runClock, seedFleet } from "./united-check-sim";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const T0 = utc("2026-12-01T00:00:00Z");
const T0_MS = T0 * 1000;
const iso = (sec: number) => new Date(sec * 1000).toISOString();

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  setSystemTime(new Date(T0_MS));
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

const setLastRead = (db: Database, tail: string, at: number) =>
  db
    .query(
      "UPDATE starlink_verification_log SET checked_at = ? WHERE tail_number = ? AND checked_at > ?"
    )
    .run(at, tail, T0 - 9 * DAY);
/** The sheet says Starlink, our reads settled on another provider: a held tail. */
const hold = (db: Database, tail: string) =>
  db
    .query(
      "UPDATE starlink_planes SET verified_wifi = 'Viasat', verified_at = ? WHERE TailNumber = ?"
    )
    .run(T0 - 3 * DAY, tail);
const dropFlights = (db: Database, tail: string) =>
  db.query("DELETE FROM upcoming_flights WHERE tail_number = ?").run(tail);
const addFlight = (
  db: Database,
  tail: string,
  number: string | null,
  departs: number,
  airline = "UA"
) =>
  db
    .query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, ?, 'KSFO', 'KEWR', ?, ?, ?, ?)`
    )
    .run(tail, number, departs, departs + 5 * HOUR, T0, airline);
const departed = (db: Database, tail: string, at: number, airline = "UA") =>
  db
    .query(
      "INSERT INTO departure_log (tail_number, airport, departed_at, airline) VALUES (?, 'KSFO', ?, ?)"
    )
    .run(tail, at, airline);
/** A second listing row of the tail, as a tail on two of the sheet's tabs has. */
const listAgain = (db: Database, tail: string) =>
  db
    .query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
       SELECT aircraft, wifi, 'second-tab', DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline
       FROM starlink_planes WHERE TailNumber = ? LIMIT 1`
    )
    .run(tail);

/**
 * Twelve listed tails, none due, each with a flight in seven hours. Six are
 * then held, five of them overdue (read 40 h ago, past any 24 h window), one
 * per state.
 */
function heldFleet() {
  const db = makeFreshDb();
  const fleet = seedFleet(db, T0, { equipped: 12, unequipped: 0, noFlightEvery: 0 });
  setMeta(db, "united_check_budget", "[]", "UA");
  for (const tail of fleet.equipped) setLastRead(db, tail, T0 - HOUR);
  const [flying, parked, farOut, never, fresh, counted, callsign] = fleet.equipped;
  for (const tail of [flying, parked, farOut, never, fresh, callsign]) hold(db, tail);
  for (const tail of [flying, parked, farOut, never, callsign]) {
    setLastRead(db, tail, T0 - 40 * HOUR);
  }

  // Parked: its last flight left 13 h ago and was archived; a later one left
  // two hours ago and still sits in the schedule table.
  dropFlights(db, parked);
  departed(db, parked, T0 - 13 * HOUR);
  addFlight(db, parked, "UA1001", T0 - 2 * HOUR);
  // Its next flight is four days out: united.com answers for today's and tomorrow's.
  dropFlights(db, farOut);
  departed(db, farOut, T0 - 20 * HOUR);
  addFlight(db, farOut, "UA1002", T0 + 4 * DAY);
  // Never held a United flight. Alaska's rows for the same tail are not
  // United's, though each is numbered as a United flight would be: a coming
  // one the verifier's number rule would take, one that has left and one
  // archived. (Numbered AS118, the number rule alone refused the coming row,
  // and the airline filter went untested.)
  dropFlights(db, never);
  addFlight(db, never, "UA118", T0 + 7 * HOUR, "AS");
  addFlight(db, never, "UA117", T0 - 3 * HOUR, "AS");
  departed(db, never, T0 - 9 * HOUR, "AS");
  // Flying, under an operator's callsign united.com has no page for.
  dropFlights(db, callsign);
  addFlight(db, callsign, "SKW578A", T0 + 7 * HOUR);
  // Held, no flight, and read an hour ago: not due, so nothing is being passed.
  dropFlights(db, fresh);
  return { db, fleet, flying, parked, farOut, never, fresh, counted, callsign };
}

describe("/api/mismatches says whether a held tail can be tried", () => {
  test("a flight to look up, none, one too far out, one under a callsign, and none ever held", async () => {
    const f = heldFleet();
    const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
    const row = (tail: string) =>
      (body.mismatches as Array<Record<string, unknown>>).find((m) => m.tail_number === tail);

    expect(row(f.flying)).toMatchObject({
      has_flight_to_check: true,
      last_scheduled_departure_at: null,
      no_flight_to_check_reason: null,
    });
    expect(row(f.parked)).toMatchObject({
      has_flight_to_check: false,
      last_scheduled_departure_at: iso(T0 - 2 * HOUR),
      no_flight_to_check_reason: "no_coming_flight",
      // What the feed gave before: an old attempt and nothing to explain it.
      last_attempt_at: iso(T0 - 40 * HOUR),
      last_attempt_result: "read",
    });
    expect(row(f.farOut)).toMatchObject({
      has_flight_to_check: false,
      last_scheduled_departure_at: iso(T0 - 20 * HOUR),
      no_flight_to_check_reason: "after_tomorrow",
    });
    // Alaska's rows for the tail are not United's: none held.
    expect(row(f.never)).toMatchObject({
      has_flight_to_check: false,
      last_scheduled_departure_at: null,
      no_flight_to_check_reason: "no_coming_flight",
    });
    expect(row(f.callsign)).toMatchObject({
      has_flight_to_check: false,
      last_scheduled_departure_at: null,
      no_flight_to_check_reason: "callsign_only",
    });
    expect(row(f.fresh)).toMatchObject({
      has_flight_to_check: false,
      no_flight_to_check_reason: "no_coming_flight",
    });
    expect(typeof body.notes.has_flight_to_check).toBe("string");
    expect(typeof body.notes.no_flight_to_check_reason).toBe("string");
    f.db.close();
  });

  test("a coming flight stored with no number is no flight to look up, and the feed still answers", async () => {
    const f = heldFleet();
    // The flight vendor's reader drops a flight with no number, so no row
    // like this is written today; the feed must not rest on that.
    dropFlights(f.db, f.flying);
    addFlight(f.db, f.flying, null, T0 + 7 * HOUR);
    const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
    expect(
      (body.mismatches as Array<Record<string, unknown>>).find((m) => m.tail_number === f.flying)
    ).toMatchObject({
      has_flight_to_check: false,
      last_scheduled_departure_at: null,
      no_flight_to_check_reason: "callsign_only",
    });
    f.db.close();
  });

  test("the reason is null exactly where there is a flight to check, on every row of both lists", async () => {
    const f = heldFleet();
    const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
    const rows = [...body.mismatches, ...body.listed_not_counted] as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    const reasons = new Set<unknown>();
    for (const r of rows) {
      expect(r.no_flight_to_check_reason === null).toBe(r.has_flight_to_check === true);
      reasons.add(r.no_flight_to_check_reason);
    }
    expect([...reasons].sort()).toEqual(
      [null, "after_tomorrow", "callsign_only", "no_coming_flight"].sort()
    );
    f.db.close();
  });

  test("a callsign flight beside a numbered one dated after tomorrow is after_tomorrow, and turns checkable when its day comes", async () => {
    const f = heldFleet();
    addFlight(f.db, f.farOut, "SKW578A", T0 + 7 * HOUR);
    const reasonAt = async (sec: number) => {
      setSystemTime(new Date(sec * 1000));
      const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
      const row = (body.mismatches as Array<Record<string, unknown>>).find(
        (m) => m.tail_number === f.farOut
      );
      return [row?.has_flight_to_check, row?.no_flight_to_check_reason];
    };
    expect(await reasonAt(T0)).toEqual([false, "after_tomorrow"]);
    // Three days on, past the callsign flight: the numbered one is within united.com's dates.
    expect(await reasonAt(T0 + 3 * DAY)).toEqual([true, null]);
    // Once it has left, nothing is held.
    expect(await reasonAt(T0 + 4 * DAY + HOUR)).toEqual([false, "no_coming_flight"]);
    f.db.close();
  });

  test("where false comes from flights we cannot look up, the last scheduled time is no end of schedule", async () => {
    const f = heldFleet();
    addFlight(f.db, f.callsign, "SKW579A", T0 + 11 * HOUR);
    const rowAt = async (tail: string, sec: number) => {
      setSystemTime(new Date(sec * 1000));
      const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
      const row = (body.mismatches as Array<Record<string, unknown>>).find(
        (m) => m.tail_number === tail
      );
      return {
        flag: row?.has_flight_to_check,
        last: row?.last_scheduled_departure_at,
        note: body.notes.has_flight_to_check as string,
      };
    };
    // Under a callsign the aircraft goes on flying: the time moves with each
    // departure and the flag never turns.
    expect(await rowAt(f.callsign, T0)).toMatchObject({ flag: false, last: null });
    expect(await rowAt(f.callsign, T0 + 8 * HOUR)).toMatchObject({
      flag: false,
      last: iso(T0 + 7 * HOUR),
    });
    expect(await rowAt(f.callsign, T0 + 12 * HOUR)).toMatchObject({
      flag: false,
      last: iso(T0 + 11 * HOUR),
    });
    // Dated too far ahead: a flight is held, so the schedule has not run out.
    const farOut = await rowAt(f.farOut, T0);
    expect(farOut).toMatchObject({ flag: false, last: iso(T0 - 20 * HOUR) });
    expect(farOut.note).toMatch(/callsign/);
    expect(farOut.note).toMatch(/dated after tomorrow/);
    f.db.close();
  });

  test("the keys it had keep their names, order and values; three are added", async () => {
    const f = heldFleet();
    const body = await jsonOf(createApp(f.db), "/api/mismatches", UA);
    expect(Object.keys(body)).toEqual(["summary", "mismatches", "listed_not_counted", "notes"]);
    expect(body.mismatches.length).toBeGreaterThan(0);
    for (const m of body.mismatches) {
      expect(Object.keys(m)).toEqual([
        "tail_number",
        "aircraft",
        "operated_by",
        "spreadsheet_says",
        "verified_as",
        "verified_at",
        "last_checked_at",
        "last_attempt_at",
        "last_attempt_result",
        "has_flight_to_check",
        "last_scheduled_departure_at",
        "no_flight_to_check_reason",
        "date_found",
      ]);
    }
    expect(body.listed_not_counted.length).toBeGreaterThan(0);
    for (const r of body.listed_not_counted) {
      expect(Object.keys(r)).toEqual([
        "tail_number",
        "aircraft",
        "operated_by",
        "spreadsheet_says",
        "reason",
        "verified_as",
        "verified_at",
        "last_checked_at",
        "last_attempt_at",
        "last_attempt_result",
        "has_flight_to_check",
        "last_scheduled_departure_at",
        "no_flight_to_check_reason",
        "checks_since_listed",
        "date_found",
      ]);
    }
    expect(Object.keys(body.notes)).toEqual([
      "summary",
      "verified_at",
      "last_attempt_at",
      "has_flight_to_check",
      "no_flight_to_check_reason",
    ]);
    // The same rows the tables give, on the keys the feed already had.
    const attempts = getLastAttempts(
      f.db,
      "UA",
      body.mismatches.map((m: { tail_number: string }) => m.tail_number)
    );
    const cleanChecks = getLastCleanChecks(
      f.db,
      "UA",
      body.mismatches.map((m: { tail_number: string }) => m.tail_number)
    );
    for (const m of body.mismatches) {
      const attempt = attempts.get(m.tail_number);
      const clean = cleanChecks.get(m.tail_number);
      expect(m.last_checked_at).toBe(clean ? iso(clean) : null);
      expect(m).toMatchObject({
        aircraft: "Boeing 737-900",
        operated_by: "United Airlines",
        date_found: "2026-01-01",
      });
      expect(m.last_attempt_at).toBe(attempt ? iso(attempt.at) : null);
      expect(m.last_attempt_result).toBe(attempt?.result ?? null);
      expect(m.spreadsheet_says).toBe("Starlink");
      expect(m.verified_as).toBe("Viasat");
      expect(m.verified_at).toBe(iso(T0 - 3 * DAY));
    }
    f.db.close();
  });

  test("a host whose check is not united.com's gains none of the keys", async () => {
    const f = heldFleet();
    const app = createApp(f.db);
    for (const host of [AS, HUB]) {
      const body = await jsonOf(app, "/api/mismatches", host);
      expect(Object.keys(body)).toEqual(["summary", "mismatches", "listed_not_counted"]);
      // Alaska's feed holds none of these rows; the hub shows United's.
      if (host === HUB) expect(body.mismatches.length).toBeGreaterThan(0);
      for (const r of [...body.mismatches, ...body.listed_not_counted]) {
        expect(r).not.toHaveProperty("has_flight_to_check");
        expect(r).not.toHaveProperty("last_scheduled_departure_at");
        expect(r).not.toHaveProperty("no_flight_to_check_reason");
      }
    }
    expect(getCheckFlightStates(f.db, "AS", [f.parked]).size).toBe(0);
    f.db.close();
  });
});

describe("the verifier's tick and the feed agree", () => {
  /** Each tick's two samples of the gauge, by class. */
  function gaugeSpy() {
    const spy = spyOn(metrics, "gauge");
    quiet.push(spy);
    const ticks = () => {
      const mine = spy.mock.calls.filter(([name]) => name === GAUGES.UNITED_CHECK_DUE_NO_FLIGHT);
      const out: Array<Record<string, number>> = [];
      for (let i = 0; i < mine.length; i += 2) {
        const pair = mine.slice(i, i + 2);
        expect(pair.map(([, , tags]) => tags)).toEqual([
          { class: "settle", airline: "united" },
          { class: "reconfirm", airline: "united" },
        ]);
        out.push({ settle: pair[0][1], reconfirm: pair[1][1] });
      }
      return out;
    };
    return { ticks };
  }

  test("a tail the feed calls untriable is never looked up, and the tick says how many it passed", async () => {
    const f = heldFleet();
    const gauge = gaugeSpy();
    const states = getCheckFlightStates(f.db, "UA", f.fleet.equipped);
    const untriable = f.fleet.equipped.filter((t) => !states.get(t)?.hasFlight);
    expect(untriable.sort()).toEqual([f.parked, f.farOut, f.never, f.fresh, f.callsign].sort());

    // The one held tail with a flight is read on the first tick; then nothing
    // is left to try, though four held tails are overdue.
    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    for (let tick = 1; tick <= 5; tick++) {
      setSystemTime(new Date(T0_MS + tick * 60_000));
      expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 0, held: null });
    }
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    // Due and passed: parked, far out, never, callsign. `fresh` has no flight but is not due.
    expect(gauge.ticks()).toEqual(Array.from({ length: 6 }, () => ({ settle: 4, reconfirm: 0 })));
    // Passing writes no row: the feed's last attempt stands where it stood.
    expect(getLastAttempts(f.db, "UA", [f.parked]).get(f.parked)?.at).toBe(T0 - 40 * HOUR);
    f.db.close();
  });

  test("a counted tail that falls due with no flight is counted in its own class", async () => {
    const f = heldFleet();
    const gauge = gaugeSpy();
    dropFlights(f.db, f.counted);
    setLastRead(f.db, f.counted, T0 - 5 * DAY);
    await runVerifierTick(f.db, f.fleet.verifier);
    expect(gauge.ticks()).toEqual([{ settle: 4, reconfirm: 1 }]);
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    f.db.close();
  });

  test("once a flight is held the tail is read on the next tick, and both say so", async () => {
    const f = heldFleet();
    const gauge = gaugeSpy();
    await runVerifierTick(f.db, f.fleet.verifier);
    const at = T0 + 600;
    setSystemTime(new Date(at * 1000));
    f.fleet.scheduleFlight(f.db, f.parked, at);
    expect(getCheckFlightStates(f.db, "UA", [f.parked]).get(f.parked)?.hasFlight).toBe(true);

    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying, f.parked]);
    expect(getLastAttempts(f.db, "UA", [f.parked]).get(f.parked)?.at).toBe(at);
    expect(gauge.ticks()).toEqual([
      { settle: 4, reconfirm: 0 },
      { settle: 3, reconfirm: 0 },
    ]);
    f.db.close();
  });

  test("a tail on two listing rows is one aircraft in the count, in either class", async () => {
    const f = heldFleet();
    const gauge = gaugeSpy();
    dropFlights(f.db, f.counted);
    setLastRead(f.db, f.counted, T0 - 5 * DAY);
    listAgain(f.db, f.parked);
    listAgain(f.db, f.counted);
    expect(
      f.db
        .query("SELECT TailNumber, COUNT(*) AS n FROM starlink_planes GROUP BY 1 HAVING n > 1")
        .all()
    ).toEqual([
      { TailNumber: f.parked, n: 2 },
      { TailNumber: f.counted, n: 2 },
    ]);
    await runVerifierTick(f.db, f.fleet.verifier);
    expect(gauge.ticks()).toEqual([{ settle: 4, reconfirm: 1 }]);
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    f.db.close();
  });

  describe("a fresh last attempt beside false, both ways the feed's note gives", () => {
    const feed = async (db: Database) => {
      const body = await jsonOf(createApp(db), "/api/mismatches", UA);
      const row = (tail: string) =>
        (body.mismatches as Array<Record<string, unknown>>).find((m) => m.tail_number === tail);
      return { row, note: body.notes.has_flight_to_check as string };
    };
    /** The stand-in's answer, with the aircraft on the flight named as `tail` and read as Viasat. */
    const answering = (deps: SimFleet["verifier"], tail: string): SimFleet["verifier"] => ({
      ...deps,
      checker: async (...asked) => ({
        ...(await deps.checker(...asked)),
        tailNumber: tail,
        hasStarlink: false,
        wifiProvider: "Viasat",
      }),
    });

    test("the note counts no ways: two usual ones, and rarer ones left open", async () => {
      const f = heldFleet();
      const { note } = await feed(f.db);
      expect(note).toMatch(
        /last_attempt_at can still move while this is false\. The two usual ways: /
      );
      expect(note).toMatch(/Rarer ways exist too, among them /);
      expect(note).toMatch(/tidy-up that deletes a crashed attempt's record after a week/);
      expect(note).toMatch(/can step the last attempt back to an older one/);
      expect(note).toMatch(
        /begun just before a flight leaves whose reading is stored just after it has left/
      );
      // A count of the ways is a claim the note cannot keep.
      expect(note).not.toMatch(/\bin (\d+|one|two|three|four|both) ways?\b/i);
      expect(note).not.toMatch(/\bonly (\d+|one|two|three|four) ways?\b/i);
      // The swap is the job reaching an aircraft it did not pick.
      expect(note).toMatch(/picks an aircraft to look up only through such a flight/);
      expect(note).not.toMatch(/reaches an aircraft only/);
      f.db.close();
    });

    test("the second job finds a flight for itself", async () => {
      const f = heldFleet();
      expect((await feed(f.db)).row(f.parked)).toMatchObject({
        has_flight_to_check: false,
        last_attempt_at: iso(T0 - 40 * HOUR),
      });
      // Every reading we hold of the parked tail says Viasat, so one more
      // leaves it held. Discovery's turn for it comes first; it asks the flight
      // vendor's stand-in, which knows a flight our table does not hold.
      f.db
        .query(
          "UPDATE starlink_verification_log SET has_starlink = 0, wifi_provider = 'Viasat' WHERE tail_number = ?"
        )
        .run(f.parked);
      f.db
        .query("UPDATE united_fleet SET next_check_after = 0 WHERE tail_number = ?")
        .run(f.parked);
      const said = await runDiscoveryBatch(f.db, 1, answering(f.fleet.discovery, f.parked));
      expect(said).toMatchObject({ checked: 1, noFlights: 0 });
      expect(f.fleet.checks.map((c) => `${c.by} ${c.tail}`)).toEqual([`discovery ${f.parked}`]);

      const after = await feed(f.db);
      expect(after.row(f.parked)).toMatchObject({
        has_flight_to_check: false,
        last_attempt_at: iso(T0),
        last_attempt_result: "read",
      });
      expect(after.note).toMatch(/second job finds flights for itself/);
      f.db.close();
    });

    test.each(["verifier", "discovery"] as const)(
      "met on another aircraft's flight, looked up by the %s job",
      async (job) => {
        const f = heldFleet();
        // The one look-up is of the flying tail's flight; the stand-in answers
        // that the parked tail is the aircraft on it.
        if (job === "verifier") {
          const said = await runVerifierTick(f.db, answering(f.fleet.verifier, f.parked));
          expect(said).toEqual({ checked: 1, held: null });
        } else {
          f.db
            .query("UPDATE united_fleet SET next_check_after = 0 WHERE tail_number = ?")
            .run(f.flying);
          const said = await runDiscoveryBatch(f.db, 1, answering(f.fleet.discovery, f.parked));
          expect(said).toMatchObject({ checked: 1, noFlights: 0 });
        }
        expect(f.fleet.checks.map((c) => `${c.by} ${c.tail}`)).toEqual([`${job} ${f.flying}`]);

        if (job === "verifier") {
          // The page's aircraft goes on the flight it was met on (site-swap.ts),
          // so until that flight leaves the parked tail has one to look up. The
          // discovery stand-in dates its look-up a day off the leg it lists, so
          // it places nothing here; site-swap.test.ts covers discovery placing.
          const placed = await feed(f.db);
          expect(placed.row(f.parked)).toMatchObject({ has_flight_to_check: true });
          expect(placed.row(f.flying)).toMatchObject({
            has_flight_to_check: false,
            no_flight_to_check_reason: "no_coming_flight",
          });
        }

        // Once every flight here has landed, the fresh attempt sits beside false.
        setSystemTime(new Date((T0 + 13 * HOUR) * 1000));
        const after = await feed(f.db);
        expect(after.row(f.parked)).toMatchObject({
          has_flight_to_check: false,
          last_attempt_at: iso(T0),
          last_attempt_result: "read",
        });
        expect(after.row(f.flying)).toMatchObject({
          last_attempt_at: iso(T0),
          last_attempt_result: "other_aircraft",
        });
        expect(after.note).toMatch(
          /either job looks up another aircraft's flight and finds this aircraft/
        );
        f.db.close();
      }
    );
  });
});

describe("the re-check pick", () => {
  /** Every due-with-no-flight sample sent, as "<class> <count>", in order. */
  function noFlightGauge() {
    const spy = spyOn(metrics, "gauge");
    quiet.push(spy);
    return () =>
      spy.mock.calls
        .filter(([name]) => name === GAUGES.UNITED_CHECK_DUE_NO_FLIGHT)
        .map(([, value, tags]) => `${(tags as { class: string }).class} ${value}`);
  }

  // The flight vendor's reader drops a flight with no number, so no such row
  // is written today. Read as a number one threw, and the throw ended every
  // tick's pick of every tail, not only the row's own.
  test("a coming flight stored with no number is passed over, and the tail's numbered flight is looked up", async () => {
    const f = heldFleet();
    const gauge = noFlightGauge();
    addFlight(f.db, f.flying, null, T0 + 3 * HOUR);
    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    expect(gauge()).toEqual(["settle 4", "reconfirm 0"]);
    f.db.close();
  });

  test("a tail whose one coming flight has no number has no flight to look up, and the pick goes on past it", async () => {
    const f = heldFleet();
    const gauge = noFlightGauge();
    // A settled tail falls due with nothing to look it up by: counted as a
    // re-confirmation with no flight, and passed.
    dropFlights(f.db, f.counted);
    addFlight(f.db, f.counted, null, T0 + 3 * HOUR);
    setLastRead(f.db, f.counted, T0 - 5 * DAY);
    expect(getCheckFlightStates(f.db, "UA", [f.counted]).get(f.counted)?.hasFlight).toBe(false);
    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    expect(gauge()).toEqual(["settle 4", "reconfirm 1"]);
    f.db.close();
  });

  /**
   * A held tail is one our reads dispute, so a check of it settles a doubt:
   * it takes a "settle" slot, never waits on the re-confirmation pace. The
   * roster can still hold such a tail as settled Starlink (it reads
   * Starlink on one listing and another on its other), and only the dispute
   * keeps it out of the re-confirmation class.
   */
  test("a held tail the roster holds as settled is checked as a settle while re-confirmations wait", async () => {
    const f = heldFleet();
    listAgain(f.db, f.flying);
    f.db
      .query(
        "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = ? AND sheet_gid = 'second-tab'"
      )
      .run(f.flying);
    expect(getSettledStarlinkTails(f.db, "UA").has(f.flying)).toBe(true);
    expect(getWifiMismatches(f.db, "UA").map((m) => m.TailNumber)).toContain(f.flying);
    // A settled, undisputed tail falls due beside it: the control.
    setLastRead(f.db, f.counted, T0 - 5 * DAY);
    // A full hour of checks: re-confirmations are held to the pace, settles are not.
    const lastHour = Array.from(
      { length: UNITED_RECONFIRM_HOURLY_PACE },
      (_, i) => T0_MS - (i + 1) * 60_000
    );
    setMeta(f.db, "united_check_budget", JSON.stringify(lastHour), "UA");
    expect(unitedBudgetState(f.db).open).toEqual({ settle: true, reconfirm: false });

    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    setSystemTime(new Date(T0_MS + 60_000));
    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({
      checked: 0,
      held: "reconfirm",
    });
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    f.db.close();
  });
});

describe("a count that cannot be read", () => {
  test("costs the tick its count and never its check", async () => {
    const f = heldFleet();
    const spy = spyOn(metrics, "gauge");
    quiet.push(spy);
    // The due rule's read fails for the parked tail alone: the pick never
    // asks it about a tail with no flight, the count does.
    const query = f.db.query.bind(f.db);
    let asked = 0;
    f.db.query = ((sql: string) => {
      const statement = query(sql);
      if (!/FROM starlink_verification_log\s+WHERE tail_number = \? AND source = \?/.test(sql)) {
        return statement;
      }
      return new Proxy(statement, {
        get(target, key) {
          if (key === "get") {
            return (...args: unknown[]) => {
              if (args[0] === f.parked) {
                asked++;
                throw new Error("disk I/O error");
              }
              return (target.get as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as typeof f.db.query;

    expect(await runVerifierTick(f.db, f.fleet.verifier)).toEqual({ checked: 1, held: null });
    expect(asked).toBe(1);
    expect(f.fleet.checks.map((c) => c.tail)).toEqual([f.flying]);
    expect(spy.mock.calls.filter(([name]) => name === GAUGES.UNITED_CHECK_DUE_NO_FLIGHT)).toEqual(
      []
    );
    f.db.close();
  });
});

describe("tails with no flight cost no check and move none", () => {
  /** Every check the stand-in for united.com was asked for, in order. */
  const asked = (fleet: SimFleet) => fleet.checks.map((c) => `${c.at} ${c.tail}`);

  test("eight due tails are taken in due order, whether or not due tails with no flight stand ahead of them", async () => {
    async function run(withGrounded: boolean) {
      const db = makeFreshDb();
      setSystemTime(new Date(T0_MS));
      const fleet = seedFleet(db, T0, { equipped: 140, unequipped: 0, noFlightEvery: 0 });
      setMeta(db, "united_check_budget", "[]", "UA");
      for (const tail of fleet.equipped) setLastRead(db, tail, T0 - 30 * HOUR);
      const picked = [0, 20, 50, 90, 100, 130, 60, 10].map((i) => fleet.equipped[i]);
      picked.forEach((tail, k) => setLastRead(db, tail, T0 - 100 * HOUR - k * 2 * HOUR));
      // Six with no flight, overdue longer than any of the eight; two of them held.
      const grounded = [5, 25, 55, 95, 105, 135].map((i) => fleet.equipped[i]);
      for (const tail of grounded) {
        if (withGrounded) {
          setLastRead(db, tail, T0 - 7 * DAY);
          dropFlights(db, tail);
        } else {
          db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(tail);
          dropFlights(db, tail);
        }
      }
      if (withGrounded) for (const tail of grounded.slice(0, 2)) hold(db, tail);

      const last = getLastCheckTimes(db, "united", T0 - 9 * DAY);
      const dueAt = (tail: string) =>
        dueAtOf(last.get(tail), verificationWindowHours(tail, "united"));
      const expected = [...picked].sort((a, b) => dueAt(a) - dueAt(b));
      const perTick: number[] = [];
      const said: unknown[] = [];
      for (let tick = 0; tick < picked.length + 4; tick++) {
        setSystemTime(new Date(T0_MS + tick * 60_000));
        const before = fleet.checks.length;
        said.push(await runVerifierTick(db, fleet.verifier));
        perTick.push(fleet.checks.length - before);
      }
      db.close();
      return {
        asked: asked(fleet),
        tails: fleet.checks.map((c) => c.tail),
        expected,
        perTick,
        said,
        grounded,
      };
    }
    const without = await run(false);
    const withThem = await run(true);

    expect(withThem.tails).toEqual(withThem.expected);
    expect(withThem.asked).toEqual(without.asked);
    expect(withThem.perTick).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
    // A tail with no flight never makes a tick report that it sat out.
    expect(withThem.said).toEqual(without.said);
    expect(withThem.said[8]).toEqual({ checked: 0, held: null });
    expect(withThem.tails.filter((t) => withThem.grounded.includes(t))).toEqual([]);
  });

  test("six hours under the ceiling: the same checks at the same minutes, with one tail in ten grounded or gone", async () => {
    async function run(grounded: "no flight" | "not listed") {
      const db = makeFreshDb();
      setSystemTime(new Date(T0_MS));
      const fleet = seedFleet(db, T0, {
        equipped: 300,
        unequipped: 0,
        noFlightEvery: 10,
        lastReadHoursAgo: [0, 110],
      });
      setMeta(db, "united_check_budget", "[]", "UA");
      const noFlight = fleet.equipped.filter((_, i) => i % 10 === 0);
      if (grounded === "not listed") {
        for (const tail of noFlight)
          db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(tail);
      }
      await runClock({
        db,
        fleet,
        fromSec: T0,
        toSec: T0 + 6 * HOUR,
        verifierEverySec: 60,
        discoveryEverySec: 60,
        verifierTick: () => runVerifierTick(db, fleet.verifier),
        discoveryTick: async () => {},
      });
      db.close();
      return { asked: asked(fleet), tails: new Set(fleet.checks.map((c) => c.tail)), noFlight };
    }
    const gone = await run("not listed");
    const there = await run("no flight");

    expect(there.asked.length).toBeGreaterThan(20);
    expect(there.asked).toEqual(gone.asked);
    expect(there.noFlight.filter((t) => there.tails.has(t))).toEqual([]);
  }, 120_000);
});

describe("/api/fleet-discovery splits pending tails by the same rule", () => {
  /** Pending: our check has not settled the tail, with what discovery's own last turn wrote. */
  const pend = (db: Database, tail: string, lastError: string | null) =>
    db
      .query(
        "UPDATE united_fleet SET starlink_status = 'unknown', last_check_error = ? WHERE tail_number = ?"
      )
      .run(lastError, tail);
  const unlist = (db: Database, tail: string) =>
    db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(tail);

  /**
   * N74753 on 6 Dec 2026: listed and held, its schedule ran out the day before
   * (in for its fit), and discovery's last turn, before that, had found a
   * flight. /api/mismatches said no flight to check; /api/fleet-discovery
   * named it pending and checkable.
   */
  function pendingFleet() {
    const f = heldFleet();
    // Listed: parked after discovery last found it a flight (the N74753 case),
    // and flying again after discovery last found none.
    pend(f.db, f.parked, null);
    pend(f.db, f.flying, "No upcoming flights");
    // Listed, no flight under the other two reasons.
    pend(f.db, f.farOut, null);
    pend(f.db, f.callsign, null);
    // Not listed: no schedule of ours, so discovery's own last turn decides.
    const [found, none] = f.fleet.equipped.slice(7, 9);
    for (const tail of [found, none]) {
      unlist(f.db, tail);
      dropFlights(f.db, tail);
    }
    pend(f.db, found, null);
    pend(f.db, none, "No upcoming flights");
    return { ...f, found, none };
  }
  type Discovery = {
    verification: Record<string, number>;
    pending_checkable_sample: string[];
    pending_no_flights_sample: string[];
  };

  test("a listed tail is checkable on both or on neither, and the reason names its case", async () => {
    const f = pendingFleet();
    const app = createApp(f.db);
    const discovery = (await jsonOf(app, "/api/fleet-discovery", UA)) as Discovery;
    const mismatches = await jsonOf(app, "/api/mismatches", UA);
    const row = (tail: string) =>
      (mismatches.mismatches as Array<Record<string, unknown>>).find((m) => m.tail_number === tail);

    expect(discovery.pending_no_flights_sample.sort()).toEqual(
      [f.parked, f.farOut, f.callsign, f.none].sort()
    );
    expect(discovery.pending_checkable_sample.sort()).toEqual([f.flying, f.found].sort());
    expect(discovery.verification).toMatchObject({ pending_no_flights: 4, pending_checkable: 2 });
    for (const tail of [f.parked, f.flying, f.farOut, f.callsign]) {
      expect(discovery.pending_checkable_sample.includes(tail)).toBe(
        row(tail)?.has_flight_to_check === true
      );
    }
    expect(row(f.parked)).toMatchObject({
      has_flight_to_check: false,
      no_flight_to_check_reason: "no_coming_flight",
    });
    f.db.close();
  });

  test("a tail with no listing keeps discovery's own last turn, and the hub splits as the airline's site does", async () => {
    const f = pendingFleet();
    const app = createApp(f.db);
    const ua = (await jsonOf(app, "/api/fleet-discovery", UA)) as Discovery;
    expect(ua.pending_checkable_sample).toContain(f.found);
    expect(ua.pending_no_flights_sample).toContain(f.none);
    const hub = (await jsonOf(app, "/api/fleet-discovery", HUB)) as Discovery;
    for (const tail of [f.parked, f.flying, f.farOut, f.callsign, f.found, f.none]) {
      expect(hub.pending_checkable_sample.includes(tail)).toBe(
        ua.pending_checkable_sample.includes(tail)
      );
      expect(hub.pending_no_flights_sample.includes(tail)).toBe(
        ua.pending_no_flights_sample.includes(tail)
      );
    }
    f.db.close();
  });

  test("the keys it had keep their names and order", async () => {
    const f = pendingFleet();
    const body = await jsonOf(createApp(f.db), "/api/fleet-discovery", UA);
    // New keys go after them.
    expect(Object.keys(body)).toEqual([
      "discovered_not_in_spreadsheet",
      "spreadsheet_cache",
      "verification",
      "pending_checkable_sample",
      "pending_no_flights_sample",
      "pending_sighted_sample",
    ]);
    f.db.close();
  });
});
