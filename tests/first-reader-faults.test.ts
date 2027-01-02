/**
 * Places where a first-time reader found one page saying less than it knew, or
 * something another of our pages denied (four readers, 2 January 2027): a
 * nonstop with no time to choose it by, the plane of every recent flight left
 * out of "Aircraft seen", months that two pages counted apart without a word.
 *
 * Seeded on fresh databases: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { statedLead } from "../src/airlines/published-count";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import type { LatestFlight } from "../src/api/latest-flights";
import { type RouteFlightBoard, buildRouteFlightBoard } from "../src/api/route-flights";
import { withTypesFlown } from "../src/api/types-seen";
import { renderRouteFlights } from "../src/client/route-flights";
import { type PlanBody, renderResults } from "../src/client/route-planner";
import { AirlineFactsPage } from "../src/components/airlines-page";
import { FlightFactBlocks } from "../src/components/check-flight/fact-blocks";
import type { FlightFacts } from "../src/components/check-flight/types";
import { RouteFlightsSection } from "../src/components/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { buildYearAccount } from "../src/utils/year-account";
import { START, YEAR, isRegional, seedYear, yearRows } from "./fixtures/year";
import { addFleet, bodyOf, makeFreshDb, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const now = Math.floor(Date.now() / 1000);

const words = (html: string) =>
  readableText(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, "")).replace(
    /\s+/g,
    " "
  );
const get = async (db: Database, path: string, host = UA) => {
  const { status, text } = await bodyOf(createApp(db), path, host, {
    headers: { Accept: "text/html" },
  });
  expect(status, path).toBe(200);
  return text;
};

describe("a nonstop on the route's list", () => {
  let db: Database;
  /** Each number of SFO-EWR: the days ago it left, and where that is kept. */
  const held = { UA11: 10, UA12: 2, UA13: 40 };
  const left = (fn: keyof typeof held) =>
    (Math.floor(now / DAY) - held[fn]) * DAY + 19 * HOUR + 5 * 60;

  beforeAll(() => {
    db = makeFreshDb();
    addFleet(db, "N501UA", null, { aircraftType: "Boeing 757-224", verifiedWifi: "Panasonic" });
    for (const fn of Object.keys(held) as Array<keyof typeof held>) {
      const dep = left(fn);
      db.query(
        `INSERT INTO ${held[fn] > 7 ? "flown_assignments" : "flight_assignment_log"}
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, 'SFO', 'EWR', 'N501UA', 0, ?, ?, ?, ?)`
      ).run(fn, departureLocalDate("SFO", dep), dep, dep + 5 * HOUR, dep - DAY, dep);
      db.query(
        `INSERT INTO flight_routes
           (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, 'SFO', 'EWR', 18000, ?, ?, 20)`
      ).run(fn, now - 60 * DAY, now - HOUR);
    }
  });

  const label = (fn: string) =>
    buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "SFO", "EWR", {
      nowSec: now,
    }).flights.find((f) => f.flight_number === fn);

  test("shows its last time on record, with the day, where the week holds none", () => {
    const day = new Date(left("UA11") * 1000).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "America/Los_Angeles",
    });
    expect(label("UA11")?.departure_label).toMatch(new RegExp(`^was \\d{1,2}:05 [AP]M on ${day}$`));
    // The field other programs read stays what it was: the week's own time.
    expect(label("UA11")?.typical_departure).toBeNull();
  });

  test("keeps the week's own time where there is one, and no time over a month old", () => {
    expect(label("UA12")?.departure_label).toMatch(/^last seen \d{1,2}:05 [AP]M$/);
    expect(label("UA13")?.departure_label).toBeNull();
  });
});

