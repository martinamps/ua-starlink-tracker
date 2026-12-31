/**
 * What a flight number's odds rest on, where that is no recent flights: an
 * operator without Starlink that alone flies the number (0%, and not the 15%
 * of a new Express number), or flights that are all over a month old. The
 * dated page, the calendar entry, the assistants' tools and both check
 * endpoints say it in the same words. Fixtures are built here; nothing reads
 * the snapshot or the network.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { longMonth } from "../src/components/ui/format";
import { createReaderFactory } from "../src/database/reader";
import { predictFlight } from "../src/scripts/starlink-predictor";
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
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const DAY = 86400;
const NOW = Date.parse("2026-12-31T18:00:00Z") / 1000;
const DATE = "2027-01-20";
const [NEWEST, BEFORE, STALE] = ["2026-10", "2026-09", "2026-07"];

const ERJ = "N11150";
const STARLINK = "N601SY";
const WITHOUT = "N602SY";

/** Only CommutAir on file, and no flight of it in ours. */
const COLD = "UA4904";
/** Only CommutAir's ERJ-145s in our own history, all old. */
const FLOWN = "UA4926";
/** Never seen by us or the file. */
const NEW = "UA5999";
const GONE_HIGH = "UA6287";
const GONE_LOW = "UA5107";
const RECENT = "UA5541";
/** Its flights are old, but a schedule still has it. */
const NO_DATE = "UA5059";

let db: Database;
let app: ReturnType<typeof createApp>;
const reader = (scope: "UA" | "AS" | "ALL" = "UA") => createReaderFactory(db)(scope);
const odds = (fn: string) => predictFlight(reader(), fn);

function onFile(fn: string, month: string, ...operators: string[]): void {
  for (const op of operators)
    db.query("INSERT INTO bts_monthly_flights VALUES (?, ?, ?, 20)").run(month, fn, op);
}

function checked(fn: string, tail: string, daysAgo: number): void {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, airline, tail_confirmed)
     VALUES (?, 'united', ?, ?, ?, ?, 'UA', 1)`
  ).run(
    tail,
    NOW - daysAgo * DAY,
    tail === STARLINK ? 1 : 0,
    tail === STARLINK ? "Starlink" : "None",
    fn
  );
}

function drawn(fn: string, tail: string, daysAgo: number): void {
  const t = NOW - daysAgo * DAY;
  db.query(
    "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
  ).run(fn, tail, t, t + 3600);
}

function route(fn: string, seenDaysAgo: number): void {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'IAD', 'ALB', 5400, 1, ?, 9)`
  ).run(fn, NOW - seenDaysAgo * DAY);
}

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  db.exec("BEGIN");
  // Enough of a fleet that the odds go by aircraft type.
  for (let i = 0; i < 800; i++) {
    const on = i % 2 === 0;
    addFleet(db, `N${1000 + i}`, on ? "confirmed" : "negative", {
      aircraftType: "Boeing 737-824",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (on) addPlane(db, `N${1000 + i}`, "Starlink", { aircraft: "Boeing 737-824" });
  }
  addFleet(db, ERJ, "negative", { aircraftType: "Embraer ERJ-145XR", verifiedWifi: "None" });
  addFleet(db, WITHOUT, "negative", { aircraftType: "CRJ-200", verifiedWifi: "None" });
  addFleet(db, STARLINK, "confirmed", { aircraftType: "Embraer E175", verifiedWifi: "Starlink" });
  addPlane(db, STARLINK, "Starlink", { aircraft: "Embraer E175" });
  db.query("INSERT INTO bts_monthly_tails VALUES (?, ?, 'C5', 90)").run(NEWEST, ERJ);

  onFile(COLD, BEFORE, "C5");
  onFile(COLD, NEWEST, "C5");
  onFile(FLOWN, NEWEST, "C5");
  for (let d = 40; d < 52; d++) checked(FLOWN, ERJ, d);
  for (let d = 41; d < 71; d++) {
    drawn(GONE_HIGH, STARLINK, d);
    drawn(GONE_LOW, WITHOUT, d);
    drawn(NO_DATE, STARLINK, d);
  }
  route(GONE_HIGH, 41);
  route(GONE_LOW, 41);
  route(NO_DATE, 1);
  for (let d = 1; d < 13; d++) drawn(RECENT, d % 2 ? STARLINK : WITHOUT, d);
  route(RECENT, 1);
  db.exec("COMMIT");
  app = createApp(db);
});

describe("a number that only CommutAir flies", () => {
  test("with no history of ours has no chance of Starlink, not a new number's", () => {
    expect(odds(COLD)).toMatchObject({ probability: 0, n_observations: 0 });
    expect(odds(NEW).probability).toBeGreaterThan(0.1);
  });

  test("goes by the operator on file, never by the number's block", () => {
    onFile("UA4905", NEWEST, "G7");
    onFile("UA4906", NEWEST, "C5", "G7");
    onFile("UA4907", BEFORE, "OO");
    onFile("UA4907", NEWEST, "C5");
    for (const fn of ["UA4905", "UA4906", "UA4907"])
      expect(odds(fn)).toEqual({ ...odds(NEW), flight_number: fn });
  });

  test("a month too old to be news says nothing of who flies it now", () => {
    onFile("UA4908", STALE, "C5");
    expect(odds("UA4908").probability).toBe(odds(NEW).probability);
  });

  test("a history of ours comes before the file", () => {
    onFile("UA4909", NEWEST, "C5");
    for (let d = 1; d < 13; d++) drawn("UA4909", STARLINK, d);
    expect(odds("UA4909").probability).toBeGreaterThan(0.8);
  });

  test("none is at 0% once one of the operator's planes has Starlink", () => {
    addPlane(db, ERJ, "Starlink", { aircraft: "Embraer ERJ-145XR" });
    db.query(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?"
    ).run(ERJ);
    expect(reader().getOutsideOperators().size).toBe(0);
    expect(odds(COLD).probability).toBe(odds(NEW).probability);
  });

  test("is United's to say alone", () => {
    expect([...reader().getOutsideOperators().keys()].sort()).toEqual([COLD, FLOWN]);
    expect(reader("AS").getOutsideOperators().size).toBe(0);
    expect(reader("ALL").getOutsideOperators().size).toBe(0);
  });
});

