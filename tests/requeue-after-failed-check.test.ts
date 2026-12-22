/**
 * A page, feed or flight lookup that names a tail we hold no fresh reading for
 * moves it up fleet discovery's queue. Right after a discovery check of that
 * tail failed, the move undid the check's back-off, and the next tick read the
 * same united.com page again: N13954 on 18 Dec 2026, read for UA3818 at
 * 05:53:07 (the page showed N29984), named by a calendar feed for UA32 at
 * 05:53:37, read for UA3818 again at 05:54:37. The real discovery batch and
 * calendar lookup run here against a stand-in checker and a fake clock: no
 * test reaches united.com, FR24 or any other host.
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
import type { AssignmentLogRow } from "../src/database/assignment-log";
import { setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { type VerifyPlaneDeps, runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import type { StarlinkCheckResult } from "../src/scripts/united-starlink-checker";
import { loggedTailLookup } from "../src/server/watch";
import { makeFreshDb, utc } from "./helpers";

const TAIL = "N13954";
const OTHER = "N29984";
const T0 = utc("2026-12-18T05:53:07Z");
const HOUR = 3600;
const DISCOVERY_BEAT = 90;

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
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

const at = (sec: number) => setSystemTime(new Date(sec * 1000));

interface Case {
  db: Database;
  /** Each united.com check the stand-in answered: clock time and flight. */
  checks: Array<{ at: number; flight: string }>;
  deps: Required<VerifyPlaneDeps>;
  dueAt(): number;
  /** A calendar feed for UA32 being fetched: it names TAIL from our log. */
  calendarRead(): Promise<void>;
}

/**
 * TAIL is a 787-9 we hold as not Starlink, last read 12 days ago, with its
 * discovery turn due at T0. FR24 lists it on UA3818 LAX-SFO first; united.com
 * shows OTHER on that flight (`pageShows`), Panasonic either way.
 */
function seed(opts: { status?: "negative" | "unknown"; pageShows?: string } = {}): Case {
  const { status = "negative", pageShows = OTHER } = opts;
  const db = makeFreshDb();
  at(T0);
  setMeta(db, "united_check_budget", "[]", "UA");
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, next_check_after, discovery_priority, airline)
     VALUES (?, 'Boeing 787-9', 'test', 1, ?, 'mainline', 'United Airlines', ?, ?, ?, ?, 0.5, 'UA')`
  ).run(
    TAIL,
    T0,
    status,
    status === "negative" ? "Panasonic" : null,
    status === "negative" ? T0 - 12 * DAY_SEC : null,
    T0
  );
  if (status === "negative") {
    for (const ago of [20, 12]) {
      db.query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
         VALUES (?, 'united', ?, 0, 'Panasonic', 'Boeing 787-9', 'UA32', NULL, 1, 'UA')`
      ).run(TAIL, T0 - ago * DAY_SEC);
    }
  }

  const checks: Case["checks"] = [];
  const checker: Required<VerifyPlaneDeps>["checker"] = async (
    flightNumber,
    date,
    origin,
    destination
  ) => {
    checks.push({ at: Math.floor(Date.now() / 1000), flight: `UA${flightNumber}` });
    const result: StarlinkCheckResult = {
      hasStarlink: false,
      tailNumber: pageShows,
      shipNumber: null,
      aircraftType: "Boeing 787-9",
      wifiProvider: "Panasonic",
      flightNumber,
      date,
      origin,
      destination,
    };
    return result;
  };
  const getFlights: Required<VerifyPlaneDeps>["getFlights"] = async () => ({
    forVerification: {
      flightNumber: "3818",
      date: "2026-12-17",
      origin: "LAX",
      destination: "SFO",
    },
    allFlights: [
      {
        flight_number: "UA3818",
        departure_airport: "KLAX",
        arrival_airport: "KSFO",
        departure_time: T0 + 30 * 60,
        arrival_time: T0 + 2 * HOUR,
      },
      {
        flight_number: "UA32",
        departure_airport: "KLAX",
        arrival_airport: "RJAA",
        departure_time: T0 + 18 * HOUR,
        arrival_time: T0 + 30 * HOUR,
      },
    ],
  });

  const ua32: AssignmentLogRow = {
    airline: "UA",
    flight_number: "UA32",
    dep_date: "2026-12-18",
    departure_airport: "KLAX",
    arrival_airport: "RJAA",
    tail_number: TAIL,
    starlink: 0,
    departure_time: T0 + 18 * HOUR,
    arrival_time: T0 + 30 * HOUR,
    first_seen: T0 - 6 * HOUR,
    last_seen: T0 - HOUR,
  };
  const reader = createReaderFactory(db)("UA");

  return {
    db,
    checks,
    deps: { checker, getFlights },
    dueAt: () =>
      (
        db.query("SELECT next_check_after FROM united_fleet WHERE tail_number = ?").get(TAIL) as {
          next_check_after: number;
        }
      ).next_check_after,
    async calendarRead() {
      const now = Math.floor(Date.now() / 1000);
      await loggedTailLookup([ua32])(reader, "32", "2026-12-18", 0, 0, now);
    },
  };
}

