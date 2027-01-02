/**
 * A date is over once it has ended everywhere the flight may leave from. A
 * number with more legs than its page lists, or one that leaves tonight from an
 * airport new to it, was told as flown on some surfaces with its plane still at
 * the gate. And a calendar entry that is final stays final.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { logResolvedAssignments } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Honolulu to Guam through the islands: United's one number of six legs. */
const HOPPER = ["HNL", "MAJ", "KWA", "KSA", "PNI", "TKK", "GUM"];

let db: Database;
let app: ReturnType<typeof createApp>;
let now = 0;
const at = (iso: string) => {
  now = utc(iso);
  setSystemTime(new Date(now * 1000));
  return now;
};

beforeEach(() => {
  at("2026-12-29T10:00:00Z");
  setRouteFetcher(async () => []);
  setAssignmentFetcher(async () => {
    throw new Fr24UnavailableError("shed: budget");
  });
  db = makeFreshDb();
  for (const [tail, wifi] of [
    ["N301UA", "Starlink"],
    ["N302UA", "Viasat"],
  ] as const) {
    const verified = {
      aircraftType: "Boeing 737 MAX 8",
      verifiedWifi: wifi,
      verifiedAt: now - HOUR,
    };
    addFleet(db, tail, wifi === "Starlink" ? "confirmed" : "negative", verified);
  }
  addPlane(db, "N301UA", "Starlink", { aircraft: "Boeing 737 MAX 8" });
  app = createApp(db);
});
afterEach(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

function route(fn: string, origin: string, destination: string, seen: number) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 7200, ?, ?, ?)`
  ).run(fn, origin, destination, now - 40 * DAY, now - HOUR, seen);
}
/** Honolulu is the leg seen least, so a page's four routes leave it out. */
const hopperRoutes = () =>
  HOPPER.slice(1).forEach((to, i) => route("UA154", HOPPER[i], to, i === 0 ? 60 : 61));

const flight = (fn: string, from: string, to: string, departs: number, hours = 2) => ({
  flight_number: fn,
  departure_airport: from,
  arrival_airport: to,
  departure_time: departs,
  arrival_time: departs + hours * HOUR,
});

async function entry(fn: string, date: string) {
  const text = (await bodyOf(app, `/cal/${fn}/${date}.ics`, UA)).text.replace(/\r\n[ \t]/g, "");
  return {
    text,
    title: text.match(/SUMMARY:(.*)/)?.[1].trim() ?? "",
    version: Number(text.match(/SEQUENCE:(\d+)/)?.[1]),
  };
}

/** Every surface still speaks of the flight as one to come. */
async function expectAhead(fn: string, date: string, starlink: boolean | null) {
  const query = `flight_number=${fn}&date=${date}`;
  const { text } = await bodyOf(app, `/check-flight/${fn}/${date}`, UA);
  expect(text.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1]).not.toMatch(/^Did /);
  expect(readableText(text)).not.toMatch(/has passed|No aircraft on record/);
  for (const [path, host] of [
    ["/api/check-flight", UA],
    ["/api/check-any-flight", HUB],
  ]) {
    const body = await jsonOf(app, `${path}?${query}`, host);
    expect(body).not.toHaveProperty("flown");
    if (starlink !== null) expect(body.hasStarlink).toBe(starlink);
  }
  const tool = (await mcpTool(app, UA, "check_flight", { flight_number: fn, date })).text;
  expect(tool).not.toMatch(/ had | was assigned|can't confirm|No aircraft on record/);
  const { text: ics, title } = await entry(fn, date);
  expect(title).not.toMatch(/^Flown|^Date passed|was assigned|no aircraft record|not confirmed/);
  expect(ics).not.toContain("date has passed");
}

test("a leg beyond the page's four routes holds the date open, everywhere", async () => {
  hopperRoutes();
  const leaves = utc("2026-12-31T17:00:00Z");
  const legs = HOPPER.slice(1).map((to, i) =>
    flight("UA154", HOPPER[i], to, leaves + i * 3 * HOUR, 1)
  );
  updateFlights(db, "N301UA", legs);
  at("2026-12-31T16:00:00Z");
  await expectAhead("UA154", "2026-12-31", true);
});

test("so it does with no plane known for the day", async () => {
  hopperRoutes();
  at("2026-12-31T16:00:00Z");
  await expectAhead("UA154", "2026-12-31", null);
});

test("the last leg of yesterday's departure doesn't settle today's", async () => {
  hopperRoutes();
  const chuuk = flight("UA154", "TKK", "GUM", utc("2026-12-31T08:00:00Z"));
  updateFlights(db, "N301UA", [chuuk]);
  at("2026-12-31T11:00:00Z");
  const left = [{ ...chuuk, departed_at: chuuk.departure_time + 420 }];
  noteLeftDepartures(db, ["UA"], left, now, "N301UA");
  at("2026-12-31T16:00:00Z");
  const { title, text } = await entry("UA154", "2026-12-31");
  expect(title).not.toMatch(/^Flown/);
  expect(text).not.toContain("date has passed");
});

test("tonight's flight from an airport new to its number is still to come", async () => {
  route("UA1234", "EWR", "BOS", 40);
  at("2026-12-29T22:00:00Z");
  // 10:30 PM in San Francisco; the 29th is over in Newark since 05:00Z.
  const times = {
    departure_time: utc("2026-12-30T06:30:00Z"),
    arrival_time: utc("2026-12-30T08:00:00Z"),
  };
  const found = { tail_number: "N302UA", origin: "SFO", destination: "LAS", ...times };
  logResolvedAssignments(db, ["UA"], "UA1234", [found], now);
  at("2026-12-30T05:30:00Z");
  await expectAhead("UA1234", "2026-12-29", false);
});

test("the browser tab asks as the page does, with no route known for the number", async () => {
  at("2026-12-29T14:30:00Z");
  const times = {
    departure_time: utc("2026-12-29T15:00:00Z"),
    arrival_time: utc("2026-12-29T17:30:00Z"),
  };
  const found = { tail_number: "N302UA", origin: "ORD", destination: "DEN", ...times };
  logResolvedAssignments(db, ["UA"], "UA1500", [found], now);
  // The 29th is over in Chicago, and by UTC's count of days only since midnight.
  at("2026-12-30T08:00:00Z");
  const { text } = await bodyOf(app, "/check-flight/UA1500/2026-12-29", UA);
  expect(text.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1]).toMatch(/^Did /);
  expect(text.match(/<title>(.*?)<\/title>/s)?.[1]).toMatch(/^Did UA1500 on Dec 29 Have /);
  expect(text.match(/<meta name="description" content="(.*?)"/s)?.[1]).not.toMatch(/ has | Does /);
});

test("a final entry stays final when its number gains a route further west", async () => {
  const ohare = flight("UA644", "ORD", "DEN", utc("2026-12-29T15:00:00Z"));
  updateFlights(db, "N301UA", [ohare]);
  at("2026-12-29T18:00:00Z");
  const left = [{ ...ohare, departed_at: ohare.departure_time + 420 }];
  noteLeftDepartures(db, ["UA"], left, now, "N301UA");
  at("2026-12-30T07:30:00Z");
  const final = await entry("UA644", "2026-12-29");
  expect(final.title).toMatch(/^Flown/);
  route("UA644", "HNL", "SFO", 40);
  at("2026-12-30T09:30:00Z");
  const later = await entry("UA644", "2026-12-29");
  expect(later.title).toBe(final.title);
  expect(later.version).toBeGreaterThanOrEqual(final.version);
});
