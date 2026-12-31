/**
 * A yes or no for some of a number's legs, where another leg is cancelled. The
 * answer names its own leg, as beside any other, and says that the cancelled
 * one is or may be cancelled: never that it may fly, has no aircraft yet, or
 * has odds, though the number flew it beside the others all week.
 *
 * Seeded on a fresh database with the clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { checkAnyLead } from "../src/client/flight-search";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonIsland,
  jsonOf,
  legRows,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const NOW = utc("2026-12-24T12:00:00Z");
const DATE = "2026-12-24";
const FN = "UA1621";
const YES = "N1YES";
const NO = "N1NEG";
/** LAX to MCO at noon, MCO to SFO at 5 PM and SFO to SEA at 9 PM, all on the 24th. */
const LEGS = [
  ["LAX", "MCO", utc("2026-12-24T20:00:00Z")],
  ["MCO", "SFO", utc("2026-12-24T22:00:00Z")],
  ["SFO", "SEA", utc("2026-12-25T05:00:00Z")],
] as const;

const wire = (i: number, over: Record<string, unknown> = {}) => ({
  flight_number: FN,
  departure_airport: LEGS[i][0],
  arrival_airport: LEGS[i][1],
  departure_time: LEGS[i][2],
  arrival_time: LEGS[i][2] + 2 * HOUR,
  ...over,
});

type By = "one plane" | "a lookup";
type Fetcher = NonNullable<Parameters<typeof setAssignmentFetcher>[0]>;

let db: Database;
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const tail of [YES, "N2YES"]) {
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: NOW - DAY });
  }
  addPlane(db, NO, "Panasonic");
  addFleet(db, NO, "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY });
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** A week of the number flying these legs together, so that a leg not held is one that may fly. */
function flownTogether(legs: number[]) {
  const put = db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  );
  for (let d = 2; d <= 8; d++) {
    for (const i of legs) {
      const [from, to, at] = LEGS[i];
      const dep = at - d * DAY;
      put.run(FN, departureLocalDate(from, dep), from, to, "N2YES", dep, dep + HOUR, dep, dep);
    }
  }
}

const flies = (i: number, tail: string) =>
  addFlight(db, tail, FN, LEGS[i][0], LEGS[i][2], {
    arrivalAirport: LEGS[i][1],
    lastUpdated: NOW - HOUR,
  });

/** The leg is off: by one plane's own list, or by a lookup of the number. */
async function cancel(i: number, by: By) {
  if (by === "one plane") {
    updateFlights(db, "N2YES", [wire(i)]);
    updateFlights(db, "N2YES", [wire(i, { cancelled: true })]);
    return;
  }
  const { departure_airport: origin, arrival_airport: destination, ...times } = wire(i);
  const found = { ...times, origin, destination, tail_number: null, aircraft_model: null };
  const answer = [{ ...found, cancelled: true }] as unknown as Awaited<ReturnType<Fetcher>>;
  setAssignmentFetcher(async () => answer);
  const leg = `origin=${origin}&destination=${destination}`;
  await jsonOf(createApp(db), `/api/check-flight?flight_number=${FN}&date=${DATE}&${leg}`, UA);
}

async function everySurface() {
  const app = createApp(db);
  const path = `flight_number=${FN}&date=${DATE}`;
  const api = await jsonOf(app, `/api/check-flight?${path}`, UA);
  const any = await jsonOf(app, `/api/check-any-flight?${path}`, HUB);
  const html = (await bodyOf(app, `/check-flight/${FN}/${DATE}`, UA)).text;
  const text = {
    api: String(api.message ?? ""),
    any: String(any.reason ?? ""),
    page: readableText(html),
    preview: html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "",
    assistant: (await mcpTool(app, UA, "check_flight", { flight_number: FN, date: DATE })).text,
    calendar: (await bodyOf(app, `/cal/${FN}/${DATE}.ics`, UA)).text
      .replace(/\r\n /g, "")
      .replace(/\\n/g, "\n")
      .replace(/\\/g, ""),
  };
  return { api, any, html, text };
}

const PAIR = (i: number) => `${LEGS[i][0]} → ${LEGS[i][1]}`;

const BY = [
  { by: "one plane", key: "possibly_cancelled", said: "may be cancelled" },
  { by: "a lookup", key: "cancelled", said: "is listed as cancelled" },
] as const;

