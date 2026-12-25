/**
 * A past flight reads "had" or "did not have" a Starlink plane only on a flag
 * read on the flight's day. Driven through the real writers and the real API
 * handler, since the fault was in what they wrote: a lookup still answers for
 * a day after the date, and each one rewrote the row's flag from the tables
 * as they stood then. Seeded on a fresh database; the lookup is stubbed and
 * every outside request refused.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  logFlightAssignments,
  logResolvedAssignments,
  pruneAssignmentLog,
} from "../src/database/assignment-log";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
// The clock is read once, here, and held at that reading while the file's
// tests run. Left running, a UTC midnight between this reading and a check
// put YESTERDAY outside the day a lookup answers for, and no lookup was made.
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const at = (day: string, hourUtc: number) =>
  Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + hourUtc * HOUR;

// London's yesterday: over at the airport, and still inside the day a lookup
// answers for, whatever the hour the suite runs at. 10:00Z has always left.
const YESTERDAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(
  new Date((now - DAY) * 1000)
);
const DEPARTED = at(YESTERDAY, 10);
const THREE_DAYS_AGO = isoDay(now - 3 * DAY);

let db: Database;
let app: ReturnType<typeof createApp>;
let lookups = 0;
let returned: unknown[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async () => {
    throw new Error("outside request refused in this test");
  }) as unknown as typeof fetch;
  setAssignmentFetcher((async () => {
    lookups++;
    return returned;
  }) as never);
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  addPlane(db, "N301ZZ", "Starlink", { aircraft: "ERJ-175" });
  addFleet(db, "N301ZZ", "confirmed", { aircraftType: "Embraer E175", verifiedWifi: "Starlink" });
  addFleet(db, "N800ZZ", "negative", {
    aircraftType: "Airbus A319-131",
    verifiedWifi: "Panasonic",
  });
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  globalThis.fetch = realFetch;
});

const route = (fn: string, origin: string, destination: string) =>
  db
    .query(
      `INSERT OR REPLACE INTO flight_routes
         (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 7200, ?, ?, 12)`
    )
    .run(fn, origin, destination, now - 90 * DAY, now - DAY);

const resolved = (tail: string, origin: string, destination: string, departure: number) => ({
  tail_number: tail,
  origin,
  destination,
  departure_time: departure,
  arrival_time: departure + 8 * HOUR,
});

const scheduled = (fn: string, origin: string, destination: string, departure: number) => ({
  flight_number: fn,
  departure_airport: origin,
  arrival_airport: destination,
  departure_time: departure,
  arrival_time: departure + 2 * HOUR,
});

const stored = (fn: string) =>
  db.query("SELECT * FROM flight_assignment_log WHERE flight_number = ?").get(fn) as {
    starlink: number | null;
    starlink_read_at: number | null;
    last_seen: number;
    departure_time: number;
  };

/** One API check of the past date, answered by the stubbed lookup with `tail`. */
async function checkPastDate(fn: string, tail: string): Promise<void> {
  returned = [{ ...resolved(tail, "LHR", "EWR", DEPARTED), aircraft_model: "Embraer E175" }];
  // A swapped fetcher clears the lookup cache, so each check is its own lookup.
  setAssignmentFetcher((async () => {
    lookups++;
    return returned;
  }) as never);
  const before = lookups;
  const res = await app.dispatch(
    req(`/api/check-flight?flight_number=${fn}&date=${YESTERDAY}`, UA)
  );
  expect(res.status).toBe(200);
  await res.text();
  // The check did reach the lookup and the log: without that this proves nothing.
  expect(lookups).toBe(before + 1);
  expect(stored(fn).last_seen).toBeGreaterThan(DEPARTED);
}

async function flownPage(fn: string, date: string) {
  const res = await app.dispatch(req(`/check-flight/${fn}/${date}`, UA));
  const html = await res.text();
  const section = html.match(/<section id="flown-answer"[\s\S]*?<\/section>/)?.[0] ?? "";
  return {
    html,
    section,
    states: [...section.matchAll(/data-flown="([a-z_]+)"/g)].map((m) => m[1]),
    answer: readableText(section.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " "),
    title: html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "",
    description: html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "",
  };
}

