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
import { AIRLINES, enabledAirlines } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { logFlightAssignments } from "../src/database/assignment-log";
import { getObservationAnchor } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { untilWrite, writeQatar } from "../src/database/until-write";
import { ingestQatarSchedule } from "../src/scripts/qatar-schedule-ingester";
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

describe("what every flight page of a site repeats", () => {
  const listed = "N501UA";
  let db: Database;
  let reader: ReturnType<ReturnType<typeof createReaderFactory>>;
  const readsViasat = (now: number, daysListed: number) => {
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
       VALUES (?, 'united', ?, 0, 'Viasat', 1, 'UA')`
    ).run(listed, now - 60);
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Viasat', verified_at = ?, DateFound = ? WHERE TailNumber = ?"
    ).run(now - 60, isoDay(now - daysListed * DAY_SEC), listed);
  };
  const lists = () => ({
    unverified: [...reader.getUnverifiedTails()],
    count: reader.countStarlinkPlanes(),
    stats: reader.getFleetStats(),
    waiting: reader.getUnconfirmedListing(listed)?.last_read_wifi ?? null,
    recordsSince: reader.getOldestAssignmentDate(),
  });
  const queries = (run: () => unknown) => {
    const real = db.query.bind(db);
    let n = 0;
    db.query = ((sql: string) => {
      if (/FROM (starlink_planes|flight_assignment_log|flown_assignments)/.test(sql)) n++;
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
    addPlane(db, listed);
    addPlane(db, "N502UA", "Starlink");
  });
  afterEach(() => db.close());

  test("is read once until the next write", () => {
    const first = lists();
    expect(queries(() => expect(lists()).toEqual(first))).toBe(0);
    addFleet(db, "N777UA", "unknown");
    expect(queries(lists)).toBeGreaterThan(0);
  });

  test("a listing that waits is told for the day and the airline asked about", () => {
    const now = unixNow();
    readsViasat(now, 33);
    expect(reader.getUnconfirmedListing(listed, now - 10 * DAY_SEC)).not.toBeNull();
    expect(reader.getUnconfirmedListing(listed, now)).toBeNull();
    expect(
      createReaderFactory(db)("AS").getUnconfirmedListing(listed, now - 10 * DAY_SEC)
    ).toBeNull();
  });

  test("a plane read, listed or flown is in the very next page", () => {
    expect(lists()).toMatchObject({
      unverified: [listed],
      count: 2,
      stats: { mainline: { starlink: 2, unverified: 1 } },
      waiting: null,
      recordsSince: null,
    });

    const now = unixNow();
    readsViasat(now, 3);
    expect(lists()).toMatchObject({
      unverified: [],
      count: 1,
      stats: { mainline: { starlink: 1, unverified: 0 } },
      waiting: "Viasat",
    });

    db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(listed);
    expect(lists()).toMatchObject({ count: 1, waiting: null });

    const leg = { departure_airport: "ORD", arrival_airport: "GRR", flight_number: "UA5406" };
    const times = { departure_time: now + 3600, arrival_time: now + 7200 };
    logFlightAssignments(db, "UA", "N502UA", [{ ...leg, ...times }], now);
    expect(lists().recordsSince).not.toBeNull();
  });
});

describe("a write of Qatar's schedule read", () => {
  let db: Database;
  let reads: number;
  const kept = (pastQatar: boolean) => {
    const before = reads;
    untilWrite(db, "k", () => reads++, pastQatar);
    return reads === before;
  };
  const insert = () => db.query("INSERT INTO t VALUES (1)").run();
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("CREATE TABLE t (x INTEGER)");
    reads = 0;
    kept(true);
    kept(false);
  });

  test("ends the reads that go through Qatar's rows, and no others", () => {
    writeQatar(db, insert);
    expect([kept(true), kept(false)]).toEqual([true, false]);
    expect([kept(true), kept(false)]).toEqual([true, true]);
  });

  test("any other write ends both, before it and after it", () => {
    insert();
    writeQatar(db, insert);
    expect([kept(true), kept(false)]).toEqual([false, false]);
    writeQatar(db, insert);
    insert();
    expect([kept(true), kept(false)]).toEqual([false, false]);
    expect([kept(true), kept(false)]).toEqual([true, true]);
  });

  test("counts once inside another", () => {
    writeQatar(db, () => {
      insert();
      writeQatar(db, insert);
      insert();
    });
    expect(kept(true)).toBe(true);
    insert();
    expect(kept(true)).toBe(false);
  });

  test("hides no later write when it is undone", () => {
    const undone = db.transaction(() => {
      insert();
      throw new Error("undone");
    });
    expect(() => writeQatar(db, () => undone())).toThrow("undone");
    expect(kept(true)).toBe(true);
    insert();
    expect(kept(true)).toBe(false);
  });

  test("a write through another handle ends both", () => {
    const dir = mkdtempSync(join(tmpdir(), "until-write-"));
    const file = join(dir, "t.sqlite");
    db = new Database(file);
    db.exec("CREATE TABLE t (x INTEGER)");
    const other = new Database(file);
    kept(true);
    kept(false);
    other.query("INSERT INTO t VALUES (1)").run();
    expect([kept(true), kept(false)]).toEqual([false, false]);
    other.close();
    db.close();
    rmSync(dir, { recursive: true });
  });

  test("a whole read changes Qatar's own tables and meta rows alone", async () => {
    const site = makeFreshDb();
    addPlane(site, "N501UA");
    addFleet(site, "N777UA", "unknown");
    const leg = { departure_airport: "ORD", arrival_airport: "GRR", flight_number: "UA5406" };
    site
      .query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
         VALUES ('N501UA', ?, ?, ?, ?, ?, ?, 'UA')`
      )
      .run(leg.flight_number, leg.departure_airport, leg.arrival_airport, 2e9, 2e9 + 3600, 1);
    const others = () => {
      const tables = site
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'qatar_%' AND name <> 'sqlite_sequence'"
        )
        .all() as { name: string }[];
      return tables.map(({ name }) => [
        name,
        site
          .query(`SELECT * FROM "${name}"${name === "meta" ? " WHERE key NOT LIKE 'QR:%'" : ""}`)
          .all(),
      ]);
    };
    const before = others();
    await ingestQatarSchedule(
      site,
      async (origin, destination) => [
        {
          flightNumber: "7",
          equipmentCode: "77W",
          departureAirport: origin,
          arrivalAirport: destination,
          flightStatus: "SCHEDULED",
          scheduledDeparture: unixNow() + DAY_SEC,
          scheduledArrival: unixNow() + DAY_SEC + 3600,
        },
      ],
      undefined,
      { delayMs: 0, now: Date.now() }
    );
    expect(others()).toEqual(before);
    site.close();
  });

  test("a whole read leaves United's answers kept, and ends Qatar's", async () => {
    const site = makeFreshDb();
    const readerOf = createReaderFactory(site);
    const begun = { UA: 0, QR: 0 };
    let calls = 0;
    await ingestQatarSchedule(
      site,
      async (origin, destination) => {
        calls++;
        for (const scope of ["UA", "QR"] as const)
          readerOf(scope).untilWrite("k", () => begun[scope]++);
        const at = unixNow() + DAY_SEC;
        return [
          {
            flightNumber: `${calls}`,
            equipmentCode: "77W",
            departureAirport: origin,
            arrivalAirport: destination,
            flightStatus: "SCHEDULED",
            scheduledDeparture: at,
            scheduledArrival: at + 3600,
          },
        ];
      },
      undefined,
      { delayMs: 0, now: Date.now() }
    );
    expect(calls).toBeGreaterThan(100);
    expect(begun).toEqual({ UA: 1, QR: calls });
    site.close();
  });

  test("concerns nothing that is kept for the other airlines or the hub", () => {
    const site = snapshotInMemory();
    const asked: string[] = [];
    for (const name of ["query", "prepare"] as const) {
      const real = site[name].bind(site);
      site[name] = ((sql: string) => {
        asked.push(sql);
        return real(sql);
      }) as typeof site.query;
    }
    const others = enabledAirlines().filter((a) => a.code !== "QR");
    for (const scope of [...others.map((a) => a.code), "ALL" as const]) {
      const code = scope === "ALL" ? "UA" : scope;
      const reader = createReaderFactory(site)(scope);
      expect(reader.airlines).not.toContain("QR");
      getObservationAnchor(site, code);
      reader.getUnverifiedTails();
      reader.countStarlinkPlanes();
      reader.getFleetStats();
      reader.getUnconfirmedListing("N1");
      reader.getOldestAssignmentDate();
      const trip = site
        .query("SELECT origin AS a, destination AS b FROM flight_routes WHERE flight_number LIKE ?")
        .get(`${code}%`) as { a: string; b: string } | null;
      if (trip)
        planRoute(reader, trip.a, trip.b, {
          targetDateUnix: unixNow() + DAY_SEC,
          storedNo: plannerStoredNo(AIRLINES[code], reader),
        });
    }
    expect(asked.length).toBeGreaterThan(50);
    expect(asked.filter((sql) => /qatar_/.test(sql))).toEqual([]);
    site.close();
  });
});

test("one airline's reads are never another's", () => {
  const db = makeFreshDb();
  const readerOf = createReaderFactory(db);
  expect(readerOf("UA").untilWrite("k", () => 1)).toBe(1);
  expect(readerOf("AS").untilWrite("k", () => 2)).toBe(2);
  db.close();
});
