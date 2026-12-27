/**
 * An odds answer for a number that flies more than one leg gives each leg's own
 * figure: the card opens on them where they are far apart (leg-odds.test.ts),
 * and lists them under the number's one figure where they are not
 * (client/flight-answer.ts legOddsHtml, server/app.ts pageLegOdds).
 *
 * Pinned: each leg reads the figure its own page prints and links that page;
 * the two are never both drawn; a one-leg answer and a firm answer list
 * nothing; the route line compares the route's flights with the asked leg's
 * own figure, not the number's.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  type AnswerContext,
  type CheckFlightBody,
  type RouteNext,
  renderFlightAnswer,
  routeNextLine,
} from "../src/client/flight-answer";
import type { LegOdds } from "../src/client/leg-odds";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../src/database/sql/windows";
import { predictLeg } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonIsland, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const FAR = isoDateDaysAgo(-20);

const leg = (origin: string, destination: string, probability: number | null): LegOdds => ({
  origin,
  destination,
  probability,
  n_observations: probability === null ? 0 : 40,
});

/** The number's routes on record, without which a page gives no odds by leg. */
function addRoutes(db: Database, fn: string, pairs: Array<[string, string]>) {
  const add = db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 10800, ?, ?, 20)`
  );
  const now = unixNow();
  for (const [from, to] of pairs) add.run(fn, from, to, now - 30 * DAY_SEC, now - 3600);
}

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
  prediction: { probability: 0.62, n_observations: 226 },
};

const CITIES = { SFO: "San Francisco", LAX: "Los Angeles", DEN: "Denver" };
const NEAR = [leg("SFO", "LAX", 0.55), leg("LAX", "DEN", 0.68)];
const APART = [leg("SFO", "LAX", 0.45), leg("LAX", "DEN", 0.94)];
const LIST = "data-leg-odds";
const ROWS = "data-legs";

describe("legOddsHtml", () => {
  const html = (body: CheckFlightBody, legOdds?: LegOdds[]) =>
    renderFlightAnswer(body, ctxWith({ cities: CITIES, ...(legOdds ? { legOdds } : {}) })).html;

  test("each leg's figure, linked to its own page", () => {
    const card = html(odds, NEAR);
    expect(card).toContain("Each leg can fly a different plane");
    expect(card).toContain(`href="/check-flight/UA2610/${FAR}?origin=SFO&amp;destination=LAX"`);
    expect(card).toContain("SFO → LAX</a>: about 55%");
    expect(card).toContain("LAX → DEN</a>: about 68%");
    expect(card).not.toContain(ROWS);
  });

  test("legs far apart open the card, and aren't listed again below", () => {
    const card = html(odds, APART);
    expect(card).toContain(ROWS);
    expect(card).not.toContain(LIST);
    expect(card.split("SFO → LAX").length).toBe(2);
  });

  test("legs that all print the headline's figure aren't listed under it", () => {
    const alike = [leg("SFO", "LAX", 0.62), leg("LAX", "DEN", 0.621)];
    expect(html(odds, alike)).not.toContain(LIST);
    expect(html(odds, [alike[0], leg("LAX", "DEN", 0.63)])).toContain("about 63%");
  });

  test("nothing for one leg, legs without a figure, a cancelled one, or a firm answer", () => {
    expect(html(odds)).not.toContain(LIST);
    expect(html(odds, [NEAR[0], leg("LAX", "DEN", null)])).not.toContain(LIST);
    const off = { ...odds, cancelled_legs: [{ origin: "SFO", destination: "LAX" }] };
    expect(html(off as CheckFlightBody, NEAR)).not.toContain(LIST);
    const yes: CheckFlightBody = {
      hasStarlink: true,
      flights: [{ tail_number: "N111UA", departure_airport: "SFO", arrival_airport: "LAX" }],
    };
    expect(html(yes, NEAR)).not.toContain(LIST);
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
    const ctx = ctxWith({ legOdds: APART, routeNext: [route] });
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
    // UA501 flies both legs on the same type: near odds.
    for (let d = -14; d <= -1; d++) {
      log("UA501", d % 2 ? "N222UA" : "N111UA", at(d, 14), ["SFO", "ORD"]);
      log("UA501", d % 3 ? "N222UA" : "N111UA", at(d, 19), ["ORD", "IAD"]);
    }
    addRoutes(db, "UA501", [
      ["SFO", "ORD"],
      ["ORD", "IAD"],
    ]);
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

  const legsOn = (page: string) =>
    jsonIsland<{ legOdds?: LegOdds[] }>(page, "check-flight-config").legOdds ?? [];

  test("both legs, in the order they fly, each with its own page's figure", async () => {
    for (const [fn, drawn, other] of [
      ["UA500", ROWS, LIST],
      ["UA501", LIST, ROWS],
    ]) {
      const page = await html(`/check-flight/${fn}/${FAR}`);
      const card = page.slice(page.indexOf('id="flight-answer"')).split("</section>")[0];
      expect(card, fn).toContain(drawn);
      expect(card, fn).not.toContain(other);
      expect(card.indexOf("SFO → ORD"), fn).toBeGreaterThan(0);
      expect(card.indexOf("SFO → ORD"), fn).toBeLessThan(card.indexOf("ORD → IAD"));
      const legs = legsOn(page);
      expect(legs, fn).toHaveLength(2);
      for (const l of legs) {
        const own = await html(
          `/check-flight/${fn}/${FAR}?origin=${l.origin}&destination=${l.destination}`
        );
        expect(own).toContain(`${Math.round((l.probability ?? 0) * 100)}% chance ${fn}`);
      }
    }
  });

  test("a leg's own page lists no legs", async () => {
    const page = await html(`/check-flight/UA501/${FAR}?origin=ORD&destination=IAD`);
    expect(page).not.toContain(LIST);
    expect(page).not.toContain(ROWS);
  });
});

// ── synthetic: a type still getting installs, so a date ahead adds to the odds ──

describe("the page, weeks ahead on a type still getting installs (synthetic)", () => {
  const TAILS = 120;
  const EQUIPPED = 60;
  const MAX_9 = "Boeing 737 MAX 9";
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    db = makeFreshDb();
    const listed = db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?");
    for (let i = 0; i < TAILS; i++) {
      const tail = `N${2000 + i}`;
      const on = i % 2 === 0;
      addFleet(db, tail, on ? "confirmed" : "unknown", {
        aircraftType: MAX_9,
        verifiedWifi: on ? "Starlink" : null,
      });
      if (!on) continue;
      addPlane(db, tail, "Starlink", { aircraft: MAX_9 });
      // Half of the installs in the last 30 days: the pace the page projects on.
      listed.run(isoDateDaysAgo(i < EQUIPPED ? 5 + (i % 20) : 90), tail);
    }
    addRoutes(db, "UA600", [
      ["SFO", "ORD"],
      ["ORD", "IAD"],
    ]);
    const row = db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', 'UA600', ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    );
    for (let d = 14; d >= 1; d--) {
      for (const [k, [from, to]] of [
        ["SFO", "ORD"],
        ["ORD", "IAD"],
      ].entries()) {
        const dep = dayStart - d * DAY_SEC + (14 + k * 5) * 3600;
        const tail = `N${2000 + ((d * 7 + k) % TAILS)}`;
        row.run(departureLocalDate(from, dep), from, to, tail, dep, dep + 3 * 3600, now, now);
      }
    }
    app = createApp(db);
  });

  const html = async (path: string) =>
    (
      await app.dispatch(
        req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text();

  test("each leg reads its own page's figure for that date, installs by then included", async () => {
    const page = await html(`/check-flight/UA600/${FAR}`);
    const legs = jsonIsland<{ legOdds?: LegOdds[] }>(page, "check-flight-config").legOdds ?? [];
    expect(page).toContain(LIST);
    expect(legs.map((l) => `${l.origin}-${l.destination}`)).toEqual(["SFO-ORD", "ORD-IAD"]);
    const reader = createReaderFactory(db)("UA");
    for (const l of legs) {
      const p = l.probability ?? 0;
      const today = predictLeg(reader, "UA600", l.origin, l.destination)?.probability ?? 1;
      expect(p).toBeGreaterThan(today + 0.02);
      const own = await html(
        `/check-flight/UA600/${FAR}?origin=${l.origin}&destination=${l.destination}`
      );
      expect(own).toContain(`${Math.round(p * 100)}% chance UA600`);
    }
  });
});
