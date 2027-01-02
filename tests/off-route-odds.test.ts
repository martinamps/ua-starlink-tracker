/**
 * Odds for a route its United mainline number has none of its own on. They go
 * by the number's other routes, and are graded low: where they said 60% or
 * more, two in five such flights had Starlink. The figure stays, and each
 * answer says why it is unsure. Express numbers and a number's own routes
 * keep their answers.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import {
  planRoute,
  predictFlight,
  predictLeg,
  predictLegOrFlight,
} from "../src/scripts/starlink-predictor";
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
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2027-01-01T18:00:00Z");
const date = (days: number) => new Date((NOW + days * DAY) * 1000).toISOString().slice(0, 10);

const FN = "UA700";
const EXPRESS = "UA4700";
const NEW = "origin=DEN&destination=BOS";
const OWN = "origin=SFO&destination=ORD";
const PLANE = "N111UA";
const other = (fn: string) =>
  `hese odds go by all ${fn} flights, so they're unsure for this route.`;
const WHY = `We don't know yet which planes usually fly ${FN} from DEN to BOS. T${other(FN)}`;

let db: Database;
let app: ReturnType<typeof createApp>;
const reader = () => createReaderFactory(db)("UA");

/** Thirty checks of the number's planes, nine in ten with Starlink, and its last week SFO-ORD. */
function flown(fn: string) {
  for (let d = 30; d >= 1; d--) {
    const on = d % 10 !== 0;
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
    ).run(on ? PLANE : "N222UA", NOW - d * DAY, on ? 1 : 0, on ? "Starlink" : "Viasat", fn);
  }
  for (let d = 7; d >= 1; d--) log(fn, "SFO", "ORD", NOW - d * DAY);
  cached(fn, "SFO", "ORD");
}

function log(fn: string, from: string, to: string, dep: number) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    PLANE,
    dep,
    dep + 3 * HOUR,
    dep - DAY,
    Math.min(dep, NOW)
  );
}

const cached = (fn: string, from: string, to: string) =>
  db
    .query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 3)`
    )
    .run(fn, from, to, 3 * HOUR, NOW - DAY, NOW - HOUR);

const check = (leg = "", fn = FN, day = 5) =>
  jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${date(day)}&${leg}`, UA);
const hub = (leg = "", fn = FN) =>
  jsonOf(app, `/api/check-any-flight?flight_number=${fn}&date=${date(5)}&${leg}`, HUB);
const page = async (path: string) =>
  readableText(
    (await bodyOf(app, `/check-flight/${path}`, UA)).text.replace(/<script[\s\S]*?<\/script>/g, "")
  );
const entry = async (leg: string, fn = FN) =>
  (await bodyOf(app, `/cal/${fn}/${date(5)}.ics?${leg}`, UA)).text
    .replace(/\r?\n[ \t]/g, "")
    .replace(/\\,/g, ",");
const assistant = async (origin: string, destination: string, fn = FN) =>
  (
    await mcpTool(app, UA, "check_flight", {
      flight_number: fn,
      date: date(5),
      origin,
      destination,
    })
  ).text;

/** Whether build 2.5.0 of the extension puts its badge on a card of this one flight. */
const badged = (body: unknown, fn = FN) =>
  extLib.shouldBadge({
    ...extLib.combineClaims([{ ...extLib.normalizeClaim(body), flightNumber: fn }]),
    oneFlight: true,
  });

beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  addPlane(db, PLANE, "Starlink", { aircraft: "Boeing 737-824" });
  addFleet(db, PLANE, "confirmed", { aircraftType: "Boeing 737-824" });
  addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 737-824" });
  flown(FN);
  flown(EXPRESS);
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

