/**
 * An odds answer for a number that flies more than one leg lists each leg's
 * own figure (client/flight-answer.ts legOddsHtml, server/app.ts withLegOdds).
 *
 * Pinned: each leg reads the figure its own page prints and links that page;
 * a one-leg answer and a firm answer list nothing; the route line compares
 * the route's flights with the asked leg's own figure, not the number's.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  type AnswerContext,
  type CheckFlightBody,
  type DayLeg,
  type RouteNext,
  renderFlightAnswer,
  routeNextLine,
} from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonIsland, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const FAR = isoDateDaysAgo(-20);

const leg = (origin: string, destination: string, odds?: DayLeg["odds"]): DayLeg => ({
  origin,
  destination,
  departure_time: null,
  tail: null,
  starlink: null,
  dated: false,
  ...(odds ? { odds } : {}),
});

const ctxWith = (over: Partial<AnswerContext> = {}): AnswerContext => ({
  flightNumber: "UA2610",
  date: FAR,
  daysOut: 20,
  origin: "SFO",
  originZone: "America/Los_Angeles",
  nowSec: unixNow(),
  airlineName: "United",
  zoneFor: () => "America/Los_Angeles",
  liveTv: null,
  watchEnabled: false,
  routePlannerEnabled: true,
  tailPages: true,
  host: UA,
  ...over,
});

const odds: CheckFlightBody = {
  hasStarlink: null,
  confidence: "predicted",
  prediction: { probability: 0.45, n_observations: 226 },
};

const TWO_LEGS = [leg("SFO", "LAX", { p: 0.72, n: 13 }), leg("LAX", "DEN", { p: 0.94, n: 67 })];

describe("legOddsHtml", () => {
  test("each leg's figure, linked to its own page", () => {
    const html = renderFlightAnswer(odds, ctxWith({ dayLegs: TWO_LEGS })).html;
    expect(html).toContain("Each leg can fly a different plane");
    expect(html).toContain(`href="/check-flight/UA2610/${FAR}?origin=SFO&amp;destination=LAX"`);
    expect(html).toContain("SFO → LAX</a>: about 72%");
    expect(html).toContain("LAX → DEN</a>: about 94%");
  });

  test("nothing for one leg, legs without a figure, or a firm answer", () => {
    expect(renderFlightAnswer(odds, ctxWith()).html).not.toContain("data-leg-odds");
    const one = [TWO_LEGS[0], leg("LAX", "DEN")];
    expect(renderFlightAnswer(odds, ctxWith({ dayLegs: one })).html).not.toContain("data-leg-odds");
    const yes: CheckFlightBody = {
      hasStarlink: true,
      flights: [{ tail_number: "N111UA", departure_airport: "SFO", arrival_airport: "LAX" }],
    };
    expect(renderFlightAnswer(yes, ctxWith({ dayLegs: TWO_LEGS })).html).not.toContain(
      "data-leg-odds"
    );
  });

  test("the route line compares with the leg's own figure", () => {
    const route: RouteNext = {
      origin: "LAX",
      destination: "DEN",
      lead: true,
      flights: [
        { fn: "UA1339", p: 0.95 },
        { fn: "UA1912", p: 0.63 },
      ],
    };
    const ctx = ctxWith({ dayLegs: TWO_LEGS, routeNext: [route] });
    expect(routeNextLine(ctx, { odds: 0.45 })).toContain(
      "See the LAX → DEN flight with better Starlink odds"
    );
    expect(routeNextLine(ctxWith({ routeNext: [route] }), { odds: 0.45 })).toContain(
      "See 2 LAX → DEN flights"
    );
  });
});

// ── synthetic: a number on a 757 for one leg and an A321neo for the next ────

describe("the page (synthetic)", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ: number) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(fn: string, tail: string, dep: number, pair: [string, string]) {
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      fn,
      departureLocalDate(pair[0], dep),
      pair[0],
      pair[1],
      tail,
      dep,
      dep + 3 * 3600,
      now,
      now
    );
  }

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
    addFleet(db, "N222UA", "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY_SEC,
    });
    for (let d = -14; d <= -1; d++) {
      log("UA500", "N222UA", at(d, 14), ["SFO", "ORD"]);
      log("UA500", "N111UA", at(d, 19), ["ORD", "IAD"]);
    }
    addFlight(db, "N222UA", "UA500", "SFO", at(1, 14), { arrivalAirport: "ORD", lastUpdated: now });
    addFlight(db, "N111UA", "UA500", "ORD", at(1, 19), { arrivalAirport: "IAD", lastUpdated: now });
    app = createApp(db);
  });

  const html = async (path: string) =>
    (
      await app.dispatch(
        req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text();

  test("a dated odds page lists both legs, each with its own page's figure", async () => {
    const page = await html(`/check-flight/UA500/${FAR}`);
    const card = page.slice(page.indexOf('id="flight-answer"'));
    expect(card).toContain("data-leg-odds");
    const legs = jsonIsland<{ dayLegs?: DayLeg[] }>(page, "check-flight-config").dayLegs ?? [];
    const by = new Map(legs.map((l) => [`${l.origin}-${l.destination}`, l.odds?.p]));
    expect(by.get("SFO-ORD")).toBeLessThan(0.5);
    expect(by.get("ORD-IAD")).toBeGreaterThan(0.5);
    for (const l of legs) {
      const own = await html(
        `/check-flight/UA500/${FAR}?origin=${l.origin}&destination=${l.destination}`
      );
      const label = Math.round((l.odds?.p ?? 0) * 100);
      expect(own).toContain(`${label}% chance UA500`);
    }
  });

  test("a leg's own page lists no legs", async () => {
    const page = await html(`/check-flight/UA500/${FAR}?origin=ORD&destination=IAD`);
    expect(page).not.toContain("data-leg-odds");
  });
});
