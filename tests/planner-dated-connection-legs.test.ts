/**
 * A dated plan reads each connection leg the way the dated flight check
 * scoped to that leg reads it, as it already read the trip's own nonstop.
 *
 * - A leg whose plane that day the check answers as verified without
 *   Starlink keeps only the chance of a swap onto a Starlink plane, which is
 *   under the leg floor: the plan offers the pair's next flight that connects,
 *   or no connection through that hub, never that leg at its usual odds.
 * - A plane whose Wi-Fi was never verified, on file or not, listed or not, is
 *   no such no: the check answers the usual odds for it, and so does the plan.
 * - An undated plan reads no day's plane.
 *
 * Seeded on fresh databases: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import {
  plannerStoredNo,
  resolveFlightVerdict,
  storedNoOn,
  verdictSummary,
} from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { type Itinerary, planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { flightDateWindow, zonedWallTimeSec } from "../src/utils/airport-tz";
import { addFleet, addPlane, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const now = unixNow();
const day = (n: number) => new Date((now + n * DAY_SEC) * 1000).toISOString().slice(0, 10);
/** An hour on the West Coast's clock, as an airline keeps its times. At fixed
 * UTC hours a connection was missed when the clocks change (March 13, 2027). */
const at = (n: number, hour: number) => zonedWallTimeSec(day(n), hour * 60, "America/Los_Angeles");
const tomorrow = day(1);
type Reader = ReturnType<ReturnType<typeof createReaderFactory>>;
const planOn = (reader: Reader, date: string) =>
  planRoute(reader, "LAX", "ORD", {
    targetDateUnix: flightDateWindow(date)!.mid,
    storedNo: plannerStoredNo(AIRLINES.UA, reader),
  });
const legsOf = (its: Itinerary[]) => its.flatMap((it) => it.legs);
const viaOf = (its: Itinerary[], hub: string) => its.find((it) => it.via.join() === hub);

function logged(
  db: Database,
  fn: string,
  tail: string,
  dep: number,
  pair: [string, string],
  hours: number
) {
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + hours * 3600,
    now,
    now
  );
}

function scheduled(
  db: Database,
  fn: string,
  tail: string,
  dep: number,
  pair: [string, string],
  hours: number
) {
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(tail, fn, pair[0], pair[1], dep, dep + hours * 3600, now);
}

const STARLINK = ["N101UA", "N102UA", "N103UA", "N104UA", "N105UA"];
const VIASAT = ["N201UA", "N202UA"];
const UNREAD = "N301UA";
const UNLISTED = "N999ZZ";
const LISTED_UNVERIFIED = "N401UA";

type LegTomorrow = "no_starlink" | "unread" | "unlisted" | "listed_unverified";

/**
 * LAX-ORD with no nonstop: one-stops via SFO (UA210, then UA220 or the later
 * UA222) and via DEN (UA310, UA320). UA220 flies a Starlink plane every
 * logged day, UA222 about half of them, so a plan takes UA220 on its usual
 * odds. `ua220Tomorrow` says what we hold for UA220's own plane tomorrow.
 */
function seed(ua220Tomorrow: LegTomorrow | null): Database {
  const db = makeFreshDb();
  for (const t of STARLINK) {
    addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX" });
  }
  for (const t of VIASAT) {
    addFleet(db, t, "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY_SEC,
    });
  }
  for (let d = -7; d <= -1; d++) {
    logged(db, "UA210", "N101UA", at(d, 7), ["LAX", "SFO"], 1.2);
    logged(db, "UA220", "N102UA", at(d, 9.5), ["SFO", "ORD"], 4);
    logged(db, "UA222", d % 2 === 0 ? "N105UA" : "N202UA", at(d, 10.5), ["SFO", "ORD"], 4);
    logged(db, "UA310", "N103UA", at(d, 7), ["LAX", "DEN"], 2.3);
    logged(db, "UA320", "N104UA", at(d, 10.5), ["DEN", "ORD"], 2.3);
  }
  // On the Starlink-plane schedule yesterday, so both are legs of the graph.
  scheduled(db, "UA220", "N102UA", at(-1, 9.5), ["SFO", "ORD"], 4);
  scheduled(db, "UA222", "N105UA", at(-2, 10.5), ["SFO", "ORD"], 4);
  scheduled(db, "UA210", "N101UA", at(1, 7), ["LAX", "SFO"], 1.2);
  scheduled(db, "UA310", "N103UA", at(1, 7), ["LAX", "DEN"], 2.3);
  scheduled(db, "UA320", "N104UA", at(1, 10.5), ["DEN", "ORD"], 2.3);
  if (ua220Tomorrow === "no_starlink") {
    // A lookup of UA220 for tomorrow found a Viasat 757 on it.
    logged(db, "UA220", "N201UA", at(1, 9.5), ["SFO", "ORD"], 4);
  } else if (ua220Tomorrow === "unread") {
    addFleet(db, UNREAD, "unknown", { aircraftType: "Boeing 757-224" });
    logged(db, "UA220", UNREAD, at(1, 9.5), ["SFO", "ORD"], 4);
  } else if (ua220Tomorrow === "unlisted") {
    logged(db, "UA220", UNLISTED, at(1, 9.5), ["SFO", "ORD"], 4);
  } else if (ua220Tomorrow === "listed_unverified") {
    addPlane(db, LISTED_UNVERIFIED, null, { aircraft: "Boeing 757-224" });
    logged(db, "UA220", LISTED_UNVERIFIED, at(1, 9.5), ["SFO", "ORD"], 4);
  }
  return db;
}

/**
 * The dated check's own answer for the leg with no lookup made: what an
 * earlier lookup stored, as the page's first paint and the planner read it.
 */
