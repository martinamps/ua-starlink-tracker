/**
 * What a stored answer may say, beyond the ten states of one-answer.test.ts: the
 * plane that a later look-up took off, two sightings of different ages, a flight
 * that has left, and the words of an answer that no live look-up gave.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { type CheckAnyBody, checkAnyLead } from "../src/client/flight-search";
import { logFlightAssignments, logResolvedAssignments } from "../src/database/assignment-log";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2026-12-27T18:00:00Z");
const DATE = "2026-12-28";
const TODAY = "2026-12-27";
const DEPARTS = utc(`${DATE}T21:00:00Z`);

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  app = createApp(db);
});
beforeEach(() => {
  setAssignmentFetcher(async () => {
    throw new Fr24UnavailableError("shed: budget");
  });
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

type Rows = Parameters<typeof updateFlights>[2];

function plane(tail: string, aircraftType: string, wifi: "Starlink" | "Viasat", airline = "UA") {
  const verified = { airline, aircraftType, verifiedWifi: wifi, verifiedAt: NOW - DAY };
  addFleet(db, tail, wifi === "Starlink" ? "confirmed" : "negative", verified);
  if (wifi === "Starlink") addPlane(db, tail, wifi, { airline, aircraft: aircraftType });
}

/** The plane's own schedule, read at `sec`. */
function poll(tail: string, sec: number, rows: Rows = []) {
  setSystemTime(new Date(sec * 1000));
  updateFlights(db, tail, rows);
  updateLastFlightCheck(db, tail, true);
  setSystemTime(new Date(NOW * 1000));
}

const leg = (from: string, to: string, departs: number) => ({
  departure_airport: from,
  arrival_airport: to,
  departure_time: departs,
  arrival_time: departs + 2 * HOUR,
});

/** A look-up named the plane on the leg, `hoursAgo`. */
function named(fn: string, tail: string, on: ReturnType<typeof leg>, hoursAgo: number) {
  const { departure_airport: origin, arrival_airport: destination, ...times } = on;
  const row = { tail_number: tail, origin, destination, ...times };
  logResolvedAssignments(db, ["UA", "AS"], fn, [row], NOW - hoursAgo * HOUR);
}