const HAD = /had a Starlink plane|On our Starlink list that day/;
const HAD_NOT = /did not have a Starlink plane|Not a Starlink plane by our records that day/;

describe("a flag written after the flight's day", () => {
  test("a plane listed the day after does not turn the flight into one that had Starlink", async () => {
    route("UA4001", "LHR", "EWR");
    // On no list of ours when it was seen on the flight, two hours out.
    logResolvedAssignments(
      db,
      ["UA"],
      "UA4001",
      [resolved("N901ZZ", "LHR", "EWR", DEPARTED)],
      DEPARTED - 2 * HOUR
    );
    expect((await flownPage("UA4001", YESTERDAY)).states).toEqual(["unknown"]);

    addPlane(db, "N901ZZ", "Starlink", { aircraft: "ERJ-175" });
    const listedOn = isoDay(DEPARTED + DAY);
    db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = 'N901ZZ'").run(listedOn);
    await checkPastDate("UA4001", "N901ZZ");

    // The row keeps the flag it took before departure, and when it took it.
    expect(stored("UA4001")).toMatchObject({
      starlink: null,
      starlink_read_at: DEPARTED - 2 * HOUR,
    });
    const p = await flownPage("UA4001", YESTERDAY);
    expect(p.states).toEqual(["unknown"]);
    expect(p.answer).not.toMatch(HAD);
    expect(p.title + p.description).not.toMatch(HAD);
    // What we do know: when we found the plane on a list, and that it was after.
    expect(p.answer).toMatch(/found this aircraft on a Starlink list on .+, after the flight/);
    expect(p.section).not.toContain(">Starlink plane<");
  });

  test("a plane that read as another provider afterwards still had Starlink that day", async () => {
    route("UA4002", "LHR", "EWR");
    addPlane(db, "N902ZZ", "Starlink", { aircraft: "ERJ-175" });
    logFlightAssignments(
      db,
      "UA",
      "N902ZZ",
      [scheduled("UA4002", "LHR", "EWR", DEPARTED)],
      DEPARTED - HOUR
    );
    noteLeftDepartures(
      db,
      ["UA"],
      [{ ...scheduled("UA4002", "LHR", "EWR", DEPARTED), departed_at: DEPARTED + 600 }]
    );
    expect((await flownPage("UA4002", YESTERDAY)).states).toEqual(["yes"]);

    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Panasonic' WHERE TailNumber = 'N902ZZ'"
    ).run();
    await checkPastDate("UA4002", "N902ZZ");

    expect(stored("UA4002")).toMatchObject({ starlink: 1, starlink_read_at: DEPARTED - HOUR });
    const p = await flownPage("UA4002", YESTERDAY);
    expect(p.states).toEqual(["yes"]);
    expect(p.answer).not.toMatch(HAD_NOT);
  });

  test("a row first written after departure is told as read then, with no 'had'", async () => {
    route("UA4005", "LHR", "EWR");
    await checkPastDate("UA4005", "N301ZZ");
    const row = stored("UA4005");
    expect(row.starlink).toBe(1);
    expect(row.starlink_read_at).toBeGreaterThan(DEPARTED);

    const p = await flownPage("UA4005", YESTERDAY);
    expect(p.states).toEqual(["undated"]);
    expect(p.answer).not.toMatch(HAD);
    expect(p.title + p.description).not.toMatch(HAD);
    expect(p.answer).toMatch(/when we read it on .+, after this flight's scheduled departure/);
    expect(p.answer).toMatch(/no reading of it from the flight's day/);
    expect(p.answer).toMatch(/found this aircraft on a Starlink list on/);
    expect(p.section).not.toContain(">Starlink plane<");
  });

  test("and the same for a plane without Starlink first read after departure", async () => {
    route("UA4006", "LHR", "EWR");
    await checkPastDate("UA4006", "N800ZZ");
    expect(stored("UA4006").starlink).toBe(0);
    const p = await flownPage("UA4006", YESTERDAY);
    expect(p.states).toEqual(["undated"]);
    expect(p.answer).not.toMatch(HAD_NOT);
    expect(p.title + p.description).not.toMatch(HAD_NOT);
  });

  test("a row an earlier version rewrote after departure is not trusted for the day", async () => {
    route("UA4007", "DEN", "ORD");
    const departure = at(THREE_DAYS_AGO, 17);
    // As the old writer left it: no read time, flag as of a sighting after departure.
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA4007', ?, 'DEN', 'ORD', 'N301ZZ', 1, ?, ?, ?, ?)`
    ).run(
      THREE_DAYS_AGO,
      departure,
      departure + 2 * HOUR,
      departure - 2 * HOUR,
      departure + 20 * HOUR
    );
    const p = await flownPage("UA4007", THREE_DAYS_AGO);
    expect(p.states).toEqual(["undated"]);
    expect(p.answer).not.toMatch(HAD);
  });

  test("a cached lookup replayed after departure does not rewrite the flag", () => {
    const departure = at(THREE_DAYS_AGO, 17);
    const fresh = makeFreshDb();
    const leg = [resolved("N903ZZ", "DEN", "ORD", departure)];
    logResolvedAssignments(fresh, ["UA"], "UA4008", leg, departure - 3 * HOUR);
    addPlane(fresh, "N903ZZ", "Starlink");
    // Fetched ten minutes before departure, written twenty minutes after it.
    logResolvedAssignments(fresh, ["UA"], "UA4008", leg, departure - 600, departure + 1200);
    const row = fresh
      .query("SELECT starlink, starlink_read_at, last_seen FROM flight_assignment_log")
      .get();
    expect(row).toEqual({
      starlink: null,
      starlink_read_at: departure - 3 * HOUR,
      last_seen: departure - 600,
    });
  });

  test("a sighting before departure still refreshes the flag, and the read time moves with the row", () => {
    const fresh = makeFreshDb();
    const departure = now - 20 * DAY;
    const leg = [scheduled("UA4009", "DEN", "ORD", departure)];
    logFlightAssignments(fresh, "UA", "N904ZZ", leg, departure - 30 * HOUR);
    addPlane(fresh, "N904ZZ", "Starlink");
    logFlightAssignments(fresh, "UA", "N904ZZ", leg, departure - HOUR);
    logFlightAssignments(fresh, "UA", "N904ZZ", leg, departure + 5 * HOUR);
    pruneAssignmentLog(fresh, now);
    expect(
      fresh.query("SELECT starlink, starlink_read_at, last_seen FROM flown_assignments").all()
    ).toEqual([
      { starlink: 1, starlink_read_at: departure - HOUR, last_seen: departure + 5 * HOUR },
    ]);
  });
});

