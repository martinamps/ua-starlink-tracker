import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  FLOWN_REPORTS_DDL,
  LAUNCH_TEST_REPORTS,
  dropLaunchTestReports,
  flownReportCounts,
} from "../src/database/flown-reports";

const T = LAUNCH_TEST_REPORTS;

function insert(db: Database, over: Partial<Record<string, string | number>> = {}) {
  const r = {
    airline: T.airline,
    flight_number: T.flightNumber,
    dep_date: T.depDate,
    origin: T.origin,
    destination: "PSP",
    tail_number: T.tail,
    our_answer: T.ourAnswer,
    said: T.said,
    reported_hour: T.reportedHour,
    ...over,
  };
  db.query(
    `INSERT INTO flown_reports
       (airline, flight_number, dep_date, origin, destination, tail_number, our_answer, said, reported_hour)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.airline,
    r.flight_number,
    r.dep_date,
    r.origin,
    r.destination,
    r.tail_number,
    r.our_answer,
    r.said,
    r.reported_hour
  );
}

function fresh(): Database {
  const db = new Database(":memory:");
  db.exec(FLOWN_REPORTS_DDL);
  return db;
}

describe("dropLaunchTestReports", () => {
  test("drops the two test rows and leaves the leg's count empty", () => {
    const db = fresh();
    insert(db);
    insert(db);
    expect(dropLaunchTestReports(db)).toBe(2);
    expect(flownReportCounts(db, T.airline, T.flightNumber, T.depDate).size).toBe(0);
  });

  test("never takes more than two rows, even if a third matches", () => {
    const db = fresh();
    insert(db);
    insert(db);
    insert(db);
    expect(dropLaunchTestReports(db)).toBe(2);
    expect(flownReportCounts(db, T.airline, T.flightNumber, T.depDate).get(T.origin)).toEqual({
      had: 1,
      didnt: 0,
    });
  });

  test("leaves any row that differs in one pinned column", () => {
    const db = fresh();
    const others: Partial<Record<string, string | number>>[] = [
      { reported_hour: T.reportedHour + 3600 },
      { said: "didnt" },
      { origin: "PSP" },
      { dep_date: "2026-11-26" },
      { tail_number: "N87365" },
      { our_answer: "yes" },
      { airline: "AS" },
      { flight_number: "UA5213" },
    ];
    for (const o of others) insert(db, o);
    expect(dropLaunchTestReports(db)).toBe(0);
    const n = db.query("SELECT COUNT(*) AS n FROM flown_reports").get() as { n: number };
    expect(n.n).toBe(others.length);
  });

  test("the pinned hour is 05:00Z on 3 Dec 2026", () => {
    expect(new Date(T.reportedHour * 1000).toISOString()).toBe("2026-12-03T05:00:00.000Z");
  });
});