const api = (fn: string, date = DATE, host = UA) =>
  jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${date}`, host);
const tool = async (fn: string, date = DATE) =>
  (await mcpTool(app, UA, "check_flight", { flight_number: fn, date })).text;
const calendar = async (fn: string, date = DATE, host = UA) =>
  (await bodyOf(app, `/cal/${fn}/${date}.ics`, host)).text.replace(/\r\n[ \t]/g, "");

test("a plane that a later look-up took off gives no older plane's no back", async () => {
  plane("N201UA", "Airbus A319-132", "Viasat");
  plane("N202UA", "Airbus A319-132", "Viasat");
  named("UA501", "N201UA", leg("IAH", "MSY", DEPARTS), 4);
  named("UA501", "N202UA", leg("IAH", "MSY", DEPARTS), 2);
  db.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE tail_number = 'N202UA'").run(
    NOW - HOUR
  );
  expect((await api("UA501")).hasStarlink).toBeNull();
  expect(await calendar("UA501")).toMatch(/SUMMARY:UA501 .*chance of Starlink/);
});

test("two planes seen at different times: the answer gives the older time", async () => {
  plane("N203SY", "Embraer E175LR", "Starlink");
  plane("N204SY", "Embraer E175LR", "Starlink");
  poll("N203SY", NOW - 8 * HOUR);
  poll("N204SY", NOW - 8 * HOUR);
  named("UA502", "N203SY", leg("IAH", "MSY", DEPARTS), 1);
  named("UA502", "N204SY", leg("MSY", "ORD", DEPARTS + 4 * HOUR), 3);
  const own = await api("UA502");
  expect(own.flights).toHaveLength(2);
  expect(own.read_back).toEqual({ seen_at: NOW - 3 * HOUR, lookup: "busy" });
});

test("a leg from the schedule beside one from a look-up is no look-up's answer", async () => {
  plane("N205SY", "Embraer E175LR", "Starlink");
  plane("N206SY", "Embraer E175LR", "Starlink");
  poll("N205SY", NOW - HOUR, [{ flight_number: "UA503", ...leg("IAH", "MSY", DEPARTS) }]);
  poll("N206SY", NOW - 8 * HOUR);
  named("UA503", "N206SY", leg("MSY", "ORD", DEPARTS + 4 * HOUR), 3);
  const own = await api("UA503");
  expect(own.flights).toHaveLength(2);
  expect(own).not.toHaveProperty("read_back");
});

test("a flight that left today on a listed plane: when we saw it, and no live look-up", async () => {
  plane("N207SY", "Embraer E175LR", "Starlink");
  const left = NOW - 4 * HOUR;
  const row = { flight_number: "UA504", ...leg("IAH", "MSY", left) };
  poll("N207SY", left - HOUR, [row]);
  poll("N207SY", NOW - HOUR);
  db.query("UPDATE flight_assignment_log SET departed_at = ? WHERE tail_number = 'N207SY'").run(
    left + 300
  );
  const own = await api("UA504", TODAY);
  expect(own.hasStarlink).toBe(true);
  expect(own.read_back).toEqual({ seen_at: left + 300, lookup: "busy" });
  const text = await tool("UA504", TODAY);
  expect(text).toContain("this is from our last one");
  expect(text).not.toContain("via live tail lookup");
});

test("an assistant isn't told that a no from an earlier look-up is firm", async () => {
  plane("N208UA", "Airbus A319-132", "Viasat");
  named("UA505", "N208UA", leg("IAH", "MSY", DEPARTS), 20);
  const text = await tool("UA505");
  expect(text).toContain("Aircraft swaps can happen.");
  expect(text).not.toContain("currently firm");
});

test("a refused look-up of an Alaska number is called busy too", async () => {
  plane("N640QX", "Embraer E175LR", "Starlink", "AS");
  poll("N640QX", NOW - 8 * HOUR);
  named("AS2101", "N640QX", leg("SEA", "GEG", DEPARTS), 2);
  const own = await api("AS2101", DATE, AS);
  expect(own).toMatchObject({ hasStarlink: true, confidence: "type" });
  expect(own.read_back).toEqual({ seen_at: NOW - 2 * HOUR, lookup: "busy" });
});

const FLOWN = "2026-12-24";
const FLEW = utc(`${FLOWN}T18:00:00Z`);
function flew(fn: string, tail: string, from: string, to: string, hoursBefore: number, nth = 0) {
  const departs = FLEW + nth * 4 * HOUR;
  const seen = departs - hoursBefore * HOUR;
  const row = { flight_number: fn, ...leg(from, to, departs) };
  logFlightAssignments(db, "UA", tail, [row], seen, seen, "poll");
}

test("a plane without Starlink last seen long before it left was only assigned", async () => {
  plane("N209UA", "Airbus A319-132", "Viasat");
  flew("UA506", "N209UA", "IAH", "MSY", 5);
  expect(await calendar("UA506", FLOWN)).toContain("was assigned a plane without Starlink: N209UA");
});

test("one leg last seen long before it left: no tick for the two", async () => {
  plane("N210SY", "Embraer E175LR", "Starlink");
  flew("UA507", "N210SY", "IAH", "MSY", 1);
  flew("UA507", "N210SY", "MSY", "ORD", 5, 1);
  const title = (await calendar("UA507", FLOWN)).match(/SUMMARY:.*/)?.[0];
  expect(title).toContain("was assigned a Starlink plane");
  expect(title).not.toContain("✅");
});

test("a Hawaiian plane on our list alone is likely, on the hub's label", () => {
  const body = { airline: "Hawaiian Airlines", hasStarlink: true, confidence: "likely" };
  expect(checkAnyLead(body as unknown as CheckAnyBody, false)?.label).toBe("Likely Starlink");
});
