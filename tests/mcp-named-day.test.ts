/**
 * search_starlink_flights asked about a day. The list holds 100 rows at most,
 * so at a busy airport "tomorrow" was out of reach, its rows printed the UTC
 * day, and a date sent was ignored. Seen live on 22 Dec 2026 at Denver, where
 * 32 of 100 rows were printed a day late.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { createReaderFactory } from "../src/database/reader";
import { makeSyntheticDb, mcpDirect, toolText } from "./helpers";

const NOW = Date.parse("2026-12-22T18:51:00Z");
let db: Database;
let factory: ReturnType<typeof createReaderFactory>;
const at = (iso: string) => Date.parse(iso) / 1000;

beforeAll(() => {
  setSystemTime(new Date(NOW));
  db = makeSyntheticDb();
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline) VALUES ('B738','StrLnk','2026-01-01','N900ZZ','United Airlines','mainline','Starlink','UA')`
  ).run();
  const add = (fn: string, d: number, from = "DEN") =>
    db
      .query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline) VALUES ('N900ZZ', ?, ?, 'GUM', ?, ?, ?, 'UA')`
      )
      .run(fn, from, d, d + 7200, NOW / 1000);
  for (let i = 0; i < 110; i++) add(`UA${1000 + i}`, at("2026-12-22T19:00:00Z") + i * 60);
  add("UA2001", at("2026-12-23T00:31:00Z")); // 5:31 PM on the 22nd in Denver
  add("UA2002", at("2026-12-23T18:00:00Z"));
  add("UA2003", at("2026-12-24T18:00:00Z")); // the first of that day to be assigned
  add("UA2004", at("2026-12-26T18:00:00Z"), "ORD"); // stretches the horizon for all
  factory = createReaderFactory(db);
});
afterAll(() => {
  setSystemTime();
  db.close();
});

const call = async (a: Record<string, unknown>) =>
  toolText(
    await mcpDirect("UA", factory, "tools/call", { name: "search_starlink_flights", arguments: a })
  );

describe("search by day", () => {
  test("tomorrow's flights can be reached at a busy airport", async () => {
    const { text } = await call({ origin: "DEN", date: "2026-12-23", limit: 100 });
    expect(text).toContain("UA2002");
    expect(text).not.toContain("UA2001");
    expect(text).not.toContain("UA1000");
  });
  test("a row says its local day", async () => {
    const { text } = await call({ origin: "DEN", date: "2026-12-22", limit: 100 });
    expect(text).toContain("Found 111 ");
    expect(text).toContain("departure date 2026-12-22");
  });
  test("a day with none says which day, not the next two", async () => {
    const { text } = await call({ origin: "DEN", date: "2027-01-02" });
    expect(text).toContain("for DEN on 2027-01-02.");
    expect(text).toContain("predict_route_starlink");
  });
  test("a day with rows elsewhere and none here is not called a day without Starlink", async () => {
    for (const args of [{ origin: "DEN" }, { destination: "LAX" }]) {
      const { text } = await call({ ...args, date: "2026-12-26" });
      expect(text).toContain("found yet for");
      expect(text).toContain("only about two days ahead");
      expect(text).toContain("the list for 2026-12-26 is incomplete or not published yet");
      expect(text).not.toContain("through ~");
    }
  });
  test("a day only partly filled says the list is incomplete", async () => {
    const { text } = await call({ origin: "DEN", date: "2026-12-24" });
    expect(text).toContain("Found 1 scheduled Starlink flight for DEN on 2026-12-24 so far");
    expect(text).toContain("the list for 2026-12-24 is still incomplete");
    expect(text).not.toContain("through ~");
  });
  test("today and tomorrow keep the schedule's own reach", async () => {
    for (const date of ["today", "tomorrow", "2026-12-23"]) {
      const { text } = await call({ origin: "DEN", date });
      expect(text).toContain("Schedule data extends through ~2026-12-26");
      expect(text).not.toContain("two days ahead");
      expect(text).not.toContain("so far");
    }
  });
  test("a past day says that it is past", async () => {
    for (const args of [{ origin: "DEN" }, { destination: "GUM" }]) {
      const { text } = await call({ ...args, date: "2026-12-21" });
      expect(text).toContain("2026-12-21 is past");
      expect(text).not.toContain("found");
    }
  });
  test("a day is past at the airport asked for, not in UTC", async () => {
    setSystemTime(new Date("2026-12-24T03:00:00Z")); // 8 PM on the 23rd in Denver
    try {
      for (const args of [{ origin: "DEN" }, { destination: "LAX" }]) {
        const { text } = await call({ ...args, date: "2026-12-23" });
        expect(text).toContain("on 2026-12-23");
        expect(text).not.toContain("is past");
      }
    } finally {
      setSystemTime(new Date(NOW));
    }
  });
  test("a limit below 1 is read as none, not an error", async () => {
    for (const limit of [0.5, 0, -3]) {
      const { text, isError } = await call({ origin: "DEN", limit });
      expect(isError).toBeFalsy();
      expect(text).toContain("(showing 20)");
    }
  });
  test("a date we can't read is refused, not ignored", async () => {
    const { text, isError } = await call({ origin: "DEN", date: "someday" });
    expect(isError).toBe(true);
    expect(text).not.toContain("Found");
  });
  test("a cut list says so", async () => {
    const { text } = await call({ origin: "DEN", limit: 100 });
    expect(text).toContain("13 later departures are not shown");
    expect(text).toContain("pass any of: date (YYYY-MM-DD), a destination.");
  });
});
