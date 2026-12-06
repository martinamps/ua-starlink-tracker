/**
 * "How old are the flights on this page?": a page that lists flights is dated
 * with the schedule's own newest write, not with the airline's lastUpdated
 * stamp. That stamp has one owning pipeline per airline, and for Alaska it is
 * the daily fleet-list pull, so /routes read up to a day old beside flights
 * the updater had re-read minutes before.
 *
 * Seeded on a fresh database with the two times far apart, so each page shows
 * which one it printed.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { pageStamp, stampSentence } from "../src/components/page-stamp";
import { utcDateTime } from "../src/components/ui/format";
import { getMeta, getNewestScheduleWrite, setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { checkSourceHealth, recordSourceSuccess } from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { airportLocalDate, localDayEndSec } from "../src/utils/airport-tz";
import { addFlight, addIndexingHistory, addPlane, bodyOf, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HOUR = 3600;
// The clock is read once, here, and held while the file's tests run. Two
// flights are seeded still to leave on Denver's local today, so the ranking
// ranks it. Two things failed the file by the clock alone. Left running,
// Denver's midnight before the page was asked for made them yesterday's, and
// /routes had no ranking to carry the schedule's time. And a reading in the
// last seconds of Denver's day leaves no room before midnight for the two.
// A local midnight falls on the hour, so a reading within a minute of one is
// held three minutes back.
const READ_MS = Date.now();
const NOW_MS = (READ_MS + 60_000) % 3_600_000 < 120_000 ? READ_MS - 180_000 : READ_MS;
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);

// Whole minutes, far enough apart that no page can print one for the other.
const minute = (sec: number) => sec - (sec % 60);
const FLEET_STAMP = minute(now - 20 * HOUR);
const UA_FLEET_STAMP = minute(now - 30 * HOUR);
const AS_SCHEDULE = minute(now - 7 * 60);
const UA_SCHEDULE = minute(now - 3 * 60);
const iso = (sec: number) => new Date(sec * 1000).toISOString();

let db: Database;
let app: ReturnType<typeof createApp>;
const savedWebhook = process.env.SLACK_WEBHOOK_URL;

beforeAll(() => {
  // A quiet source would otherwise post its notice from the test.
  process.env.SLACK_WEBHOOK_URL = "";
  db = makeFreshDb();
  setMeta(db, "lastUpdated", iso(UA_FLEET_STAMP), "UA");
  setMeta(db, "lastUpdated", iso(FLEET_STAMP), "AS");

  addPlane(db, "N1UA", "Starlink");
  addPlane(db, "N1AS", "Starlink", { airline: "AS" });
  for (let i = 0; i < 6; i++) {
    // One plane read hours ago, one just now: the stamp is the newest write.
    addFlight(db, "N1UA", `UA${100 + i}`, "DEN", now + (2 + i) * HOUR, {
      arrivalAirport: "ORD",
      lastUpdated: i === 0 ? UA_SCHEDULE : UA_SCHEDULE - 5 * HOUR,
    });
    addFlight(db, "N1AS", `AS${100 + i}`, "SEA", now + (2 + i) * HOUR, {
      arrivalAirport: "SAN",
      airline: "AS",
      lastUpdated: i === 0 ? AS_SCHEDULE : AS_SCHEDULE - 5 * HOUR,
    });
  }
  // Two still to leave on DEN's local today, which the ranking needs to rank it.
  const denDayEnd = localDayEndSec("DEN", airportLocalDate("DEN", now) as string);
  for (const k of [3, 6]) {
    addFlight(
      db,
      "N1UA",
      `UA${200 + k}`,
      "DEN",
      now + Math.max(1, Math.floor(((denDayEnd - now) * k) / 10)),
      {
        arrivalAirport: "ORD",
        lastUpdated: UA_SCHEDULE - 5 * HOUR,
      }
    );
  }
  addIndexingHistory(db, "N1UA", "DEN", "ORD", now);
  app = createApp(db);
});

afterAll(() => {
  if (savedWebhook === undefined) Reflect.deleteProperty(process.env, "SLACK_WEBHOOK_URL");
  else process.env.SLACK_WEBHOOK_URL = savedWebhook;
  db.close();
});

describe("the schedule's own time", () => {
  test("is the newest write to that airline's flights, and no other airline's", () => {
    expect(getNewestScheduleWrite(db, "UA")).toBe(UA_SCHEDULE);
    expect(getNewestScheduleWrite(db, "AS")).toBe(AS_SCHEDULE);
    expect(getNewestScheduleWrite(db, "HA")).toBeNull();

    const reader = createReaderFactory(db);
    expect(reader("UA").getScheduleUpdatedRaw()).toBe(iso(UA_SCHEDULE));
    expect(reader("AS").getScheduleUpdatedRaw()).toBe(iso(AS_SCHEDULE));
    expect(reader("HA").getScheduleUpdatedRaw()).toBeNull();
    // The hub's is the newest of its airlines'.
    expect(reader("ALL").getScheduleUpdatedRaw()).toBe(iso(UA_SCHEDULE));
  });

  test("leaves the airline's lastUpdated stamp and its readers alone", () => {
    const reader = createReaderFactory(db);
    expect(reader("AS").getLastUpdatedRaw()).toBe(iso(FLEET_STAMP));
    expect(reader("UA").getLastUpdatedRaw()).toBe(iso(UA_FLEET_STAMP));
    // Reading the schedule's time writes nothing: the stamp keeps one owner.
    expect(getMeta(db, "lastUpdated", "AS")).toBe(iso(FLEET_STAMP));
  });

  test("with no flights held, a page falls back to the data stamp under its old words", () => {
    const empty = makeFreshDb();
    const reader = createReaderFactory(empty)("AS");
    expect(pageStamp(reader)).toBeNull();
    expect(stampSentence(null)).toBe("");

    setMeta(empty, "lastUpdated", iso(FLEET_STAMP), "AS");
    const stamp = pageStamp(reader);
    expect(stamp).toEqual({ at: iso(FLEET_STAMP), of: "data" });
    expect(stampSentence(stamp)).toBe(` Data updated ${utcDateTime(iso(FLEET_STAMP))}.`);
    empty.close();
  });

  test("is held back while the schedule's source is quiet, like the data stamp", async () => {
    const quiet = makeFreshDb();
    const T0 = (now - 40 * HOUR) * 1000;
    addFlight(quiet, "N1AS", "AS100", "SEA", now + HOUR, { airline: "AS", lastUpdated: now });
    recordSourceSuccess(quiet, "flight_schedule", "ALL", T0);
    await checkSourceHealth(quiet, { now: now * 1000 });
    expect(createReaderFactory(quiet)("AS").getScheduleUpdatedRaw()).toBe(
      new Date(T0).toISOString()
    );
    quiet.close();
  });
});

describe("pages that list flights", () => {
  const scheduleWords = (sec: number) => `Schedule last refreshed ${utcDateTime(iso(sec))}`;

  for (const [name, host, schedule, fleet] of [
    ["Alaska", AS, AS_SCHEDULE, FLEET_STAMP],
    ["United", UA, UA_SCHEDULE, UA_FLEET_STAMP],
  ] as const) {
    test(`${name}'s /routes carries the schedule's time, worded as the schedule's`, async () => {
      const { status, text } = await bodyOf(app, "/routes", host);
      expect(status).toBe(200);
      expect(text).toContain(scheduleWords(schedule));
      // One plane's write is not every flight's age: the sentence says so.
      expect(text).toContain("some flights were read hours earlier");
      // The map's caption gives the time alone: the clause is under the table.
      expect(text).toContain(`${scheduleWords(schedule)}.`);
      expect(text).not.toContain("Data updated");
      expect(text).not.toContain(utcDateTime(iso(fleet)));
    });
  }

  test("United's airport page and airport ranking carry it too", async () => {
    const page = await bodyOf(app, "/routes/DEN", UA);
    expect(page.status).toBe(200);
    expect(page.text).toContain(scheduleWords(UA_SCHEDULE));
    expect(page.text).not.toContain("Data updated");

    const routes = await bodyOf(app, "/routes", UA);
    expect(routes.text).toContain(`as we held the schedule at ${utcDateTime(iso(UA_SCHEDULE))}`);
  });
});
