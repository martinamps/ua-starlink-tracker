/**
 * A dated plan, the itinerary tool and the dated route board tell the story
 * the flight's own dated page tells.
 *
 * - The nonstop every connection is measured against is weighed by its odds
 *   on the searched day: a verified Starlink plane assigned is the confirmed
 *   tier, a plane the flight check reads that day as verified without
 *   Starlink leaves only the chance of a swap, and with neither it keeps its
 *   logged odds. A plane whose Wi-Fi was never verified, listed or not, is no
 *   such no: the check answers the usual odds for it, and so does the plan. A
 *   connection confirmed on Starlink planes that day used to give way to a
 *   nonstop that is usually ~100% even when the nonstop's plane that day had
 *   none.
 * - A leg flown two or more days out counts the installs expected by then,
 *   as the dated flight page scoped to that leg does (legOddsOnDate).
 *
 * Seeded on fresh databases: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { noShare } from "../src/airlines/ahead-shares";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setUnitedChecksStop } from "../src/airlines/united-checks";
import { plannerStoredNo, resolveFlightVerdict, storedNoOn } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { renderResults } from "../src/client/route-planner";
import { monthDay } from "../src/components/ui/format";
import { longDate } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  legOddsOnDate,
  planRoute,
  predictLeg,
  predictLegOrFlight,
  routeBaseline,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { flightDateWindow } from "../src/utils/airport-tz";
import { addFleet, addPlane, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = "airlinestarlinktracker.com";
const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (day: number, hourUtc: number) => dayStart + day * DAY_SEC + hourUtc * 3600;
const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const day = (n: number) => isoDay(now + n * DAY_SEC);
const noonOf = (date: string) => flightDateWindow(date)!.mid;
type Reader = ReturnType<ReturnType<typeof createReaderFactory>>;
/** A dated plan as the app and the itinerary tool ask for it: with the check's own no. */
const planOn = (reader: Reader, date: string) =>
  planRoute(reader, "LAX", "ORD", {
    targetDateUnix: noonOf(date),
    storedNo: plannerStoredNo(AIRLINES.UA, reader),
  });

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