describe.each(BY)("the second leg cancelled, by the word of $by", ({ by, key, said }) => {
  beforeEach(() => {
    flownTogether([0, 1]);
    return cancel(1, by);
  });

  /** Nowhere is the cancelled leg one that may fly, or that waits for a plane or its odds. */
  function neverStillToFly(text: Record<string, string>) {
    for (const [surface, t] of Object.entries(text)) {
      expect([surface, t]).toEqual([surface, expect.stringContaining("MCO → SFO")]);
      expect([surface, t]).toEqual([surface, expect.stringContaining(said)]);
      expect(t).not.toMatch(/may (also )?fly MCO|no aircraft (for|yet)|aircraft for that leg/);
      expect(t).not.toMatch(/MCO → SFO[^.]*chance|if it flies|If flown/);
    }
  }
  const legs = (first: boolean) => [
    { origin: "LAX", destination: "MCO", scheduled: true, hasStarlink: first },
    { origin: "MCO", destination: "SFO", scheduled: true, hasStarlink: null, [key]: true },
  ];

  test("a no names its own leg on every surface", async () => {
    flies(0, NO);
    const { api, any, text } = await everySurface();
    for (const body of [api, any]) {
      expect(body.hasStarlink).toBe(false);
      expect(body.legs).toMatchObject(legs(false));
      expect(body.legs[1]).not.toHaveProperty("probability");
      expect(body.cancelled_legs).toMatchObject([
        { origin: "MCO", confirmed: key === "cancelled" },
      ]);
    }
    neverStillToFly(text);
    expect(text.page).toContain("No Starlink on UA1621 LAX → MCO on Dec 24");
    expect(text.preview).toStartWith("No Starlink on UA1621 LAX → MCO on Dec 24. MCO → SFO");
    expect(text.assistant).toContain("No Starlink on LAX → MCO: UA1621");
    expect(text.assistant).toContain("not a no for the whole flight: say which leg it is about.");
    expect(text.calendar).toContain("No Starlink on LAX→MCO");
    expect(text.calendar).toContain("That is the LAX → MCO leg only.\n");
    expect(checkAnyLead(any).label).toBe("No Starlink on LAX → MCO");
  });

  test("a yes does too", async () => {
    flies(0, YES);
    const { api, any, text } = await everySurface();
    for (const body of [api, any]) {
      expect(body.hasStarlink).toBe(true);
      expect(body.legs).toMatchObject(legs(true));
      expect(body.legs[1]).not.toHaveProperty("probability");
    }
    neverStillToFly({ api: text.api, page: text.page, assistant: text.assistant });
    expect(text.any).not.toMatch(/may (also )?fly|no aircraft|\. \./);
  });

  test("each says it once on the page's card", async () => {
    flies(0, NO);
    const { api, html } = await everySurface();
    const ctx: AnswerContext = {
      ...jsonIsland<AnswerContext>(html, "check-flight-config"),
      nowSec: NOW,
      zoneFor: () => undefined,
    };
    const { html: drawn } = renderFlightAnswer(api as CheckFlightBody, ctx);
    expect(legRows(drawn)[1]).toMatch(
      key === "cancelled" ? /MCO → SFO.* Cancelled$/ : /MCO → SFO.* May be cancelled$/
    );
    // Below them, the plane's own details and the doubt: not a second line for it.
    const below = readableText(drawn.split("</ul>")[1]);
    expect(below).not.toMatch(/also flies|MCO → SFO.*MCO → SFO/s);
  });
});

test("beside a cancelled leg, one with no plane yet keeps its sentence and its odds", async () => {
  flownTogether([0, 1, 2]);
  await cancel(1, "one plane");
  flies(0, NO);
  const { api, html, text } = await everySurface();
  expect(api.legs.map((l: { origin: string }) => l.origin)).toEqual(["LAX", "MCO", "SFO"]);
  expect(api.legs[1]).not.toHaveProperty("probability");
  expect(api.legs[2]).toMatchObject({ scheduled: false, hasStarlink: null });
  expect(text.api).toContain(`This number may also fly ${PAIR(2)} that day`);
  expect(text.api).toContain(`Its ${PAIR(1)} leg may be cancelled.`);
  expect(text.api).not.toContain(`may also fly ${PAIR(1)}`);
  const rows = legRows(html);
  expect(rows).toHaveLength(3);
  expect(rows[1]).toMatch(/MCO → SFO.* May be cancelled$/);
  expect(rows[2]).toMatch(/SFO → SEA · no schedule or plane yet About \d+% chance$/);
});
