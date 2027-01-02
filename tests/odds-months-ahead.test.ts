/**
 * Odds for a United flight months ahead count three weeks of installs and no
 * more, and the flight page says so. Only there: nearer, high or Express odds,
 * an airline with no projection and the text for search engines don't.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { LATER_INSTALLS_FROM_DAYS, laterInstallsNote } from "../src/api/far-date-note";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { NOT_ON_SALE_NOTE } from "../src/client/flight-answer";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { utcDay } from "../src/database/chart-bounds";
import { DAY_SEC } from "../src/database/sql/windows";
import { PROJECTION_HORIZON_DAYS } from "../src/outlook/odds-ahead";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, readableText } from "./helpers";

const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const day = (n: number) => utcDay((now + n * DAY_SEC) * 1000);
const NOTE = laterInstallsNote("United");

/** 800 MAX 9s (the census floor), the first 300 with Starlink, listed on
 * `listedAgo(i)` days ago. UA100 and UA5100 fly planes from all over the
 * fleet; UA200 only planes that have it; UA300 has a route and no flight. */
function seeded(listedAgo: (i: number) => number): Database {
  const db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const listed = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
  for (let i = 0; i < 800; i++) {
    const tail = `N${2000 + i}`;
    const on = i < 300;
    addFleet(db, tail, on ? "confirmed" : "unknown", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (!on) continue;
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737 MAX 9" });
    listed.run(day(-listedAgo(i)), tail);
  }
  const draw = db.query(
    "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
  );
  for (let d = 40; d >= 1; d--) {
    const t = now - d * DAY_SEC;
    draw.run("UA100", `N${2000 + ((d * 37) % 800)}`, t, t + 3 * 3600);
    draw.run("UA5100", `N${2000 + ((d * 41) % 800)}`, t + 60, t + 3 * 3600);
    draw.run("UA200", `N${2000 + ((d * 37) % 300)}`, t + 120, t + 3 * 3600);
  }
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('UA300', 'DEN', 'SFO', 9000, ?1, ?1, 3)`
  ).run(now - 3600);
  return db;
}

/** Ten days of 330 other numbers in the log, a third of them on other routes
 * from today on. UA100 has flown none since. */
function logMove(db: Database) {
  const pairs = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
  const midnight = now - (now % DAY_SEC);
  const log = db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?1, ?2, ?3, ?4, 'N2001', 1, ?5, ?5 + 7200, ?5 - 86400, ?6)`
  );
  for (let d = -7; d <= 2; d++) {
    for (let n = 0; n < 330; n++) {
      const [from, to] = pairs[(n + (d >= 0 && n % 3 === 0 ? 3 : 0)) % pairs.length].split("-");
      const dep = midnight + d * DAY_SEC + 19 * 3600;
      log.run(`UA${3300 + n}`, day(d), from, to, dep, Math.min(dep, now));
    }
  }
}

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = seeded((i) => (i < 60 ? 1 + (i % 29) : 40 + (i % 200)));
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

const html = async (fn: string, ahead: number, on = app, leg = "") => {
  const { status, text } = await bodyOf(
    on,
    `/check-flight/${fn}/${day(ahead)}${leg}`,
    SITES.united.canonicalHost
  );
  expect(status).toBe(200);
  return text;
};
const card = async (fn: string, ahead: number, on = app, leg = "") => {
  const text = readableText(await html(fn, ahead, on, leg));
  return text.slice(text.indexOf('id="flight-answer"'), text.indexOf("Share this"));
};
const shownOdds = (text: string) => Number(text.match(/(\d+)% chance/)?.[1]);

describe("odds for a United flight months ahead", () => {
  test("say once which installs they leave out, before when the plane is assigned", async () => {
    for (const ahead of [LATER_INSTALLS_FROM_DAYS, 165, 366]) {
      const text = await card("UA100", ahead);
      expect(shownOdds(text)).toBeLessThan(60);
      expect(text.split(NOTE)).toHaveLength(2);
      expect(text.indexOf(NOTE)).toBeLessThan(text.indexOf("Check again then for a firm answer."));
    }
  });

  test("the sentence holds: the figure is the one for three weeks ahead", async () => {
    const at = async (ahead: number) => shownOdds(await card("UA100", ahead));
    const weeks = await at(PROJECTION_HORIZON_DAYS);
    expect(weeks).toBeGreaterThan(await at(1));
    expect(await at(165)).toBe(weeks);
    expect(NOTE).toContain(`${PROJECTION_HORIZON_DAYS / 7} weeks ahead`);
    expect(PROJECTION_HORIZON_DAYS % 7).toBe(0);
  });

  test("nearer, or not on sale yet, they don't", async () => {
    for (const ahead of [2, 21, LATER_INSTALLS_FROM_DAYS - 1, 367]) {
      expect(await card("UA100", ahead)).not.toContain(NOTE);
    }
    expect(await card("UA100", 367)).toContain(NOT_ON_SALE_NOTE);
  });

  test("high odds don't: flights shown so high flew with it no more often", async () => {
    const text = await card("UA200", 165);
    expect(shownOdds(text)).toBeGreaterThanOrEqual(60);
    expect(text).not.toContain(NOTE);
  });

  test("nor do Express odds or a number with no flights, which count no installs ahead", async () => {
    for (const fn of ["UA5100", "UA300"]) {
      const text = await card(fn, 165);
      expect(shownOdds(text)).toBeLessThan(60);
      expect(text).not.toContain(NOTE);
    }
  });

  test("nor odds from the number's other routes, which ran high on this one", async () => {
    const asked = (leg: string) => card("UA100", 165, app, leg);
    expect(await asked("")).toContain(NOTE);
    const other = await asked("?origin=LAX&destination=SEA");
    expect(shownOdds(other)).toBeLessThan(60);
    expect(other).toContain("so they're unsure for this route.");
    expect(other).not.toContain(NOTE);
  });

  test("nor odds that a move of many numbers may have left on an old route", async () => {
    const moved = seeded((i) => (i < 60 ? 1 + (i % 29) : 40 + (i % 200)));
    try {
      logMove(moved);
      const text = await card("UA100", 165, createApp(moved));
      expect(text).toContain("These odds may be for its old route.");
      expect(text).not.toContain(NOTE);
    } finally {
      moved.close();
    }
  });

  test("nor any once installs have stopped", async () => {
    const quiet = seeded((i) => 40 + (i % 200));
    try {
      expect(await card("UA100", 165, createApp(quiet))).not.toContain(NOTE);
    } finally {
      quiet.close();
    }
  });

  test("the text for search engines and the extension's answer stay as they were", async () => {
    const page = await html("UA100", 165);
    const meta = page.match(/<meta\s+name="description"\s+content="([^"]*)"/)?.[1] ?? "";
    expect(meta).toContain("Check again then for a firm answer.");
    expect(meta).not.toContain("still adding");
    const api = await jsonOf(
      app,
      `/api/check-flight?flight_number=UA100&date=${day(165)}`,
      SITES.united.canonicalHost
    );
    expect(api).toMatchObject({ hasStarlink: null, flights: [] });
    expect(JSON.stringify(api)).not.toContain("still adding");
  });
});
