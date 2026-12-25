/**
 * Cancelled legs in answers about more than one leg: asked for the whole trip,
 * an answer for its first leg says that the next is cancelled; a leg listed as
 * cancelled isn't softened to "may be" by one beside it that only may be.
 *
 * Seeded on a fresh database with the clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { updateFlights } from "../src/database/database";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const NOW = utc("2026-12-24T12:00:00Z");
const DATE = "2026-12-24";
const FN = "UA540";
/** EWR to DEN at 1 PM and DEN to SFO at 4 PM, each on its own clock. */
const FIRST = { from: "EWR", to: "DEN", at: utc("2026-12-24T18:00:00Z") };
const SECOND = { from: "DEN", to: "SFO", at: utc("2026-12-24T23:00:00Z") };
type Leg = typeof FIRST;

let db: Database;
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const tail of ["N1YES", "N2YES"]) {
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: NOW - DAY });
  }
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const api = (more = "") =>
  jsonOf(createApp(db), `/api/check-flight?flight_number=${FN}&date=${DATE}${more}`, UA);
const page = async (more = "") =>
  readableText((await bodyOf(createApp(db), `/check-flight/${FN}/${DATE}${more}`, UA)).text);

/** Off by one plane's own list, which alone makes it "may be". */
function maybeOff({ from, to, at }: Leg) {
  const flight = {
    flight_number: FN,
    departure_airport: from,
    arrival_airport: to,
    departure_time: at,
    arrival_time: at + 2 * HOUR,
  };
  updateFlights(db, "N2YES", [flight]);
  updateFlights(db, "N2YES", [{ ...flight, cancelled: true }]);
}

/** Off by a lookup of the number itself, which is sure. */
async function listedOff({ from, to, at }: Leg) {
  const found = {
    origin: from,
    destination: to,
    departure_time: at,
    arrival_time: at + 2 * HOUR,
    tail_number: null,
    aircraft_model: null,
    cancelled: true,
  };
  setAssignmentFetcher((async () => [found]) as unknown as Parameters<
    typeof setAssignmentFetcher
  >[0]);
  await api(`&origin=${from}&destination=${to}`);
  setAssignmentFetcher(async () => []);
}

describe("asked for the whole trip of a number whose second leg is off", () => {
  beforeEach(() =>
    addFlight(db, "N1YES", FN, FIRST.from, FIRST.at, {
      arrivalAirport: FIRST.to,
      lastUpdated: NOW - HOUR,
    })
  );
  const WHOLE = "&origin=EWR&destination=SFO";
  const SAID = "Its DEN → SFO leg may be cancelled. Check with United.";

  test("the yes for the first leg says so, on every surface", async () => {
    maybeOff(SECOND);
    const body = await api(WHOLE);
    expect(body).toMatchObject({
      hasStarlink: true,
      cancelled_legs: [{ origin: "DEN", destination: "SFO", confirmed: false }],
    });
    expect(body.message).toContain("this answer is for its EWR → DEN leg only");
    expect(body.message).toContain(SAID);
    expect(await page("?origin=EWR&destination=SFO")).toContain(SAID);
    const { text } = await mcpTool(createApp(db), UA, "check_flight", {
      flight_number: FN,
      date: DATE,
      origin: "EWR",
      destination: "SFO",
    });
    expect(text).toContain(SAID);
  });

  test("asked for the leg that flies, the answer leaves the other out", async () => {
    maybeOff(SECOND);
    const body = await api("&origin=EWR&destination=DEN");
    expect(body.hasStarlink).toBe(true);
    expect("cancelled_legs" in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain("cancelled");
  });
});

describe("one leg listed as cancelled, the next only maybe", () => {
  const WORDS =
    "EWR → DEN on 2026-12-24 is listed as cancelled and DEN → SFO may be cancelled. One plane's schedule says so, but another plane may fly it. Check with United.";

  test("the answer gives each its own words", async () => {
    maybeOff(SECOND);
    await listedOff(FIRST);
    const body = await api();
    expect(body).toMatchObject({ possibly_cancelled: true, message: `${FN} ${WORDS}` });
    const text = await page();
    expect(text).toContain(
      "EWR → DEN on Dec 24 is listed as cancelled and DEN → SFO may be cancelled"
    );
  });

  test("so does an answer for a third leg that flies", async () => {
    maybeOff(SECOND);
    await listedOff(FIRST);
    addFlight(db, "N1YES", FN, "SFO", utc("2026-12-25T04:00:00Z"), {
      arrivalAirport: "SEA",
      lastUpdated: NOW - HOUR,
    });
    const body = await api();
    expect(body.hasStarlink).toBe(true);
    expect(body.message).toContain(
      "Its EWR → DEN leg is listed as cancelled and its DEN → SFO leg may be cancelled. Check with United."
    );
  });

  test("and the record of a day that is over", async () => {
    maybeOff(SECOND);
    await listedOff(FIRST);
    addFlight(db, "N1YES", FN, "SFO", utc("2026-12-25T04:00:00Z"), {
      arrivalAirport: "SEA",
      lastUpdated: NOW - HOUR,
    });
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, 'SFO', 'SEA', 'N1YES', 1, ?, ?, ?, ?)`
    ).run(
      FN,
      DATE,
      utc("2026-12-25T04:00:00Z"),
      utc("2026-12-25T06:00:00Z"),
      NOW - HOUR,
      utc("2026-12-25T04:00:00Z")
    );
    setSystemTime(new Date((NOW + 3 * DAY) * 1000));
    expect(await page()).toContain(
      "The EWR → DEN leg was listed as cancelled and the DEN → SFO leg may have been cancelled that day."
    );
  });
});