async function checkOf(
  reader: Reader,
  flight: string,
  date: string,
  route: string
): Promise<boolean | null> {
  const [origin, destination] = route.split("-");
  const verdict = await resolveFlightVerdict(AIRLINES.UA, reader, flight, date, {
    lookupTail: null,
    storedSightings: true,
    now,
    leg: { origin, destination },
  });
  if (verdict.kind === "invalid_date" || verdict.kind === "invalid_flight_number") return null;
  return verdictSummary(verdict).hasStarlink;
}

describe("a connection leg the check says has no Starlink that day", () => {
  let reader: Reader;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    const db = seed("no_starlink");
    reader = createReaderFactory(db)("UA");
    app = createApp(db);
  });
  afterAll(() => setAssignmentFetcher(null));

  test("the flight check answers no for UA220 on SFO-ORD tomorrow", async () => {
    const no = storedNoOn(AIRLINES.UA, reader, "UA220", tomorrow, now);
    expect(no?.segments.every((s) => s.hasStarlink === false)).toBe(true);
    expect(await checkOf(reader, "UA220", tomorrow, "SFO-ORD")).toBe(false);
  });

  test("undated, the plan connects through SFO on UA220 at its usual odds", () => {
    const viaSfo = viaOf(planRoute(reader, "LAX", "ORD").itineraries, "SFO");
    expect(viaSfo?.legs.map((l) => l.flight_number)).toEqual(["UA210", "UA220"]);
  });

  test("tomorrow the plan takes the next SFO-ORD flight, never UA220", () => {
    const plan = planOn(reader, tomorrow);
    expect(legsOf(plan.itineraries).some((l) => l.flight_number === "UA220")).toBe(false);
    const viaSfo = viaOf(plan.itineraries, "SFO");
    expect(viaSfo?.legs.map((l) => l.flight_number)).toEqual(["UA210", "UA222"]);
    expect(viaOf(plan.itineraries, "DEN")).toBeDefined();
  });

  test("with no later flight on the pair, no connection through SFO is offered as Starlink on every leg", () => {
    const db = seed("no_starlink");
    db.query("DELETE FROM upcoming_flights WHERE flight_number = 'UA222'").run();
    const only = createReaderFactory(db)("UA");
    const plan = planOn(only, tomorrow);
    expect(plan.itineraries.some((it) => it.coverage === "full" && it.via.join() === "SFO")).toBe(
      false
    );
    // It may still be named as the leg without Starlink, never at its usual odds.
    for (const l of legsOf(plan.itineraries).filter((l) => l.flight_number === "UA220"))
      expect(l.probability).toBeLessThan(0.1);
    expect(viaOf(plan.itineraries, "DEN")).toBeDefined();
  });

  test("every leg /api/plan-route offers that day is one the check does not call no", async () => {
    const body = (await jsonOf(
      app,
      `/api/plan-route?origin=LAX&destination=ORD&date=${tomorrow}`,
      UA
    )) as { itineraries: Itinerary[] };
    const legs = legsOf(body.itineraries).filter((l) => l.flight_number !== "(any)");
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.some((l) => l.flight_number === "UA220")).toBe(false);
    for (const leg of legs) {
      expect(await checkOf(reader, leg.flight_number, leg.date ?? tomorrow, leg.route)).not.toBe(
        false
      );
    }
  });

  test("the itinerary tool says the same", async () => {
    const dated = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
      date: tomorrow,
    });
    expect(dated.text).not.toContain("UA220");
    expect(dated.text).toContain("UA222");
    const undated = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
    });
    expect(undated.text).toContain("UA220");
  });
});

/**
 * UA220's plane tomorrow has never had its Wi-Fi verified: the check answers
 * no no for it, so the plan keeps UA220 at its usual odds.
 */
describe("a connection leg on a plane whose Wi-Fi was never verified that day", () => {
  const cases: { name: string; seed: LegTomorrow }[] = [
    { name: "on file, Wi-Fi never read", seed: "unread" },
    { name: "in none of our tables", seed: "unlisted" },
    { name: "on the Starlink list, unverified", seed: "listed_unverified" },
  ];
  for (const c of cases) {
    describe(c.name, () => {
      let reader: Reader;
      let app: ReturnType<typeof createApp>;

      beforeAll(() => {
        setAssignmentFetcher(async () => []);
        const db = seed(c.seed);
        reader = createReaderFactory(db)("UA");
        app = createApp(db);
      });
      afterAll(() => setAssignmentFetcher(null));

      test("the plan keeps UA220 at its usual odds, and the check calls it no no", async () => {
        const usual = viaOf(planRoute(reader, "LAX", "ORD").itineraries, "SFO")!.legs[1];
        expect(usual.flight_number).toBe("UA220");
        const viaSfo = viaOf(planOn(reader, tomorrow).itineraries, "SFO");
        const leg = viaSfo?.legs[1];
        expect(leg?.flight_number).toBe("UA220");
        expect(leg?.probability).toBe(usual.probability);
        expect(leg?.confirmed).toBe(false);
        expect(await checkOf(reader, "UA220", tomorrow, "SFO-ORD")).not.toBe(false);
      });

      test("/api/plan-route and the itinerary tool offer UA220", async () => {
        const body = (await jsonOf(
          app,
          `/api/plan-route?origin=LAX&destination=ORD&date=${tomorrow}`,
          UA
        )) as { itineraries: Itinerary[] };
        expect(viaOf(body.itineraries, "SFO")?.legs[1].flight_number).toBe("UA220");
        const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
          origin: "LAX",
          destination: "ORD",
          date: tomorrow,
        });
        expect(text).toContain("UA220");
      });
    });
  }
});
