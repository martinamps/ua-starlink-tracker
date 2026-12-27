/**
 * Reads of a whole day or table are shared by the requests between two writes
 * (database/until-write.ts), and a write, by this process or another, is in the
 * very next answer. The route planner's searches share theirs that way.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AIRLINES } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { logFlightAssignments } from "../src/database/assignment-log";
import { getObservationAnchor } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { untilWrite } from "../src/database/until-write";
import { planRoute } from "../src/scripts/starlink-predictor";
import { flightDateWindow } from "../src/utils/airport-tz";
import { addFleet, addPlane, makeFreshDb, snapshotInMemory, utc } from "./helpers";

const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
afterEach(() => setSystemTime());

describe("untilWrite", () => {
  let db: Database;
  let reads: number;
  const count = (key = "all") =>
    untilWrite(db, key, () => {
      reads++;
      return (db.query("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;
    });
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("CREATE TABLE t (x INTEGER)");
    reads = 0;
  });

  test("reads once until this handle writes", () => {
    expect([count(), count(), count("other")]).toEqual([0, 0, 0]);
    expect(reads).toBe(2);
    db.query("INSERT INTO t VALUES (1)").run();
    expect([count(), count()]).toEqual([1, 1]);
    db.query("UPDATE t SET x = 2").run();
    count();
    db.query("DELETE FROM t WHERE x = 2").run();
    expect(count()).toBe(0);
    expect(reads).toBe(5);
  });

  test("reads again once another handle has written", () => {
    const dir = mkdtempSync(join(tmpdir(), "until-write-"));
    try {
      const path = join(dir, "db.sqlite");
      db = new Database(path);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER)");
      const other = new Database(path);
      expect([count(), count()]).toEqual([0, 0]);
      other.query("INSERT INTO t VALUES (1)").run();
      expect(count()).toBe(1);
      other.close();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps nothing it reads inside a transaction", () => {
    const undone = db.transaction(() => {
      db.query("INSERT INTO t VALUES (1)").run();
      expect(count()).toBe(1);
      throw new Error("undone");
    });
    expect(undone).toThrow("undone");
    expect(count()).toBe(0);
  });

  test("lets go after ten seconds, for reads that ask the clock too", () => {
    const at = Date.now();
    setSystemTime(new Date(at));
    count();
    setSystemTime(new Date(at + 9_000));
    count();
    expect(reads).toBe(1);
    setSystemTime(new Date(at + 10_000));
    count();
    expect(reads).toBe(2);
  });

  test("a caller's own dates can't pile up answers", () => {
    for (let i = 0; i < 32; i++) count(`d${i}`);
    count("d31");
    expect(reads).toBe(32);
    count("one more");
    count("d31");
    expect(reads).toBe(34);
  });
});

test("the newest observation is read again once a newer one is stored", () => {
  const db = makeFreshDb();
  const now = unixNow();
  const seen = (fn: string, at: number) =>
    db
      .query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, 'ORD', 'GRR', 3600, ?, ?, 1)`
      )
      .run(fn, at, at);
  seen("UA1", now - 60);
  expect(getObservationAnchor(db, "UA")).toBe(now - 60);
  expect(getObservationAnchor(db, "UA", now - 61)).toBe(0);
  seen("UA2", now - 30);
  seen("UA3", now + DAY_SEC);
  expect(getObservationAnchor(db, "UA")).toBe(now - 30);
  db.close();
});

describe("searches for one day", () => {
  const DATE = new Date(Date.now() + DAY_SEC * 1000).toISOString().slice(0, 10);
  const DEP = utc(`${DATE}T15:00:00Z`);
  let db: Database;
  let reader: ReturnType<ReturnType<typeof createReaderFactory>>;
  const plan = (from: string, to: string) =>
    planRoute(reader, from, to, {
      targetDateUnix: flightDateWindow(DATE)?.mid,
      storedNo: plannerStoredNo(AIRLINES.UA, reader),
    });
  const nonstop = (from: string, to: string) =>
    plan(from, to).itineraries.find((it) => it.via.length === 0)?.legs[0];
  const flies = (tail: string, fn: string, to: string, writtenAt: number) =>
    db
      .query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
         VALUES (?, ?, 'ORD', ?, ?, ?, ?, 'UA')`
      )
      .run(tail, fn, to, DEP, DEP + 3600, writtenAt);
  const queries = (run: () => unknown) => {
    const real = db.query.bind(db);
    let n = 0;
    db.query = ((sql: string) => {
      if (/FROM upcoming_flights|FROM flight_assignment_log/.test(sql)) n++;
      return real(sql);
    }) as typeof db.query;
    try {
      run();
    } finally {
      db.query = real;
    }
    return n;
  };

  beforeEach(() => {
    db = makeFreshDb();
    reader = createReaderFactory(db)("UA");
    addPlane(db, "N501UA", "Starlink", { aircraft: "Embraer E175" });
    addPlane(db, "N502UA", "Starlink", { aircraft: "Embraer E175" });
    flies("N501UA", "UA5406", "GRR", unixNow() - 600);
  });
  afterEach(() => db.close());

  test("a second search reads less than the first, and answers the same", () => {
    const first = plan("ORD", "GRR");
    expect(first.itineraries[0]?.legs[0]?.confirmed).toBe(true);
    const again = queries(() => expect(plan("ORD", "GRR")).toEqual(first));
    addPlane(db, "N503UA", null, { aircraft: "Embraer E175" });
    const afterWrite = queries(() => plan("ORD", "GRR"));
    expect(again).toBeLessThan(afterWrite);
  });

  test("a plane without Starlink on one day says nothing of another", () => {
    const later = new Date(Date.now() + 9 * DAY_SEC * 1000).toISOString().slice(0, 10);
    addFleet(db, "N777UA", "negative", { verifiedWifi: "Viasat", verifiedAt: unixNow() });
    const leg = { departure_airport: "ORD", arrival_airport: "GRR", flight_number: "UA5406" };
    const times = { departure_time: DEP, arrival_time: DEP + 3600 };
    db.query("UPDATE upcoming_flights SET departure_time = departure_time - 86400").run();
    logFlightAssignments(db, "UA", "N777UA", [{ ...leg, ...times }], unixNow());
    const storedNo = plannerStoredNo(AIRLINES.UA, reader);
    expect(storedNo("UA5406", DATE, unixNow())).toMatchObject([{ hasStarlink: false }]);
    expect(plannerStoredNo(AIRLINES.UA, reader)("UA5406", later, unixNow())).toBeNull();
  });

  test("a plane put on a flight is in the next search", () => {
    expect(nonstop("ORD", "GRR")?.confirmed).toBe(true);
    expect(nonstop("ORD", "MSN")).toBeUndefined();
    flies("N502UA", "UA5411", "MSN", unixNow());
    expect(nonstop("ORD", "MSN")?.confirmed).toBe(true);
  });

  test("a plane taken off a flight is gone from the next search", () => {
    expect(nonstop("ORD", "GRR")?.confirmed).toBe(true);
    db.query("DELETE FROM upcoming_flights WHERE tail_number = 'N501UA'").run();
    expect(nonstop("ORD", "GRR")?.confirmed).not.toBe(true);
  });
});

test("a search answers the same after others as it does alone", () => {
  const db = snapshotInMemory();
  const { at } = db
    .query("SELECT MAX(last_updated) AS at FROM upcoming_flights WHERE airline = 'UA'")
    .get() as { at: number };
  setSystemTime(new Date(at * 1000));
  const reader = createReaderFactory(db)("UA");
  const trips = db
    .query(
      `SELECT departure_airport AS a, arrival_airport AS b, COUNT(*) AS n FROM upcoming_flights
       WHERE airline = 'UA' GROUP BY 1, 2 ORDER BY n DESC, 1, 2 LIMIT 6`
    )
    .all() as { a: string; b: string }[];
  const asks = trips.flatMap(({ a, b }, i) =>
    [undefined, 0, 1, 2, 9].map((ahead, j) => ({ a, b, ahead, floor: (i + j) % 2 ? 0 : 0.6 }))
  );
  const ask = ({ a, b, ahead, floor }: (typeof asks)[number]) =>
    JSON.stringify(
      planRoute(reader, a, b, {
        targetDateUnix: ahead === undefined ? undefined : utc(isoDay(at)) + (ahead + 0.5) * DAY_SEC,
        storedNo: plannerStoredNo(AIRLINES.UA, reader),
        minLegProbability: floor,
      })
    );
  const alone = asks.map((q) => {
    db.query("UPDATE upcoming_flights SET last_updated = last_updated ").run();
    return ask(q);
  });
  expect(asks.map(ask)).toEqual(alone);
  expect(asks.map(ask)).toEqual(alone);
  expect(new Set(alone).size).toBeGreaterThan(asks.length / 2);
  db.close();
});

test("one airline's reads are never another's", () => {
  const db = makeFreshDb();
  const readerOf = createReaderFactory(db);
  expect(readerOf("UA").untilWrite("k", () => 1)).toBe(1);
  expect(readerOf("AS").untilWrite("k", () => 2)).toBe(2);
  db.close();
});
