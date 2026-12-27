/**
 * A number whose first leg has landed: the plane's schedule no longer holds
 * that leg, so an answer for the next one has no plane to name on it. It says
 * that the leg has left, never that its plane is still to come, and gives it
 * no odds.
 *
 * Seeded through the real writers with the clock pinned; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { updateFlights } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  bodyOf,
  jsonIsland,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DATE = "2026-12-24";
const FN = "UA540";
/** EWR to DEN at 8 AM and DEN to SFO at noon, each on its own clock. */
const FIRST = utc("2026-12-24T13:00:00Z");
const leg = (from: string, to: string, departure_time: number) => ({
  flight_number: FN,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 2 * HOUR,
});
const A = leg("EWR", "DEN", FIRST);
const B = leg("DEN", "SFO", FIRST + 6 * HOUR);
const clock = (at: number) => setSystemTime(new Date(at * 1000));

let db: Database;
beforeEach(() => {
  clock(FIRST - 2 * HOUR);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** The plane is read before the first leg, in the air on it if `seen`, and after it landed. */
function flownFirst(tail: string, seen = true) {
  updateFlights(db, tail, [A, B]);
  if (seen) {
    clock(FIRST + HOUR);
    updateFlights(db, tail, [A, B]);
    noteLeftDepartures(db, ["UA"], [{ ...A, departed_at: FIRST + 600 }], FIRST + HOUR, tail);
  }
  clock(FIRST + 3.5 * HOUR);
  updateFlights(db, tail, [B]);
}

const api = () => jsonOf(createApp(db), `/api/check-flight?flight_number=${FN}&date=${DATE}`, UA);
const dated = async () => (await bodyOf(createApp(db), `/check-flight/${FN}/${DATE}`, UA)).text;
const mcp = async () =>
  (await mcpTool(createApp(db), UA, "check_flight", { flight_number: FN, date: DATE })).text;

function listed() {
  addPlane(db, "N1YES", "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, "N1YES", "confirmed", { verifiedWifi: "Starlink", verifiedAt: FIRST - 24 * HOUR });
}

test("a yes for the next leg says the first has left, on every surface", async () => {
  listed();
  flownFirst("N1YES");
  const body = await api();
  expect(body.hasStarlink).toBe(true);
  expect(body.legs).toMatchObject([
    { origin: "EWR", destination: "DEN", tail_number: null, left: true },
    { origin: "DEN", destination: "SFO", tail_number: "N1YES" },
  ]);
  expect("probability" in (body.legs as object[])[0]).toBe(false);
  const html = await dated();
  const said = "has Starlink on DEN → SFO (N1YES, verified); EWR → DEN has already left";
  for (const text of [readableText(html), await mcp()]) {
    expect(text).toContain(said);
    expect(text).not.toContain("no aircraft for EWR → DEN");
  }
  const ctx: AnswerContext = {
    ...jsonIsland<AnswerContext>(html, "check-flight-config"),
    nowSec: FIRST + 4 * HOUR,
    zoneFor: () => undefined,
  };
  const card = readableText(renderFlightAnswer(body as CheckFlightBody, ctx).html);
  expect(card).toMatch(/Newark → Denver<[\s\S]*?>Has left<[\s\S]*?>Denver → San Francisco</);
  expect(card).not.toContain("Not known to us yet");
});

test("with no read that showed it gone, it may be late with another plane to come", async () => {
  listed();
  flownFirst("N1YES", false);
  const body = await api();
  expect("left" in (body.legs as object[])[0]).toBe(false);
  expect(await mcp()).toContain("we have no aircraft for EWR → DEN yet");
});
