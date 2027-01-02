/**
 * One word for each case on every surface that answers an Alaska flight: "yes"
 * for a plane of a type whose every aircraft has Starlink, "likely yes" for a
 * mainline plane that our list alone counts, and what we have seen, with no
 * percentage, for a number we have no recent record of. The released Chrome
 * extension reads the same answers, and claims no more than it did.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { type CheckAnyBody, checkAnyLead } from "../src/client/flight-search";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { isoDateDaysAgo } from "../src/database/sql/windows";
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
} from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = "airlinestarlinktracker.com";
const UA = SITES.united.canonicalHost;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const TOMORROW = utcDay((now + DAY) * 1000);
/** 20:00 UTC is the same day at every airport below. */
const DEPARTS = Math.floor(Date.parse(`${TOMORROW}T20:00:00Z`) / 1000);
const LATER = utcDay((now + 13 * DAY) * 1000);

const E175 = "N640QX";
const LISTED = "N512AS";
const MARKED = "N801AK";

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setSystemTime(new Date(now * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  const marked = { airline: "AS", verifiedWifi: "Starlink" };
  addFleet(db, E175, "confirmed", { ...marked, aircraftType: "Embraer E175LR" });
  addPlane(db, E175, "Starlink", { airline: "AS", aircraft: "Embraer E175LR" });
  addFleet(db, LISTED, "unknown", { airline: "AS", aircraftType: "Boeing 737-890" });
  addPlane(db, LISTED, null, { airline: "AS", aircraft: "Boeing 737-890" });
  // The list's own "Starlink" stored on the plane, as some of the live ones hold.
  addFleet(db, MARKED, "confirmed", { ...marked, aircraftType: "Boeing 737 MAX 8" });
  addPlane(db, MARKED, "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 8" });

  for (const [fn, tail, from, to, plus] of [
    ["AS2106", E175, "RDM", "SAN", 0],
    ["AS672", LISTED, "SEA", "SFO", 0],
    ["AS330", MARKED, "SEA", "LAX", 0],
    ["AS3300", E175, "SEA", "BOI", 0],
    ["AS3300", LISTED, "BOI", "LAX", 4 * 3600],
  ] as const) {
    addFlight(db, tail, fn, from, DEPARTS + plus, {
      airline: "AS",
      arrivalAirport: to,
      lastUpdated: now,
    });
    seen(fn, 1);
  }
  for (const [fn, tail] of [
    ["AS2107", E175],
    ["AS673", LISTED],
  ]) {
    const left = DEPARTS - 3 * DAY;
    const leg = { departure_airport: "SEA", arrival_airport: "SFO" };
    const row = { flight_number: fn, ...leg, departure_time: left, arrival_time: left + 7200 };
    logFlightAssignments(db, "AS", tail, [row], left - 3600, left - 3600, "poll");
    seen(fn, 2);
  }
  seen("AS3491", 1);
  seen("AS2110", 30);
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

function seen(fn: string, daysAgo: number): void {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'SEA', 'GEG', 3600, ?, ?, 5)`
  ).run(fn, now - 60 * DAY, now - daysAgo * DAY);
}

/** Every surface's answer for the flight on a day, each as its reader meets it. */
async function answers(fn: string, date: string) {
  const query = `flight_number=${fn}&date=${date}`;
  const { text: html } = await bodyOf(app, `/check-flight/${fn}/${date}`, AS);
  const headline = readableText(html.match(/id="flight-answer"[^>]*>.*?<h2[^>]*>(.*?)<\/h2>/s)![1]);
  const tool = async (host: string, name: string) =>
    (await mcpTool(app, host, name, { flight_number: fn, date })).text;
  const calendar = (await bodyOf(app, `/cal/${fn}/${date}.ics`, AS)).text.replace(/\r\n[ \t]/g, "");
  return {
    headline,
    description: html.match(/<meta name="description" content="([^"]*)"/)![1],
    calendar: calendar.match(/^SUMMARY:(.*?)\r?$/m)![1],
    calendarNote: calendar.match(/^DESCRIPTION:(.*?)\r?$/m)![1],
    api: await jsonOf(app, `/api/check-flight?${query}`, AS),
    any: (await jsonOf(app, `/api/check-any-flight?${query}`, HUB)) as CheckAnyBody,
    tools: [
      await tool(AS, "check_flight"),
      await tool(HUB, "check_flight"),
      await tool(AS, "predict_flight_starlink"),
      await tool(HUB, "predict_flight_starlink"),
    ],
  };
}

const texts = (a: Awaited<ReturnType<typeof answers>>) => [
  a.headline,
  a.description,
  a.calendar,
  a.calendarNote,
  JSON.stringify(a.api),
  JSON.stringify(a.any),
  ...a.tools,
];

describe("a plane is assigned", () => {
  test("a regional E175 is a yes, by its type, everywhere", async () => {
    const a = await answers("AS2106", TOMORROW);
    expect(a.headline).toStartWith("Yes — AS2106 on ");
    expect(a.headline).toEndWith(`(${E175}, every Alaska E175 has it)`);
    expect(a.calendar).toContain(`Starlink ✅ ${E175}`);
    expect(a.calendarNote).toContain("Every Alaska E175 has Starlink.");
    expect(a.api).toMatchObject({ hasStarlink: true, confidence: "type" });
    expect(a.any).toMatchObject({ hasStarlink: true, confidence: "type" });
    expect(a.any.reason).toEndWith("Every Alaska E175 has Starlink");
    expect(checkAnyLead(a.any, false)).toMatchObject({ label: "Starlink", cls: "text-success" });
    for (const t of a.tools) expect(t).toContain("every Alaska E175 has Starlink");
    for (const t of texts(a)) expect(t).not.toMatch(/likely|probably|verified|not confirmed/i);
  });

  test("a 737 MAX 8 of the list is planned everywhere, a day ahead", async () => {
    const a = await answers("AS330", TOMORROW);
    expect(a.headline).toStartWith("AS330 on ");
    expect(a.headline).toEndWith(`has a Starlink plane planned (${MARKED}, listed, not confirmed)`);
    expect(a.description).toStartWith("AS330 on ");
    expect(a.calendar).toContain(`Starlink planned: ${MARKED}`);
    expect(a.calendarNote).toContain("Starlink listed\\, not confirmed.");
    expect(a.api).toMatchObject({ hasStarlink: true, confidence: "likely" });
    expect(a.any).toMatchObject({ hasStarlink: true, confidence: "likely" });
    expect(checkAnyLead(a.any, false)).toMatchObject({ label: "Starlink planned" });
    for (const t of a.tools) expect(t).toContain("Planned, not certain: flight AS330 on ");
    for (const t of texts(a)) expect(t).not.toMatch(/verified|✅|Likely yes|(^|[^y] )Yes\b/);
  });

  test("a plane of a type not measured, on our list alone, is a likely yes everywhere", async () => {
    const [fn, tail] = ["AS672", LISTED];
    const a = await answers(fn, TOMORROW);
    expect(a.headline).toStartWith(`Likely yes — ${fn} on `);
    expect(a.headline).toEndWith(`(${tail}, listed, not confirmed)`);
    expect(a.description).toStartWith(`Likely yes — ${fn} on `);
    expect(a.calendar).toContain(`Likely Starlink: ${tail}`);
    expect(a.calendarNote).toContain("Starlink listed\\, not confirmed.");
    expect(a.api).toMatchObject({ hasStarlink: true, confidence: "likely" });
    expect(a.any).toMatchObject({ hasStarlink: true, confidence: "likely" });
    expect(a.any.reason).toEndWith("On our list of Starlink aircraft, not confirmed");
    expect(checkAnyLead(a.any, false)).toMatchObject({ label: "Likely Starlink" });
    for (const t of a.tools) expect(t).toContain(`Likely yes — ${fn} on `);
    for (const t of texts(a)) expect(t).not.toMatch(/verified|✅|(^|[^y] )Yes\b/);
  });

  test("a day with one plane of each kind is no more than likely", async () => {
    const a = await answers("AS3300", TOMORROW);
    expect(a.headline).toStartWith("Likely yes — AS3300 on ");
    expect(a.calendar).toContain("Likely Starlink:");
    expect(a.api.confidence).toBe("likely");
    expect(a.any.confidence).toBe("likely");
    for (const t of a.tools) expect(t).toContain("Likely yes — AS3300 on ");
  });

  test("the leg on the E175 alone is a yes", async () => {
    const leg = { origin: "SEA", destination: "BOI" };
    const query = new URLSearchParams({ flight_number: "AS3300", date: TOMORROW, ...leg });
    expect(await jsonOf(app, `/api/check-flight?${query}`, AS)).toMatchObject({
      hasStarlink: true,
      confidence: "type",
    });
    const args = { flight_number: "AS3300", date: TOMORROW, ...leg };
    expect((await mcpTool(app, AS, "check_flight", args)).text).toStartWith(
      "✈️ Yes — AS3300 SEA → BOI on "
    );
  });

  test("the live list marks the listed planes, and only those", async () => {
    const { text } = await mcpTool(app, AS, "search_starlink_flights", { origin: "SEA" });
    const line = (fn: string) => text.split("\n").find((l) => l.startsWith(fn)) ?? "";
    expect(line("AS672")).toContain("likely: listed, not confirmed");
    expect(line("AS330")).toContain("planned, not certain: listed, not confirmed");
    expect(line("AS3300")).toContain(E175);
    expect(line("AS3300")).not.toContain("likely");
  });
});

test("a flight that has left: its calendar is no surer than it was before", async () => {
  const left = utcDay((DEPARTS - 3 * DAY) * 1000);
  const calendar = async (fn: string) =>
    (await bodyOf(app, `/cal/${fn}/${left}.ics`, AS)).text.replace(/\r\n[ \t]/g, "");
  const listed = await calendar("AS673");
  expect(listed).toContain(`likely Starlink ${LISTED}`);
  expect(listed).toContain("listed with Starlink at the time\\, not confirmed.");
  expect(listed).not.toContain("✅");
  const typed = await calendar("AS2107");
  expect(typed).toContain(`Starlink ✅ ${E175}`);
  expect(typed).not.toContain("not confirmed");
});

describe("no plane is assigned yet", () => {
  test("a number that every plane able to fly it answers yes for has no percentage", async () => {
    const a = await answers("AS3491", LATER);
    expect(a.headline).toBe("Yes — every aircraft that flies AS3491 has Starlink");
    expect(a.calendar).toBe("AS3491 · Starlink ✅ on every aircraft that flies it");
    expect(a.api).toMatchObject({ hasStarlink: null, prediction: { probability: 1 } });
    expect(a.any).toMatchObject({ hasStarlink: null, probability: 1 });
    expect(a.api.message).toStartWith("Yes: every regional E175 aircraft");
    expect(checkAnyLead(a.any, false)).toMatchObject({ label: "Starlink", cls: "text-success" });
    for (const t of a.tools) expect(t).toContain("Yes: every regional E175 aircraft");
    for (const t of texts(a)) expect(t).not.toMatch(/\d%|chance|probability of|last_seen/);
  });

  test.each([
    ["AS2588", null, "We haven't seen AS2588 fly", "not seen yet"],
    ["AS2110", 30, "We haven't seen AS2110 since ", "not seen since "],
  ])("%s, with no recent record, says so first and gives no odds", async (fn, ago, lead, title) => {
    const a = await answers(fn, LATER);
    expect(a.headline).toStartWith(lead);
    expect(a.description).toStartWith(lead);
    expect(a.calendar).toContain(title);
    const lastSeen = ago === null ? null : isoDateDaysAgo(ago, now);
    expect(a.api).toMatchObject({ hasStarlink: null, last_seen: lastSeen });
    expect(a.any).toMatchObject({ hasStarlink: null, last_seen: lastSeen });
    // The share is of the planes that could fly it: the value that programs read stays.
    expect(a.api.prediction.probability).toBe(1);
    expect(a.any.probability).toBe(1);
    expect(checkAnyLead(a.any, false)).toMatchObject({ label: "Not sure yet" });
    const predicted = await jsonOf(app, `/api/predict-flight?flight_number=${fn}`, AS);
    expect(predicted).toMatchObject({ probability: 1, last_seen: lastSeen });
    for (const t of [a.api.message, a.any.reason, predicted.message]) expect(t).toStartWith(lead);
    for (const t of a.tools) expect(t).toContain(lead);
    for (const t of texts(a)) expect(t).not.toMatch(/\d%|chance|Yes\b/);
  });

  test("a number nobody has seen keeps one description on both its pages", async () => {
    const rest =
      "If it's on your booking, the number is right, and every aircraft that flies it has Starlink. If it isn't, check the number.";
    const { description } = await answers("AS2588", LATER);
    expect(description.replaceAll("&#x27;", "'")).toBe(`We haven't seen AS2588 fly. ${rest}`);
  });
});