function routeHistory(db: Database, fn: string, pair: [string, string], hours: number) {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 20)`
  ).run(fn, pair[0], pair[1], Math.round(hours * 3600), now - 30 * DAY_SEC, now);
}

const STARLINK = ["N101UA", "N102UA", "N103UA", "N104UA"];
const VIASAT = ["N201UA", "N202UA", "N203UA"];
/** On file, its Wi-Fi never read. */
const UNREAD = "N301UA";
/** In none of our tables. */
const UNLISTED = "N999ZZ";
/** On the Starlink list, its Wi-Fi never verified. */
const LISTED_UNVERIFIED = "N401UA";

type NonstopTomorrow = "no_starlink" | "starlink" | "unread" | "unlisted" | "listed_unverified";

/**
 * LAX-ORD as #720 found it: UA600 flies a Starlink plane every logged day;
 * the one-stop via SFO is on Starlink planes about half the days, and both
 * its flights are on verified Starlink planes tomorrow. `nonstopTomorrow`
 * says what we hold for UA600's own plane tomorrow.
 */
function seedLaxOrd(nonstopTomorrow: NonstopTomorrow | null): Database {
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
    logged(db, "UA600", "N103UA", at(d, 18), ["LAX", "ORD"], 4.2);
    logged(db, "UA210", d % 2 === 0 ? "N101UA" : "N201UA", at(d, 15), ["LAX", "SFO"], 1.2);
    logged(db, "UA220", d % 2 === 0 ? "N202UA" : "N102UA", at(d, 17.5), ["SFO", "ORD"], 4);
  }
  scheduled(db, "UA210", "N101UA", at(1, 15), ["LAX", "SFO"], 1.2);
  scheduled(db, "UA220", "N102UA", at(1, 17.5), ["SFO", "ORD"], 4);
  routeHistory(db, "UA600", ["LAX", "ORD"], 4.2);
  if (nonstopTomorrow === "no_starlink") {
    // A lookup of UA600 for tomorrow found a Viasat 757 on it.
    logged(db, "UA600", "N201UA", at(1, 18), ["LAX", "ORD"], 4.2);
  } else if (nonstopTomorrow === "starlink") {
    scheduled(db, "UA600", "N103UA", at(1, 18), ["LAX", "ORD"], 4.2);
  } else if (nonstopTomorrow === "unread") {
    addFleet(db, UNREAD, "unknown", { aircraftType: "Boeing 757-224" });
    logged(db, "UA600", UNREAD, at(1, 18), ["LAX", "ORD"], 4.2);
  } else if (nonstopTomorrow === "unlisted") {
    logged(db, "UA600", UNLISTED, at(1, 18), ["LAX", "ORD"], 4.2);
  } else if (nonstopTomorrow === "listed_unverified") {
    addPlane(db, LISTED_UNVERIFIED, null, { aircraft: "Boeing 757-224" });
    logged(db, "UA600", LISTED_UNVERIFIED, at(1, 18), ["LAX", "ORD"], 4.2);
  }
  return db;
}

describe("a dated plan weighs the nonstop by its odds that day", () => {
  let db: Database;
  let reader: Reader;
  let app: ReturnType<typeof createApp>;
  const tomorrow = day(1);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    db = seedLaxOrd("no_starlink");
    reader = createReaderFactory(db)("UA");
    app = createApp(db);
  });

  afterAll(() => {
    setAssignmentFetcher(null);
  });

  test("undated, the nonstop still beats the connection, and the baseline names no day", () => {
    const plan = planRoute(reader, "LAX", "ORD");
    expect(plan.itineraries.filter((it) => it.via.length > 0)).toEqual([]);
    expect(plan.empty?.kind).toBe("nonstop_better");
    expect(plan.baseline?.flight_number).toBe("UA600");
    expect(plan.baseline && "on_date" in plan.baseline).toBe(false);
  });

  test("the flight's own dated answer for tomorrow is the plane without Starlink", () => {
    const no = storedNoOn(AIRLINES.UA, reader, "UA600", tomorrow, now);
    expect(no?.kind).toBe("fr24_no");
    expect(no?.segments.some((s) => s.tail_number === "N201UA" && s.hasStarlink === false)).toBe(
      true
    );
  });

  test("tomorrow the nonstop reads only its swap chance, and the confirmed connection stays", () => {
    const usual = routeBaseline(reader, "LAX", "ORD")!;
    const plan = planOn(reader, tomorrow);
    const base = plan.baseline!;
    expect(base.flight_number).toBe("UA600");
    expect(base.on_date).toEqual({ date: tomorrow, basis: "no_starlink", tail: "N201UA" });
    // How often a 757 without Starlink gives way to a plane with it.
    expect(base.probability).toBe(noShare("Boeing 757-224", 24) as number);
    expect(base.probability).toBeLessThan(usual.probability);
    // As for such a leg of a trip.
    expect(base.expected_starlink_hours).toBe(0);
    expect(plan.empty).toBeNull();
    const viaSfo = plan.itineraries.find((it) => it.via.join() === "SFO");
    expect(viaSfo).toBeDefined();
    expect(viaSfo!.legs.every((l) => l.confirmed === true)).toBe(true);
    expect(viaSfo!.coverage_ratio!).toBeGreaterThan(base.probability);
    // The nonstop is never listed as a direct at its usual odds that day.
    expect(plan.itineraries.some((it) => it.via.length === 0)).toBe(false);
  });

  test("/api/plan-route and the itinerary tool say the same for that date", async () => {
    const body = (await jsonOf(
      app,
      `/api/plan-route?origin=LAX&destination=ORD&date=${tomorrow}`,
      UA
    )) as {
      itineraries: Array<{ via: string[] }>;
      baseline: { on_date?: unknown; probability: number };
    };
    expect(body.baseline.on_date).toEqual({
      date: tomorrow,
      basis: "no_starlink",
      tail: "N201UA",
    });
    expect(body.itineraries.some((it) => it.via.join() === "SFO")).toBe(true);
    // The planner page's baseline line names the day's plane.
    const out = { innerHTML: "" };
    renderResults(out, body as never, false);
    expect(out.innerHTML).toContain(
      `Nonstop baseline: ~${Math.round(100 * (noShare("Boeing 757-224", 24) as number))}% Starlink`
    );
    expect(out.innerHTML).toContain(
      ` · ${monthDay(tomorrow)}: on N201UA, no Starlink so far</div>`
    );

    const undated = (await jsonOf(app, "/api/plan-route?origin=LAX&destination=ORD", UA)) as {
      baseline: Record<string, unknown>;
      itineraries: unknown[];
    };
    expect("on_date" in undated.baseline).toBe(false);

    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
      date: tomorrow,
    });
    expect(text).toContain(
      `on ${tomorrow} our latest read has it on N201UA, which has no Starlink`
    );
    expect(text).toContain("SFO");
    expect(text).not.toContain("Book the UA600 nonstop");
  });
});

test("once our checks have stopped, a nonstop's plane without Starlink is dated", async () => {
  const lastAnsweredAt = now - DAY_SEC;
  const dated = `has no Starlink by our last check of united.com, on ${longDate(lastAnsweredAt)}`;
  setAssignmentFetcher(async () => []);
  const db = seedLaxOrd("no_starlink");
  const app = createApp(db);
  const said = async (d: string) => {
    const args = { origin: "LAX", destination: "ORD", date: d };
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", args);
    const board = await jsonOf(app, `/api/route-flights?${new URLSearchParams(args)}`, UA);
    return { text, note: board.note as string };
  };
  try {
    setUnitedChecksStop({ lastAnsweredAt });
    const stopped = await said(day(1));
    expect(stopped.text).toContain(`on N201UA, which ${dated} — planes can be swapped`);
    expect(stopped.note).toEndWith(
      `Planes can be swapped before departure. Our last check of united.com was on ${longDate(lastAnsweredAt)}, so a newer Starlink install may not show.`
    );
    setUnitedChecksStop(null);
    const running = await said(day(1));
    expect(running.text).toContain("on N201UA, which has no Starlink — planes can be swapped");
    expect(running.note).toEndWith("Planes can be swapped before departure.");
  } finally {
    setUnitedChecksStop(null);
    setAssignmentFetcher(null);
    db.close();
  }
});

describe("a nonstop with nothing held for that day keeps its logged odds", () => {
  let reader: Reader;
  let app: ReturnType<typeof createApp>;
  const tomorrow = day(1);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    const db = seedLaxOrd(null);
    reader = createReaderFactory(db)("UA");
    app = createApp(db);
  });

  afterAll(() => {
    setAssignmentFetcher(null);
  });

  test("its day odds are its usual ~100%, which beat the connection confirmed at 95%", async () => {
    const usual = routeBaseline(reader, "LAX", "ORD")!;
    const plan = planOn(reader, tomorrow);
    expect(plan.baseline!.probability).toBe(usual.probability);
    expect(plan.baseline && "on_date" in plan.baseline).toBe(false);
    expect(plan.empty?.kind).toBe("nonstop_better");
    // The dated flight page answers the same figure: nothing names its plane.
    const verdict = await resolveFlightVerdict(AIRLINES.UA, reader, "UA600", tomorrow, {
      lookupTail: null,
      now,
      leg: { origin: "LAX", destination: "ORD" },
    });
    expect(verdict.kind).toBe("prediction");
    if (verdict.kind === "prediction") expect(verdict.pred.probability).toBe(usual.probability);

    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
      date: tomorrow,
    });
    expect(text).toContain("Book the UA600 nonstop");
    expect(text).toContain("Its odds come from the days it has been logged.");
  });
});

/**
 * The plane logged on the nonstop tomorrow has never had its Wi-Fi verified:
 * the flight check answers no no for it, so the plan keeps the nonstop at its
 * usual odds rather than calling the plane one without Starlink.
 */
describe("a nonstop on a plane whose Wi-Fi was never verified that day keeps its usual odds", () => {
  const tomorrow = day(1);
  const cases: { name: string; seed: NonstopTomorrow; tail: string }[] = [
    { name: "on file, Wi-Fi never read", seed: "unread", tail: UNREAD },
    { name: "in none of our tables", seed: "unlisted", tail: UNLISTED },
    {
      name: "on the Starlink list, unverified",
      seed: "listed_unverified",
      tail: LISTED_UNVERIFIED,
    },
  ];
  for (const c of cases) {
    describe(c.name, () => {
      let reader: Reader;
      let app: ReturnType<typeof createApp>;

      beforeAll(() => {
        setAssignmentFetcher(async () => []);
        const db = seedLaxOrd(c.seed);
        reader = createReaderFactory(db)("UA");
        app = createApp(db);
      });
      afterAll(() => setAssignmentFetcher(null));

      test("the plan keeps the nonstop at its usual odds, and the check calls it no no", async () => {
        const usual = routeBaseline(reader, "LAX", "ORD")!;
        const plan = planOn(reader, tomorrow);
        expect(plan.baseline!.flight_number).toBe("UA600");
        expect(plan.baseline!.probability).toBe(usual.probability);
        expect(plan.baseline!.on_date?.basis).not.toBe("no_starlink");
        expect(plan.empty?.kind).toBe("nonstop_better");
        expect(storedNoOn(AIRLINES.UA, reader, "UA600", tomorrow, now)).toBeNull();

        const check = (await jsonOf(
          app,
          `/api/check-any-flight?flight_number=UA600&date=${tomorrow}&origin=LAX&destination=ORD`,
          HUB
        )) as { hasStarlink: boolean | null };
        expect(check.hasStarlink).not.toBe(false);
      });

      test("/api/plan-route and the itinerary tool book the nonstop, naming no plane", async () => {
        const body = (await jsonOf(
          app,
          `/api/plan-route?origin=LAX&destination=ORD&date=${tomorrow}`,
          UA
        )) as { itineraries: Array<{ via: string[] }>; baseline: { on_date?: unknown } };
        expect(body.itineraries.some((it) => it.via.join() === "SFO")).toBe(false);
        expect(JSON.stringify(body.baseline)).not.toContain(c.tail);

        const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
          origin: "LAX",
          destination: "ORD",
          date: tomorrow,
        });
        expect(text).toContain("Book the UA600 nonstop");
        expect(text).not.toContain("which has no Starlink");
        expect(text).not.toContain(c.tail);
      });
    });
  }
});

describe("a nonstop on a verified Starlink plane that day", () => {
  let reader: Reader;
  const tomorrow = day(1);

  beforeAll(() => {
    reader = createReaderFactory(seedLaxOrd("starlink"))("UA");
  });

  test("reads the confirmed tier, and the connection it beats is not offered", () => {
    const plan = planOn(reader, tomorrow);
    const base = plan.baseline!;
    expect(base.on_date).toEqual({ date: tomorrow, basis: "starlink" });
    expect(base.probability).toBeGreaterThanOrEqual(0.95);
    const out = { innerHTML: "" };
    renderResults(out, { itineraries: [], baseline: base } as never, false);
    expect(out.innerHTML).toContain(` · ${monthDay(tomorrow)}: a Starlink plane is assigned</div>`);
    const direct = plan.itineraries.find((it) => it.via.length === 0);
    expect(direct?.legs[0].flight_number).toBe("UA600");
    expect(direct?.legs[0].confirmed).toBe(true);
    expect(plan.itineraries.some((it) => it.via.join() === "SFO")).toBe(false);
  });
});

describe("a nonstop the planner flies, on a plane without Starlink that day", () => {
  let reader: Reader;
  const tomorrow = day(1);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    const db = seedLaxOrd("no_starlink");
    // On the Starlink-plane schedule yesterday, so UA600 is a leg of the graph.
    scheduled(db, "UA600", "N103UA", at(-1, 18), ["LAX", "ORD"], 4.2);
    reader = createReaderFactory(db)("UA");
  });
  afterAll(() => setAssignmentFetcher(null));

  test("undated it is the direct at its usual odds", () => {
    const direct = planRoute(reader, "LAX", "ORD", {}).itineraries.find(
      (it) => it.via.length === 0
    );
    expect(direct?.legs[0].flight_number).toBe("UA600");
    expect(direct!.legs[0].probability).toBeGreaterThan(0.9);
  });

  test("dated its swap chance is under the leg floor: only the baseline names it", () => {
    const plan = planOn(reader, tomorrow);
    const base = plan.baseline!;
    expect(base.on_date).toEqual({ date: tomorrow, basis: "no_starlink", tail: "N201UA" });
    expect(base.probability).toBeLessThan(0.3);
    expect(plan.itineraries.some((it) => it.via.length === 0)).toBe(false);
    const viaSfo = plan.itineraries.find((it) => it.via.join() === "SFO");
    expect(viaSfo?.legs.every((l) => l.confirmed)).toBe(true);
  });
});

/**
 * 24 MAX 9s, 12 with Starlink, six of those listed in the last 30 days: the
 * type is installing, so a flight on it two or more days out counts the
 * installs expected by then. UA210 LAX-SFO, UA220 SFO-ORD and the LAX-ORD
 * nonstop UA230 fly MAX 9s with and without Starlink on alternate days; the
 * Starlink-plane schedule holds the connection's flights, not the nonstop.
 */
function seedInstalling(): Database {
  const db = makeFreshDb();
  const listed = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
  const tails = Array.from({ length: 24 }, (_, i) => `N3${String(i).padStart(2, "0")}UA`);
  tails.forEach((t, i) => {
    const on = i < 12;
    addFleet(db, t, on ? "confirmed" : "unknown", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (!on) return;
    addPlane(db, t, "Starlink", { aircraft: "Boeing 737 MAX 9" });
    listed.run(isoDay(now - (i < 6 ? 2 + i * 4 : 120) * DAY_SEC), t);
  });
  for (let d = -7; d <= -1; d++) {
    const on = d % 2 === 0;
    logged(db, "UA210", on ? tails[0] : tails[12], at(d, 15), ["LAX", "SFO"], 1.2);
    logged(db, "UA220", on ? tails[13] : tails[1], at(d, 17.5), ["SFO", "ORD"], 4);
    logged(db, "UA230", on ? tails[2] : tails[14], at(d, 15), ["LAX", "ORD"], 4.2);
  }
  scheduled(db, "UA210", tails[0], at(1, 15), ["LAX", "SFO"], 1.2);
  scheduled(db, "UA220", tails[1], at(1, 17.5), ["SFO", "ORD"], 4);
  routeHistory(db, "UA230", ["LAX", "ORD"], 4.2);
  return db;
}

describe("a date ahead: planner, itinerary tool and board count the installs by then", () => {
  let reader: Reader;
  let app: ReturnType<typeof createApp>;
  const ahead = day(10);
  const daysOut = () => flightDateWindow(ahead, now)!.daysOut;
  const onDate = (fn: string, o: string, d: string) =>
    legOddsOnDate(reader, predictLegOrFlight(reader, fn, o, d), fn, o, d, daysOut(), now);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    const db = seedInstalling();
    reader = createReaderFactory(db)("UA");
    app = createApp(db);
  });

  afterAll(() => {
    setAssignmentFetcher(null);
  });

  test("the seed installs: the dated figure is above today's", () => {
    const today = predictLegOrFlight(reader, "UA210", "LAX", "SFO").probability;
    expect(onDate("UA210", "LAX", "SFO").probability).toBeGreaterThan(today);
  });

  test("each planned leg on that date reads the dated flight page's figure", async () => {
    const plan = planOn(reader, ahead);
    const viaSfo = plan.itineraries.find((it) => it.via.join() === "SFO");
    expect(viaSfo).toBeDefined();
    for (const leg of viaSfo!.legs) {
      const [o, d] = leg.route.split("-");
      expect(leg.date).toBe(ahead);
      expect(leg.probability).toBe(onDate(leg.flight_number, o, d).probability);
      const verdict = await resolveFlightVerdict(AIRLINES.UA, reader, leg.flight_number, ahead, {
        lookupTail: null,
        now,
        leg: { origin: o, destination: d },
      });
      expect(verdict.kind).toBe("prediction");
      if (verdict.kind === "prediction") expect(verdict.pred.probability).toBe(leg.probability);
    }
    // The nonstop is measured on the same day.
    expect(plan.baseline?.flight_number).toBe("UA230");
    expect(plan.baseline?.probability).toBe(onDate("UA230", "LAX", "ORD").probability);
    expect(plan.baseline?.on_date).toEqual({ date: ahead, basis: "projected" });

    // Undated, the same legs read today's figures.
    const undated = planRoute(reader, "LAX", "ORD").itineraries.find(
      (it) => it.via.join() === "SFO"
    );
    for (const leg of undated!.legs) {
      const [o, d] = leg.route.split("-");
      expect(leg.probability).toBe(predictLegOrFlight(reader, leg.flight_number, o, d).probability);
    }
  });

  test("the itinerary tool prints the dated figures", async () => {
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "LAX",
      destination: "ORD",
      date: ahead,
    });
    const pct = (p: number) => `${(p * 100).toFixed(0)}%`;
    expect(text).toContain("UA210 [Mainline] (LAX-SFO");
    expect(text).toContain(pct(onDate("UA210", "LAX", "SFO").probability));
    expect(text).toContain(`odds for ${ahead}, with the Starlink installs expected by then`);
  });

  test("the dated board's rows read the same figure; today's board reads today's", () => {
    const dated = buildRouteFlightBoard(AIRLINES.UA, reader, "LAX", "SFO", {
      date: ahead,
      nowSec: now,
    });
    const row = dated.flights.find((f) => f.flight_number === "UA210");
    expect(row?.probability).toBe(onDate("UA210", "LAX", "SFO").probability);
    const today = buildRouteFlightBoard(AIRLINES.UA, reader, "LAX", "SFO", { nowSec: now });
    const todayRow = today.flights.find((f) => f.flight_number === "UA210");
    expect(todayRow?.probability).toBe(predictLeg(reader, "UA210", "LAX", "SFO", now)!.probability);
    expect(todayRow!.probability!).toBeLessThan(row!.probability!);
  });
});