describe("how close to departure the last sighting was", () => {
  const departure = at(THREE_DAYS_AGO, 17);
  const seenLast = (fn: string, tail: string, hoursBefore: number) => {
    route(fn, "DEN", "ORD");
    const leg = [scheduled(fn, "DEN", "ORD", departure)];
    logFlightAssignments(db, "UA", tail, leg, departure - 40 * HOUR);
    logFlightAssignments(db, "UA", tail, leg, departure - hoursBefore * HOUR);
  };

  test("five and a half hours of silence is 'was assigned', not 'had', and never 'close to departure'", async () => {
    seenLast("UA4003", "N301ZZ", 5.5);
    const p = await flownPage("UA4003", THREE_DAYS_AGO);
    expect(p.states).toEqual(["assigned_yes"]);
    expect(p.answer).toMatch(/was assigned a Starlink plane/);
    expect(p.answer).not.toMatch(/had a Starlink plane/);
    expect(p.answer).not.toMatch(/close to departure/);
    expect(p.answer).toMatch(/a change of aircraft in that time would not show/);
    expect(p.title + p.description).not.toMatch(/had a Starlink plane/);
  });

  test("the same silence on a plane without Starlink is 'was assigned' too", async () => {
    seenLast("UA4013", "N800ZZ", 3);
    const p = await flownPage("UA4013", THREE_DAYS_AGO);
    expect(p.states).toEqual(["assigned_no"]);
    expect(p.answer).not.toMatch(/did not have a Starlink plane/);
  });

  test("'close to departure' is said inside two hours, and after departure is said as that", async () => {
    seenLast("UA4014", "N301ZZ", 1.5);
    const near = await flownPage("UA4014", THREE_DAYS_AGO);
    expect(near.states).toEqual(["yes"]);
    expect(near.answer).toMatch(/close to departure/);

    seenLast("UA4015", "N301ZZ", 1);
    logFlightAssignments(
      db,
      "UA",
      "N301ZZ",
      [scheduled("UA4015", "DEN", "ORD", departure)],
      departure + 3 * HOUR
    );
    const after = await flownPage("UA4015", THREE_DAYS_AGO);
    expect(after.states).toEqual(["yes"]);
    expect(after.answer).not.toMatch(/close to departure/);
    expect(after.answer).toMatch(/when we last looked, after the scheduled departure time/);
  });

  test("the two sides of each cut never show the same figure", async () => {
    const gapOf = async (fn: string) =>
      (await flownPage(fn, THREE_DAYS_AGO)).answer.match(
        /, ([^,.]+) before the scheduled departure/
      )?.[1];
    // Either side of six hours, and of two, a minute's half apart.
    const sides: Array<[string, string, number, string]> = [
      ["UA4020", "UA4021", 6, "assigned_yes"],
      ["UA4022", "UA4023", 2, "yes"],
    ];
    for (const [inside, outside, cut, state] of sides) {
      seenLast(inside, "N301ZZ", cut - 1 / 120);
      seenLast(outside, "N301ZZ", cut + 1 / 120);
      const a = await flownPage(inside, THREE_DAYS_AGO);
      const b = await flownPage(outside, THREE_DAYS_AGO);
      expect(a.states).toEqual([state]);
      expect(b.states).not.toEqual([state]);
      const [insideGap, outsideGap] = [await gapOf(inside), await gapOf(outside)];
      expect(insideGap).toBeTruthy();
      expect(outsideGap).toBeTruthy();
      expect(insideGap).not.toBe(outsideGap);
    }
    // The reviewer's pair: 5.5 and 6.1 hours both read "about 6 hours".
    seenLast("UA4024", "N301ZZ", 6.1);
    expect(await gapOf("UA4003")).not.toBe(await gapOf("UA4024"));
  });
});

describe("the record panel at large text", () => {
  test("a row's value drops under its label instead of widening the panel", async () => {
    const p = await flownPage("UA4014", THREE_DAYS_AGO);
    // The label column no longer holds its width beside a value that can't shrink.
    const rows = [...p.section.matchAll(/<div class="([^"]*)"><dt class="([^"]*)"/g)];
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const [, row] of rows) expect(row.split(" ")).toContain("flex-wrap");
    const values = [...p.section.matchAll(/<dd class="([^"]*)"/g)].map((m) => m[1].split(" "));
    for (const classes of values) {
      expect(classes).toContain("flex-1");
      expect(classes).toContain("basis-32");
      expect(classes).toContain("min-w-0");
    }
    // Compiled, not JIT: the rule has to be in the stylesheet the page loads.
    const css = readFileSync(join(import.meta.dir, "..", "static", "tailwind.css"), "utf8");
    expect(css).toMatch(/\.basis-32\{flex-basis:calc\(var\(--spacing\) ?\* ?32\)/);
    expect(css).toMatch(/\.flex-wrap\{flex-wrap:wrap/);
  });
});