test("the released extension's badge is the installed one for both, and the share is unchanged", async () => {
  const claim = async (fn: string, date: string) =>
    extLib.normalizeClaim(
      await jsonOf(app, `/api/check-any-flight?flight_number=${fn}&date=${date}`, HUB)
    );
  expect((await claim("AS2106", TOMORROW)).status).toBe("installed");
  expect((await claim("AS672", TOMORROW)).status).toBe("installed");
  for (const fn of ["AS3491", "AS2588", "AS2110"]) {
    expect(await claim(fn, LATER)).toMatchObject({ status: "predicted", probability: 1 });
  }
});

describe("a date that a plan leaves out", () => {
  const FAR = utcDay((now + 400 * DAY) * 1000);
  const PASSED = utcDay((now - 40 * DAY) * 1000);
  test.each([
    [FAR, "The date is too far ahead, so this answer is for flights around now."],
    [PASSED, "The date has passed, so this answer is for flights around now."],
  ])("%s is said in the tool and in the API", async (date, note) => {
    const plan = await jsonOf(app, `/api/plan-route?origin=SEA&destination=SFO&date=${date}`, UA);
    expect(plan.date_note).toStartWith(note);
    for (const host of [UA, AS, HUB]) {
      const { text } = await mcpTool(app, host, "plan_starlink_itinerary", {
        origin: "SEA",
        destination: "SFO",
        date,
      });
      expect(text.split(note).length, host).toBe(2);
    }
  });

  test("a date in use adds no key and no line", async () => {
    const plan = await jsonOf(app, `/api/plan-route?origin=SEA&destination=SFO&date=${LATER}`, UA);
    expect(plan).not.toHaveProperty("date_note");
    const args = { origin: "SEA", destination: "SFO", date: LATER };
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", args);
    expect(text).not.toContain("so this answer is for flights around now");
  });
});

test("Alaska's pages promise a plane's answer, and no yes or no for each", async () => {
  const { text } = await bodyOf(app, "/", AS);
  const home = readableText(text);
  expect(home).toContain("likely yes for a mainline plane on our Starlink list");
  expect(home).not.toContain("you get a yes or no");
  const { text: ahead } = await bodyOf(app, `/check-flight/AS700/${LATER}`, AS);
  expect(ahead).not.toContain("a yes or no once we see it assigned");
  const united = await bodyOf(app, `/check-flight/UA700/${LATER}`, UA);
  expect(united.text).toContain("a yes or no once we see it assigned");
});