describe("the pill of the plane on a flight", () => {
  const board = {
    origin: "ORD",
    destination: "DEN",
    airline: "United",
    date: "2027-01-02",
    weekday: "Saturday",
    nonstop: true,
    min_observations: 3,
    note: "Odds come from recent flights.",
    flights: [
      {
        flight_number: "UA2769",
        departure_label: "usually 1:00 PM",
        established: true,
        not_seen_since: null,
        operates_on_date: true,
        probability: 0.79,
        n_observations: 60,
        trend: null,
        history: null,
        basis: "flight_history",
        fleet_share: null,
        flown_share: null,
        enough_history: true,
        odds_label: "79%",
        aircraft_types: ["A321neo"],
        assignment: {
          date: "2027-01-02",
          departure_time: 1_798_916_400,
          tail_number: "N14524",
          aircraft_type: "A21N",
          aircraft_name: "A321neo",
          starlink: "verified",
          past: true,
          label: "Sat Jan 2 · flew on N14524",
        },
        page: "/check-flight/UA2769",
      },
    ],
  } as unknown as RouteFlightBoard;

  // On one line it is wider than half a phone, and pushed the odds past the
  // edge of their box.
  test("can wrap, on the planner and on the route's own page", () => {
    const own = renderToStaticMarkup(
      createElement(RouteFlightsSection, { board, path: "/x", plannerHref: null })
    );
    for (const html of [renderRouteFlights(board), own]) {
      const pill = html.match(/class="([^"]*)"[^>]*>Sat Jan 2 · flew on N14524 ✓/)?.[1];
      expect(pill).toContain("max-w-full");
      expect(pill).not.toContain("whitespace-nowrap");
    }
  });
});

describe("the planner's connections", () => {
  const leg = (route: string, over: object) => ({
    route,
    flight_number: "UA1406",
    probability: 0.66,
    confidence: "high",
    n_observations: 88,
    duration_hours: 2,
    ...over,
  });
  const plan = {
    page: null,
    itineraries: [
      {
        via: ["IAD"],
        legs: [leg("SFO-IAD", {}), leg("IAD-RSW", { n_observations: 16, n_planned: 2 })],
        coverage: "full",
        joint_probability: 0.4,
        at_least_one_probability: 0.9,
        total_flight_hours: 4,
        expected_starlink_hours: 2.6,
      },
    ],
  } as unknown as PlanBody;

  test("count the flights behind the odds in the words of the flight's own page", () => {
    const out = { innerHTML: "" };
    renderResults(out as unknown as HTMLElement, plan);
    const said = words(out.innerHTML);
    expect(said).toContain("Based on 88 recent flights");
    expect(said).toContain("Based on 14 recent flights and 2 assigned");
    expect(said).not.toMatch(/\d checks?\b/);
  });
});

// "Starlink found in 11 of 30 Wi-Fi checks" stood above a list of eight recent
// flights that all had it, and nothing said that the two are separate counts.
test("the flight page says why its checks and its recent flights count apart", () => {
  const said = (n_observations: number) =>
    words(
      renderToStaticMarkup(
        createElement(FlightFactBlocks, {
          site: SITES.united,
          flight: {
            flightNumber: "UA1790",
            airlineName: "United Airlines",
            observedTotal: 30,
            observedStarlink: 11,
            aircraftTypes: [],
            lastStarlink: null,
            routes: [],
            upcoming: [],
            siblings: [],
            prediction: { probability: 0.8, n_observations, confidence: "high" },
          } as unknown as FlightFacts,
        })
      )
    );
  const why = "A check reads the plane as it was that day, and we don't check every flight.";
  expect(said(14)).toContain(`11 of 30 Wi-Fi checks. ${why}`);
  // With no recent flights beside them, the checks have nothing to differ from.
  expect(said(0)).not.toContain(why);
});

describe("the aircraft seen on a flight number", () => {
  const flew = (type: string | null, over: Partial<LatestFlight> = {}): LatestFlight => ({
    date: "2027-01-01",
    origin: "SFO",
    destination: "EWR",
    tail: "N41135",
    type,
    starlink: false,
    ...over,
  });

  test("takes in a type its latest flights flew and no check caught, first", () => {
    const seen = ["Boeing 737 MAX 8", "Boeing 787-9"];
    expect(withTypesFlown(seen, [flew("757"), flew("757"), flew("787-9"), flew("A319")])).toEqual([
      "Boeing 757",
      "A319",
      ...seen,
    ]);
  });

  test("is as it was where the checks caught every type, or none flew yet", () => {
    const seen = ["Boeing 737-900ER", "Boeing 757-224"];
    expect(withTypesFlown(seen, [flew("757"), flew(null)])).toEqual(seen);
    expect(withTypesFlown(seen, [flew("777", { assigned: true })])).toEqual(seen);
  });
});