describe("a mainline number asked about on a route it has no odds of its own on", () => {
  test("has the number's figure, graded low, and the extension shows no badge", async () => {
    const [asked, own] = [await check(NEW), await check(OWN)];
    const usual = predictFlight(reader(), FN);
    expect(usual.confidence).toBe("high");
    expect(predictLegOrFlight(reader(), FN, "DEN", "BOS")).toEqual({ ...usual, confidence: "low" });
    expect(asked.prediction.confidence).toBe("low");
    expect(asked.prediction.n_observations).toBe(usual.n_observations);
    expect(asked.prediction.probability).toBeGreaterThan(extLib.FLIGHT_ODDS_BADGE_THRESHOLD);
    expect(asked.message).toContain(WHY);
    expect(badged(asked)).toBe(false);

    expect(own.prediction.confidence).toBe("high");
    expect(own.message).not.toContain(other(FN));
    expect(badged(own)).toBe(true);
  });

  test("is graded low on the all-airlines site too, which says why", async () => {
    const [asked, own] = [await hub(NEW), await hub(OWN)];
    expect(asked.confidence).toBe("low");
    expect(asked.probability).toBe((await check(NEW)).prediction.probability);
    expect(asked.reason).toContain(WHY);
    expect(own.confidence).toBe("high");
    expect(own.reason).not.toContain(other(FN));
  });

  test("its page says the odds are unsure, for a date and for none", async () => {
    for (const path of [`${FN}/${date(5)}`, FN]) {
      const asked = await page(`${path}?${NEW}`);
      expect(asked.split(WHY)).toHaveLength(2);
      for (const same of [path, `${path}?${OWN}`])
        expect(await page(same)).not.toContain(other(FN));
    }
  });

  test("the calendar entry and the assistants' answer say it", async () => {
    expect(await entry(NEW)).toContain(WHY);
    expect(await assistant("DEN", "BOS")).toContain(WHY);
    expect(await entry(OWN)).not.toContain(other(FN));
    expect(await assistant("SFO", "ORD")).not.toContain(other(FN));
  });

  test("a day on which we see it fly elsewhere says that, then why", async () => {
    addFlight(db, PLANE, FN, "SFO", NOW + DAY, { arrivalAirport: "ORD", lastUpdated: NOW });
    const asked = await check(NEW, FN, 1);
    expect(asked.prediction.confidence).toBe("low");
    expect(asked.message).toContain(`we see it flying SFO → ORD. T${other(FN)}`);
    const { text } = await mcpTool(app, UA, "check_flight", {
      flight_number: FN,
      date: date(1),
      origin: "DEN",
      destination: "BOS",
    });
    expect(text).toContain("leg unmatched");
    expect(text).toContain(WHY);
  });

  test("the route's list and the plans call it low, until a Starlink plane is down for it", async () => {
    cached(FN, "DEN", "BOS");
    // Odds above the share of such planes that stay on their flight.
    db.query(
      "UPDATE starlink_verification_log SET has_starlink = 1, wifi_provider = 'Starlink'"
    ).run();
    const usual = predictFlight(reader(), FN);
    const listed = async () =>
      (await mcpTool(app, UA, "predict_route_starlink", { origin: "DEN", destination: "BOS" }))
        .text;
    addFlight(db, PLANE, FN, "DEN", NOW + 4 * HOUR, { arrivalAirport: "BOS", lastUpdated: NOW });
    expect(await listed()).toMatch(/UA700.*low confidence/);
    const legOn = (day: number) =>
      planRoute(reader(), "DEN", "BOS", { targetDateUnix: utc(`${date(day)}T12:00:00Z`) })
        .itineraries[0]?.legs[0];
    expect(legOn(5)).toMatchObject({ flight_number: FN, confidence: "low" });
    expect(legOn(0)).toMatchObject({
      flight_number: FN,
      probability: usual.probability,
      method: usual.method,
      confidence: "high",
      confirmed: true,
    });
  });
});

test("one flight of its own on the route, and its answer is that route's", async () => {
  log(FN, "DEN", "BOS", NOW - 6 * HOUR);
  expect(predictLeg(reader(), FN, "DEN", "BOS")).not.toBeNull();
  expect((await check(NEW)).message).not.toContain(other(FN));
});

test("an Express number keeps its grade and its words on a new route", async () => {
  const asked = await check(NEW, EXPRESS);
  expect(asked.prediction.confidence).toBe("high");
  expect(badged(asked, EXPRESS)).toBe(true);
  const said = [
    asked.message,
    await page(`${EXPRESS}/${date(5)}?${NEW}`),
    await page(`${EXPRESS}?${NEW}`),
    await entry(NEW, EXPRESS),
    await assistant("DEN", "BOS", EXPRESS),
  ];
  for (const words of said) expect(words).not.toContain(other(EXPRESS));
});