const REST = {
  [COLD]: `US flight records to ${longMonth(`${NEWEST}-01`)} show only CommutAir on ${COLD}. It flies ERJ-145s, and none of them has Starlink.`,
  [FLOWN]: `Each of the 12 ${FLOWN} flights behind these odds was on an ERJ-145, and none of those has Starlink.`,
  [GONE_LOW]: `We last saw ${GONE_LOW} on Nov 20. The odds rest on its flights until then, and another plane may fly it now.`,
  [GONE_HIGH]: `We haven't seen ${GONE_HIGH} since Nov 20, and it may no longer fly. The odds rest on its flights until then.`,
  [NO_DATE]: "The flights behind these odds are more than a month old.",
};

/** A page's words, without the search text of its head and its JSON-LD. */
const shown = (html: string) =>
  readableText(html.slice(html.indexOf("<body")).replace(/<script[\s\S]*?<\/script>/g, ""));

/** The calendar text, its folded lines and escapes undone. */
const entry = (ics: string) => ics.replace(/\r\n /g, "").replace(/\\([,;])/g, "$1");

/** Every surface's answer for the date, in words. */
async function said(fn: string): Promise<Record<string, string>> {
  const asked = `flight_number=${fn}&date=${DATE}`;
  return {
    page: shown((await bodyOf(app, `/check-flight/${fn}/${DATE}`, UA)).text),
    check: (await jsonOf(app, `/api/check-flight?${asked}`, UA)).message,
    any: (await jsonOf(app, `/api/check-any-flight?${asked}`, HUB)).reason,
    calendar: entry((await bodyOf(app, `/cal/${fn}/${DATE}.ics`, UA)).text),
    predict: (await mcpTool(app, UA, "predict_flight_starlink", { flight_number: fn })).text,
    tool: (await mcpTool(app, UA, "check_flight", { flight_number: fn, date: DATE })).text,
  };
}

describe("one sentence on every surface", () => {
  for (const [fn, rest] of Object.entries(REST)) {
    test(`${fn}: ${rest}`, async () => {
      expect(odds(fn).n_recent_observations).toBe(0);
      for (const [surface, text] of Object.entries(await said(fn))) {
        expect(`${surface}: ${text}`).toContain(rest);
        expect(`${surface}: ${text}`).not.toMatch(
          new RegExp(`recent( ${fn})? flight|No history for|haven't seen ${fn} yet`)
        );
      }
      const undated = shown((await bodyOf(app, `/check-flight/${fn}`, UA)).text);
      expect(undated).toContain(rest);
      expect(undated).not.toMatch(new RegExp(`recent( ${fn})? flight|haven't seen ${fn} yet`));
    });
  }

  test("a day that has passed gives the odds the same way", async () => {
    const html = (await bodyOf(app, `/check-flight/${COLD}/${DATE}`, UA)).text;
    const ctx = jsonIsland<AnswerContext>(html, "check-flight-config");
    const body: CheckFlightBody = await jsonOf(
      app,
      `/api/check-flight?flight_number=${COLD}&date=${DATE}`,
      UA
    );
    const card = renderFlightAnswer(body, { ...ctx, nowSec: NOW + 40 * DAY, daysOut: -20 }).html;
    expect(card).toContain("has passed");
    expect(card).toContain(`0% Starlink odds for ${COLD}. ${REST[COLD]}`);
  });

  test("both check endpoints and the predictor give one figure for CommutAir's", async () => {
    const asked = `flight_number=${COLD}&date=${DATE}`;
    const check = await jsonOf(app, `/api/check-flight?${asked}`, UA);
    expect(check.hasStarlink).toBeNull();
    expect(check.prediction.probability).toBe(0);
    expect((await jsonOf(app, `/api/check-any-flight?${asked}`, HUB)).probability).toBe(0);
    expect((await jsonOf(app, `/api/predict-flight?flight_number=${COLD}`, UA)).probability).toBe(
      0
    );
  });

  test("a number with recent flights keeps its words", async () => {
    const text = await said(RECENT);
    expect(text.page).toContain(`Based on the aircraft on 12 recent ${RECENT} flights`);
    expect(text.check).toContain(`weighted to recent ${RECENT} flights (12 tracked)`);
    expect(text.calendar).toContain(`weighted to recent ${RECENT} flights (12 tracked)`);
  });

  test("the search text of a number with old flights stays as it was", async () => {
    const html = (await bodyOf(app, `/check-flight/${GONE_HIGH}`, UA)).text;
    const description = html.match(/<meta name="description" content="(.*?)"/)?.[1] ?? "";
    expect(description).toContain(`weighted to recent ${GONE_HIGH} flights`);
  });
});

describe("recent", () => {
  test("counts back from our newest sighting, not from the newest check", () => {
    // The newest check is 25 days old, the newest sighting one.
    checked("UA5600", WITHOUT, 25);
    for (let d = 45; d < 50; d++) checked("UA5601", WITHOUT, d);
    expect(odds("UA5601")).toMatchObject({ n_observations: 5, n_recent_observations: 0 });
    expect(odds(RECENT).n_recent_observations).toBe(12);
  });
});