describe("a request that names a tail right after a failed check of it", () => {
  test("N13954, 18 Dec 2026: the next tick does not read the same page again", async () => {
    const c = seed();
    await runDiscoveryBatch(c.db, 1, c.deps);
    expect(c.checks).toEqual([{ at: T0, flight: "UA3818" }]);
    // The mismatch put the next check an hour off (±10%).
    expect(c.dueAt()).toBeGreaterThan(T0 + 0.85 * HOUR);

    at(T0 + 30);
    await c.calendarRead();
    expect(c.dueAt()).toBeGreaterThan(T0 + 0.85 * HOUR);

    at(T0 + DISCOVERY_BEAT);
    await runDiscoveryBatch(c.db, 1, c.deps);
    expect(c.checks).toHaveLength(1);
    c.db.close();
  });

  test("an unknown tail is held the same way", async () => {
    const c = seed({ status: "unknown" });
    await runDiscoveryBatch(c.db, 1, c.deps);
    at(T0 + 30);
    await c.calendarRead();
    at(T0 + DISCOVERY_BEAT);
    await runDiscoveryBatch(c.db, 1, c.deps);
    expect(c.checks).toHaveLength(1);
    c.db.close();
  });

  test("discovery's own back-off still brings the next check", async () => {
    const c = seed();
    await runDiscoveryBatch(c.db, 1, c.deps);
    const due = Math.ceil(c.dueAt());
    at(T0 + 30);
    await c.calendarRead();
    at(due);
    await runDiscoveryBatch(c.db, 1, c.deps);
    expect(c.checks.map((x) => x.at)).toEqual([T0, due]);
    c.db.close();
  });
});

describe("what still moves a tail up the queue", () => {
  test("a stale reading with no failed check since: the request makes it due", async () => {
    const c = seed();
    c.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(T0 + 10 * DAY_SEC, TAIL);
    await c.calendarRead();
    expect(c.dueAt()).toBe(T0);
    c.db.close();
  });

  test("a failed check more than a day old no longer holds it", async () => {
    const c = seed();
    await runDiscoveryBatch(c.db, 1, c.deps);
    c.db
      .query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?")
      .run(T0 + 10 * DAY_SEC, TAIL);
    at(T0 + DAY_SEC + 60);
    await c.calendarRead();
    expect(c.dueAt()).toBe(T0 + DAY_SEC + 60);
    c.db.close();
  });

  test("a clean check is no bar: the page named the tail itself", async () => {
    const c = seed({ pageShows: TAIL });
    await runDiscoveryBatch(c.db, 1, c.deps);
    // A clean read leaves verified_at fresh, so the request has nothing to queue.
    c.db
      .query("UPDATE united_fleet SET verified_at = ? WHERE tail_number = ?")
      .run(T0 - 12 * DAY_SEC, TAIL);
    at(T0 + 30);
    await c.calendarRead();
    expect(c.dueAt()).toBe(T0 + 30);
    c.db.close();
  });
});
