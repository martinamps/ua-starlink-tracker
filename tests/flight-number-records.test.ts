/**
 * No page may doubt a flight number that any stored record of ours holds. The
 * list of those records is checked against the schema, so a new table with a
 * flight number can't be left out, and each is tried alone: a number that only
 * it holds, long ago, is questioned on neither flight page.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, type AirlineCode, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { utcDay } from "../src/database/chart-bounds";
import { FLIGHT_NUMBER_RECORDS } from "../src/database/flight-number-records";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { neverSeen, unseenFlight } from "../src/server/unseen-flight";
import { bodyOf, makeFreshDb, readableText } from "./helpers";

const now = Math.floor(Date.now() / 1000);
const day = (n: number) => utcDay((now + n * DAY_SEC) * 1000);
/** Past every window: the sweep's 90 days, the flown record's year. */
const LONG_AGO = now - 400 * DAY_SEC;
const HOLDS_A_FLIGHT = /flight|callsign/i;
const NOT_THE_NUMBER = /date|status/i;

/** The other columns that hold a flight number, and why each isn't asked. */
const NOT_ASKED: Readonly<Record<string, string>> = {
  "passenger_reports.claimed_flight": "a visitor's word",
  "flown_reports.flight_number": "a visitor's word",
  "speed_unplaced_flights.flight_number": "a visitor's word",
  "flight_notice_subscriptions.flight_number": "a visitor's word",
  "day_ahead_answers.flight_number":
    "copied from upcoming_flights and flight_assignment_log, and gone before flown_assignments",
  "adsb_observations.assigned_flight": "copied from upcoming_flights",
  "adsb_observations.callsign":
    "a radio callsign, not always the flight number; United's that are go to adsb_flight_draws",
};

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

let db: Database;
let app: ReturnType<typeof createApp>;

const columns = (table: string) =>
  db.query("SELECT * FROM pragma_table_info(?)").all(table) as Column[];

/** One row holding `fn`, every time in it `at`, whatever else the table asks for. */
function insertInto(table: string, column: string, fn: string, at: number, airline = "UA"): void {
  const known: Record<string, string> = {
    [column]: fn,
    airline,
    tail_number: `N${fn}`,
    TailNumber: `N${fn}`,
    origin: "DEN",
    departure_airport: "DEN",
    destination: "SBA",
    arrival_airport: "SBA",
    source: "united",
  };
  const row = columns(table)
    .filter((c) => c.name in known || /_at$|_time$|^(first|last)_seen/.test(c.name) || c.notnull)
    .filter((c) => c.name !== "id")
    .map(
      (c) => [c.name, known[c.name] ?? (c.type === "INTEGER" ? at : utcDay(at * 1000))] as const
    );
  db.query(
    `INSERT INTO ${table} (${row.map(([name]) => name).join(", ")})
     VALUES (${row.map(() => "?").join(", ")})`
  ).run(...row.map(([, value]) => value));
}

const reader = (code: AirlineCode) => createReaderFactory(db)(code);
const doubted = (code: AirlineCode, fn: string) => neverSeen(AIRLINES[code], reader(code), fn);
const page = async (path: string) => {
  const { status, text } = await bodyOf(app, `/check-flight/${path}`, SITES.united.canonicalHost);
  expect(status).toBe(200);
  return readableText(text);
};

beforeAll(() => setSystemTime(new Date(now * 1000)));
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  // Something seen of each airline, or nothing is said of any number.
  for (const [code, fn] of [
    ["UA", "UA1"],
    ["AS", "AS1"],
    ["QR", "QR1"],
  ]) {
    insertInto("flight_routes", "flight_number", fn, now - 3600);
    insertInto("upcoming_flights", "flight_number", fn, now - 3600, code);
  }
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

test("every column that holds a flight number is asked, or says why not", () => {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  const held = tables.flatMap(({ name: table }) =>
    columns(table)
      .filter(
        (c) => c.type === "TEXT" && HOLDS_A_FLIGHT.test(c.name) && !NOT_THE_NUMBER.test(c.name)
      )
      .map((c) => `${table}.${c.name}`)
  );
  const asked = FLIGHT_NUMBER_RECORDS.map((r) => `${r.table}.${r.column ?? "flight_number"}`);
  expect([...asked, ...Object.keys(NOT_ASKED)].sort()).toEqual(held.sort());
});

describe("a number that one record alone holds", () => {
  test.each(FLIGHT_NUMBER_RECORDS.map((r) => [r.table, r] as const))("%s", async (table, r) => {
    const code = table.startsWith("qatar") ? "QR" : "UA";
    const fn = `${code}2977`;
    expect(doubted(code, fn)).toBe(true);
    insertInto(table, r.column ?? "flight_number", fn, LONG_AGO, code);
    expect(doubted(code, fn)).toBe(false);
    expect(doubted(code, `${code}2976`)).toBe(true);
    if (code !== "UA") return;
    for (const path of [fn, `${fn}/${day(20)}`]) {
      expect(await page(path)).not.toMatch(/the number is right/i);
    }
  });
});

test("the controls: a number that no record holds is questioned on both pages", async () => {
  for (const path of ["UA2977", `UA2977/${day(20)}`]) {
    expect(await page(path)).toMatch(/the number is right/i);
  }
});

test("a check that met another plane still met the flight", () => {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, flight_number, error, airline)
     VALUES ('N28987', 'united', ?, 'UA2983', 'Aircraft mismatch: flight has N27213', 'UA')`
  ).run(LONG_AGO);
  expect(doubted("UA", "UA2983")).toBe(false);
});

describe("a regional operator's code", () => {
  test("another airline's route under it shows nothing of ours", () => {
    insertInto("flight_routes", "flight_number", "OO3377", LONG_AGO);
    insertInto("upcoming_flights", "flight_number", "OO3377", LONG_AGO, "AS");
    expect(doubted("UA", "UA3377")).toBe(true);
    expect(doubted("AS", "AS3377")).toBe(false);
  });

  test("our own page for the number outlasts the schedule that named the airline", () => {
    insertInto("flight_routes", "flight_number", "OO3377", LONG_AGO);
    expect(doubted("UA", "UA3377")).toBe(true);
    insertInto("flight_page_answers", "flight_number", "UA3377", LONG_AGO);
    expect(doubted("UA", "UA3377")).toBe(false);
  });
});

test("a type rule's page says when a record last showed the number", () => {
  const unseen = (fn: string) => unseenFlight(AIRLINES.AS, reader("AS"), fn);
  expect(unseen("AS5000")).toEqual({ lastSeen: null });
  insertInto("starlink_verification_log", "flight_number", "AS5000", LONG_AGO, "AS");
  expect(unseen("AS5000")).toEqual({ lastSeen: LONG_AGO });
  insertInto("starlink_verification_log", "flight_number", "AS5000", now - DAY_SEC, "AS");
  expect(unseen("AS5000")).toBeNull();
});
