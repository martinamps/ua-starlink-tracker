/**
 * A look-up named a Starlink plane on a late flight, and the flight then slipped
 * past midnight onto another plane. The next look-up returns it under its new
 * date, where nothing answered for the old one: its page and calendar kept the
 * "Yes" until the first plane's own schedule was read again, hours later.
 *
 * Asked through /api/check-flight with a stand-in for the live source and the
 * clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { updateLastFlightCheck } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, cardHeadline, jsonOf, makeFreshDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const NOW = utc("2026-12-30T15:00:00Z");
const [EVE, NEW_YEAR] = ["2026-12-31", "2027-01-01"];
/** 11:10 PM on 31 December in San Francisco. */
const LEAVES = utc("2027-01-01T07:10:00Z");
const [STARLINK, OTHER] = ["N37001", "N37002"];
const YES = `Yes — UA1142 on Dec 31 has Starlink (${STARLINK}, verified)`;

interface Returned {
  hoursLater: number;
  tail: string | null;
  from?: string;
}

let db: Database;
let app: ReturnType<typeof createApp>;
const clock = (sec: number) => setSystemTime(new Date(sec * 1000));

beforeEach(() => {
  clock(NOW - HOUR);
  db = makeFreshDb();
  app = createApp(db);
  const read = { verifiedAt: NOW - 24 * HOUR };
  addPlane(db, STARLINK, "Starlink", { aircraft: "Airbus A321neo" });
  addFleet(db, STARLINK, "confirmed", { ...read, verifiedWifi: "Starlink" });
  addFleet(db, OTHER, "negative", { ...read, verifiedWifi: "Viasat" });
  updateLastFlightCheck(db, STARLINK, true);
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** Someone asks for `date` at `sec`, and the live source returns these departures. */
async function lookUp(date: string, sec: number, ...returned: Returned[]) {
  clock(sec);
  setAssignmentFetcher(async () =>
    returned.map(({ hoursLater, tail, from = "SFO" }) => ({
      origin: from,
      destination: "SYD",
      departure_time: LEAVES + hoursLater * HOUR,
      arrival_time: LEAVES + (hoursLater + 15) * HOUR,
      tail_number: tail,
      aircraft_model: null,
    }))
  );
  return jsonOf(app, `/api/check-flight?flight_number=UA1142&date=${date}`, UA);
}

const headline = async (date: string) =>
  cardHeadline((await bodyOf(app, `/check-flight/UA1142/${date}`, UA)).text);
const calendar = async (date: string) =>
  (await bodyOf(app, `/cal/UA1142/${date}.ics`, UA)).text
    .replace(/\r\n /g, "")
    .match(/SUMMARY:(.*)\r/)?.[1];

test.each([[NEW_YEAR], [EVE]])(
  "moved past midnight onto another plane, the old date loses its yes: asked for %s",
  async (asked) => {
    expect((await lookUp(EVE, NOW, { hoursLater: 0, tail: STARLINK })).hasStarlink).toBe(true);
    expect(await headline(EVE)).toBe(YES);
    expect(await calendar(EVE)).toContain(STARLINK);

    await lookUp(asked, NOW + HOUR, { hoursLater: 1.5, tail: OTHER });
    expect(await headline(EVE)).toStartWith("About 2% chance");
    expect(await calendar(EVE)).not.toMatch(/✅|N37001/);
  }
);

test("the old date's yes comes back with the plane", async () => {
  await lookUp(EVE, NOW, { hoursLater: 0, tail: STARLINK });
  await lookUp(NEW_YEAR, NOW + HOUR, { hoursLater: 1.5, tail: OTHER });
  await lookUp(EVE, NOW + 2 * HOUR, { hoursLater: 0, tail: STARLINK });
  expect(await headline(EVE)).toBe(YES);
});

test.each<[string, Returned[]]>([
  ["the same plane, moved with the flight", [{ hoursLater: 1.5, tail: STARLINK }]],
  ["no plane named at the new time", [{ hoursLater: 1.5, tail: null }]],
  ["the next evening's own flight", [{ hoursLater: 24, tail: OTHER }]],
  ["a morning flight more than a night later", [{ hoursLater: 9, tail: OTHER }]],
  ["the flight before it", [{ hoursLater: -24, tail: OTHER }]],
  ["a leg from another airport", [{ hoursLater: 1.5, tail: OTHER, from: "LAX" }]],
  [
    "the flight itself, beside another after midnight",
    [
      { hoursLater: 0, tail: STARLINK },
      { hoursLater: 5, tail: OTHER },
    ],
  ],
  [
    "its plane on one of two departures after midnight",
    [
      { hoursLater: 1.5, tail: OTHER },
      { hoursLater: 6, tail: STARLINK },
    ],
  ],
])("a look-up that returns %s takes no yes back", async (_, returned) => {
  await lookUp(EVE, NOW, { hoursLater: 0, tail: STARLINK });
  await lookUp(NEW_YEAR, NOW + HOUR, ...returned);
  expect(await headline(EVE)).toBe(YES);
  expect(await calendar(EVE)).toContain(STARLINK);
});

test("a flight known to have left keeps the plane it left on", async () => {
  await lookUp(EVE, NOW, { hoursLater: 0, tail: STARLINK });
  db.query("UPDATE flight_assignment_log SET departed_at = ?").run(LEAVES + 600);
  await lookUp(NEW_YEAR, LEAVES + HOUR, { hoursLater: 6, tail: OTHER });
  const row = db.query("SELECT withdrawn_at FROM flight_assignment_log WHERE tail_number = ?");
  expect(row.get(STARLINK)).toEqual({ withdrawn_at: null });
});

test("an airport logged as KSFO is the look-up's SFO", async () => {
  await lookUp(EVE, NOW, { hoursLater: 0, tail: STARLINK });
  db.query("UPDATE flight_assignment_log SET departure_airport = 'KSFO'").run();
  await lookUp(NEW_YEAR, NOW + HOUR, { hoursLater: 1.5, tail: OTHER });
  const row = db.query("SELECT withdrawn_at FROM flight_assignment_log WHERE tail_number = ?");
  expect(row.get(STARLINK)).toEqual({ withdrawn_at: NOW + HOUR });
});