describe("the year page beside the pages that count by listing date", () => {
  afterEach(() => setSystemTime());

  test("its months and theirs differ by the planes it says were relisted", () => {
    const account = buildYearAccount({
      year: YEAR,
      start: START,
      planes: yearRows().map(([tail, aircraft, day]) => ({
        tail,
        aircraft,
        regional: isRegional(aircraft),
        day,
      })),
      families: [],
      fleet: 900,
      close: null,
      dayCounts: [],
      nowMs: Date.parse("2026-12-26T04:00:00Z"),
    });
    expect(account.relisted).toEqual([{ month: "2026-04", planes: 1 }]);
    const listed = new Map<string, number>();
    for (const [, , day] of yearRows()) {
      if (day) listed.set(day.slice(0, 7), (listed.get(day.slice(0, 7)) ?? 0) + 1);
    }
    for (const { month, added } of account.months) {
      const relisted = account.relisted.find((r) => r.month === month)?.planes ?? 0;
      expect(added.regional + added.mainline + relisted, month).toBe(listed.get(month) ?? 0);
    }
  });

  test("says so, and names a partner's brand where a regional jet's operator isn't known", async () => {
    setSystemTime(new Date("2027-02-10T09:00:00Z"));
    const db = makeFreshDb();
    seedYear(db);
    const year = words(await get(db, `/timeline/${YEAR}`));
    expect(year).toContain(
      "1 plane on the list on Jan 1 has a listing date from that day or later, and is drawn from the start here."
    );
    expect(year).toContain("count it in April (1).");
    db.query(
      "UPDATE starlink_planes SET aircraft = 'Bombardier CRJ-550' WHERE DateFound = '2026-12-20'"
    ).run();
    const month = await get(db, "/timeline/2026-12");
    expect(month).toContain("United Express</td>");
    expect(month).not.toContain("United Airlines</td>");
  });
});

describe("the all-airlines site", () => {
  test("its ranking answer names the untracked airlines that count more than the last it ranks", async () => {
    const db = makeFreshDb();
    addFleet(db, "N1HA", "confirmed", { airline: "HA", verifiedWifi: "Starlink" });
    const page = await get(db, "/", HUB);
    const answer =
      page.match(
        /"name":"Which airline has the most Starlink planes\?","acceptedAnswer":\{"@type":"Answer","text":"([^"]*)"/
      )?.[1] ?? "";
    const own = AIRLINE_FACTS.flatMap((e) => {
      const lead = e.trackedCode || e.brandCodes ? null : statedLead(e);
      return lead && !lead.reportedBy && lead.count > 50 ? [{ name: e.shortName, lead }] : [];
    });
    expect(own.length).toBeGreaterThan(0);
    for (const { name, lead } of own) expect(answer).toContain(`${name} has ${lead.count} (as of `);
    expect(answer).toContain("among the airlines we track");
  });

  // Headed "No", Delta's page read as "no Wi-Fi" to a parent booking for three.
  test("Delta's page says at once that Delta has Wi-Fi, from a fact it still holds", () => {
    const delta = AIRLINE_FACTS.find((e) => e.slug === "delta");
    if (!delta?.wifiNow) throw new Error("Delta's line is gone");
    const page = words(
      renderToStaticMarkup(
        createElement(AirlineFactsPage, { site: SITES.airline, entry: delta, trackedLinks: [] })
      )
    );
    expect(page.indexOf(delta.wifiNow)).toBeGreaterThan(page.indexOf("It Chose Amazon Leo"));
    expect(page.indexOf(delta.wifiNow)).toBeLessThan(page.indexOf(delta.summary));
    const fact = delta.facts.find((f) => f.asOf === "2026-10-21" && !f.superseded);
    expect(fact?.fact).toContain("over 95% of the fleet, already have free Wi-Fi");
    // Search results show the summary, which stays as it is.
    expect(delta.summary).not.toContain(delta.wifiNow);
  });
});

test("date boxes tell the browser the page is dark, for the icon it draws", () => {
  const css = readFileSync("static/tailwind.css", "utf8");
  expect(css).toMatch(/input\[type=["']?date["']?\]\s*\{[^}]*color-scheme:\s*dark/);
});
