/**
 * The odds tool on a day check_flight answers with a logged no. On the hub,
 * check_flight reads back the no an earlier lookup logged, and the odds tool
 * printed ~70% beside it unless a schedule row of the number sat near the
 * date. On United's site, check_flight's firm No mostly comes from a live
 * lookup that logs the plane it names (UA1234 on 20 Dec: No on N17482, odds
 * ~48%). The odds tool now gives check_flight's answer wherever the log holds
 * that no, and makes no lookup of its own.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

// 08:00 in Los Angeles, at least two hours out: one local date everywhere.
const laHour = (sec: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(sec * 1000))
  );
const DEP = (() => {
  let t = now + 2 * HOUR;
  t -= t % HOUR;
  while (laHour(t) !== 8) t += HOUR;
  return t;
})();
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
  new Date(DEP * 1000)
);

const leg = (fn: string, tail: string, departure: number, pair: [string, string]) => ({
  flight_number: fn,
  departure_airport: pair[0],
  arrival_airport: pair[1],
  departure_time: departure,
  arrival_time: departure + 3 * HOUR,
  tail_number: tail,
});

let db: Database;
let app: ReturnType<typeof createApp>;
let lookups = 0;
// What the live lookup finds, per flight number.
let found: Record<string, ReturnType<typeof leg>[]> = {};

const odds = (host: string, fn: string, date = DATE) =>
  mcpTool(app, host, "predict_flight_starlink", { flight_number: fn, date });
const check = (host: string, fn: string, date = DATE) =>
  mcpTool(app, host, "check_flight", { flight_number: fn, date });
const ODDS = /Starlink probability/;

// A fresh fetcher also empties the lookup cache, so each count starts cold.
const setFetcher = () =>
  setAssignmentFetcher(async (fn) => {
    lookups++;
    return (found[fn] ?? []).map((l) => ({
      origin: l.departure_airport,
      destination: l.arrival_airport,
      departure_time: l.departure_time,
      arrival_time: l.arrival_time,
      tail_number: l.tail_number,
      aircraft_model: "Boeing 737 MAX 9",
    }));
  });

beforeAll(() => {
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  addFleet(db, "N1OLD", "negative", {
    aircraftType: "Boeing 757-200",
    verifiedWifi: "Panasonic",
    verifiedAt: now - 2 * DAY,
  });
  // Listed: a Starlink plane, and one checked as Panasonic.
  addPlane(db, "N1STR", "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N1STR", "confirmed", {
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
    verifiedAt: now - 2 * DAY,
  });
  addPlane(db, "N9NO", "Panasonic", { aircraft: "Airbus A320" });
  addFleet(db, "N9NO", "negative", {
    aircraftType: "Airbus A320",
    verifiedWifi: "Panasonic",
    verifiedAt: now - 2 * DAY,
  });
  addFleet(db, "N2VSAT", "negative", {
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Viasat",
    verifiedAt: now - 2 * DAY,
  });
  // Each number has a history two-thirds Starlink, so its odds read ~70%.
  const checked = db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
  );
  for (const fn of ["UA457", "UA458", "UA459", "UA460", "UA461", "UA462"]) {
    for (let k = 1; k <= 20; k++) {
      const yes = k % 3 ? 1 : 0;
      checked.run(yes ? "N1STR" : "N1OLD", now - k * DAY, yes, yes ? "Starlink" : "Panasonic", fn);
    }
  }
  // A no an earlier lookup logged on the checked plane, with no schedule row.
  logFlightAssignments(
    db,
    "UA",
    "N1OLD",
    [leg("UA457", "N1OLD", DEP, ["LAX", "ORD"])],
    now - 5 * HOUR
  );
  // One leg on the checked plane, the next on a tail we hold no status for.
  logFlightAssignments(
    db,
    "UA",
    "N1OLD",
    [leg("UA458", "N1OLD", DEP, ["LAX", "ORD"])],
    now - 5 * HOUR
  );
  logFlightAssignments(
    db,
    "UA",
    "N1UNK",
    [leg("UA458", "N1UNK", DEP + 5 * HOUR, ["ORD", "CLE"])],
    now - 5 * HOUR
  );
  for (const fn of ["UA461", "UA462"]) {
    addFlight(db, "N9NO", fn, "LAX", DEP, { arrivalAirport: "ORD", lastUpdated: now - 600 });
  }
  // A no logged two days ago: older than any read-back.
  logFlightAssignments(
    db,
    "UA",
    "N1OLD",
    [leg("UA460", "N1OLD", DEP, ["LAX", "ORD"])],
    now - 2 * DAY
  );
  setFetcher();
  app = createApp(db);
});

afterAll(() => setAssignmentFetcher(null));

describe("on the hub, the odds tool answers a logged no as check_flight does", () => {
  test("a logged no with no schedule row near: check_flight's No, not odds", async () => {
    const before = lookups;
    const c = await check(HUB, "UA457");
    const o = await odds(HUB, "UA457");
    expect(c.text).toContain("No Starlink");
    expect(o.isError).toBeFalsy();
    expect(o.text).toContain("already assigned");
    expect(o.text).toContain(c.text);
    expect(o.text).not.toMatch(ODDS);
    expect(lookups).toBe(before);
  });

  test("a logged leg on a tail we hold no status for keeps the odds on both", async () => {
    const c = await check(HUB, "UA458");
    const o = await odds(HUB, "UA458");
    expect(c.text).toMatch(ODDS);
    expect(o.text).toMatch(ODDS);
    expect(o.text).not.toContain("already assigned");
  });
});

describe("on United's site, the odds tool reads the no check_flight's lookup logged", () => {
  const LAST_CHECK = /our last live check of this flight, at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/;

  test("after check_flight's lookup names a checked plane, the odds tool says the same No with no lookup", async () => {
    found = { UA459: [leg("UA459", "N2VSAT", DEP, ["LAX", "ORD"])] };
    const before = lookups;
    const first = await odds(UA, "UA459");
    // Nothing logged yet: the odds as before, and no lookup made for them.
    expect(first.text).toMatch(ODDS);
    expect(lookups).toBe(before);

    const c = await check(UA, "UA459");
    expect(c.text).toContain("No Starlink");
    expect(c.text).toContain("N2VSAT");
    const made = lookups;
    expect(made).toBeGreaterThan(before);

    const o = await odds(UA, "UA459");
    expect(o.isError).toBeFalsy();
    expect(o.text).toMatch(LAST_CHECK);
    expect(o.text).toContain(c.text);
    expect(o.text).not.toMatch(ODDS);
    expect(lookups).toBe(made);
  });

  // The read-back stands in for a lookup the odds tool doesn't make, so it
  // says when ours was: check_flight's own lookup could find another plane since.
  test("a logged no read back answers with no lookup, and dates the lookup it rests on", async () => {
    const before = lookups;
    const o = await odds(UA, "UA457");
    expect(o.text).toMatch(LAST_CHECK);
    expect(o.text).toContain("N1OLD");
    expect(o.text).not.toContain("already assigned");
    expect(o.text).not.toMatch(ODDS);
    expect(lookups).toBe(before);
  });

  test("a no logged past the read-back age keeps the odds", async () => {
    const before = lookups;
    for (const host of [UA, HUB]) {
      const o = await odds(host, "UA460");
      expect(o.text).toMatch(ODDS);
      expect(o.text).not.toContain("already assigned");
    }
    expect(lookups).toBe(before);
  });

  test("a logged leg on a tail we hold no status for keeps the odds", async () => {
    const before = lookups;
    const o = await odds(UA, "UA458");
    expect(o.text).toMatch(ODDS);
    expect(o.text).not.toContain("already assigned");
    expect(lookups).toBe(before);
  });
});

// A schedule row on a listed plane checked as not Starlink: check_flight
// still looks up live, for a swap or a leg on another plane, and the odds
// tool gives that same answer with no more lookups than check_flight makes.
describe("on United's site, a schedule row is answered as check_flight answers it", () => {
  test("a swap onto a Starlink plane: the same Yes", async () => {
    found = { UA461: [leg("UA461", "N1STR", DEP, ["LAX", "ORD"])] };
    setFetcher();
    let before = lookups;
    const c = await check(UA, "UA461");
    const checkLookups = lookups - before;
    expect(c.text).toContain("N1STR");
    expect(c.text).not.toContain("No Starlink");

    setFetcher();
    before = lookups;
    const o = await odds(UA, "UA461");
    expect(o.text).toContain("already assigned");
    expect(o.text).toContain(c.text);
    expect(lookups - before).toBeLessThanOrEqual(checkLookups);
  });

  test("a later leg on a plane we hold no status for: the same not-sure answer", async () => {
    found = {
      UA462: [
        leg("UA462", "N9NO", DEP, ["LAX", "ORD"]),
        leg("UA462", "N1UNK", DEP + 5 * HOUR, ["ORD", "CLE"]),
      ],
    };
    setFetcher();
    let before = lookups;
    const c = await check(UA, "UA462");
    const checkLookups = lookups - before;
    expect(c.text).toContain("N1UNK");

    setFetcher();
    before = lookups;
    const o = await odds(UA, "UA462");
    expect(o.text).toContain("already assigned");
    expect(o.text).toContain(c.text);
    expect(lookups - before).toBeLessThanOrEqual(checkLookups);
  });
});
