/**
 * The line under a no or odds flight answer that links its route's likely
 * Starlink flights (client/flight-answer.ts routeNextLine, api/route-next.ts).
 *
 * Pinned: a no counts every likely flight on its route, odds count those that
 * beat its figure, and where none does there is no line, so it never links a
 * page with nothing better on it; a yes gets none; the flight asked is never
 * counted as its own alternative; the line rides the page's config so the
 * browser re-check draws it too; and the public API body gains nothing.
 * Where a no or odds card draws no line, it says which rule left it out
 * (routeMiss), for its view count alone: the card's HTML is the same.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { routeNextFor } from "../src/api/route-next";
import {
  type AnswerContext,
  type CheckFlightBody,
  type RouteDropped,
  type RouteNext,
  renderFlightAnswer,
  routeLine,
  routeNextLine,
} from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, jsonIsland, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;

const ctxWith = (routeNext?: RouteNext[], over: Partial<AnswerContext> = {}): AnswerContext => ({
  flightNumber: "UA100",
  date: isoDateDaysAgo(-20),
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
  ...(routeNext ? { routeNext } : {}),
  ...over,
});

const SFO_ORD: RouteNext = {
  origin: "SFO",
  destination: "ORD",
  date: "2026-12-26",
  lead: true,
  flights: [
    { fn: "UA200", p: 0.95 },
    { fn: "UA300", p: 0.75 },
  ],
};

describe("routeNextLine", () => {
  test("a no counts every likely flight on its own route, linked at the date", () => {
    const line = routeNextLine(ctxWith([SFO_ORD]), {
      no: true,
      origin: "SFO",
      destination: "ORD",
    });
    expect(line).toContain('data-route-next="no"');
    expect(line).toContain('href="/route-planner/SFO/ORD?date=2026-12-26"');
    expect(line).toContain("See 2 SFO → ORD flights likely to have Starlink");
  });

  test("odds count only the flights that beat them, and none beat means no line", () => {
    const ctx = ctxWith([SFO_ORD]);
    expect(routeNextLine(ctx, { odds: 0.2 })).toContain(
      "See 2 SFO → ORD flights with better Starlink odds"
    );
    const one = routeNextLine(ctx, { odds: 0.8 });
    expect(one).toContain('data-route-next="odds"');
    expect(one).toContain("See the SFO → ORD flight with better Starlink odds");
    expect(routeNextLine(ctx, { odds: 0.95 })).toBe("");
  });

  test('nothing is offered as better than "over 99%"', () => {
    const sure: RouteNext = { ...SFO_ORD, flights: [{ fn: "UA200", p: 1 }] };
    const leg = { origin: "SFO", destination: "ORD", n_observations: 9 };
    const ctx = (probability: number) => ctxWith([sure], { legOdds: [{ ...leg, probability }] });
    expect(routeLine(ctx(0.996), { odds: 0.5 })).toEqual({ html: "", miss: "not_better" });
    expect(routeLine(ctxWith([sure]), { odds: 0.996 })).toEqual({ html: "", miss: "not_better" });
    expect(routeNextLine(ctx(0.98), { odds: 0.5 })).toContain("better Starlink odds");
  });

  test("no line without a likely flight, a route of its own, or the planner", () => {
    expect(routeNextLine(ctxWith(), { odds: 0 })).toBe("");
    expect(routeNextLine(ctxWith([]), { no: true })).toBe("");
    // A no that names another route doesn't borrow the page's.
    expect(routeNextLine(ctxWith([SFO_ORD]), { no: true, origin: "ORD", destination: "IAD" })).toBe(
      ""
    );
    expect(routeNextLine(ctxWith([SFO_ORD], { routePlannerEnabled: false }), { odds: 0 })).toBe("");
    // A no that names no route goes by the page's.
    expect(routeNextLine(ctxWith([SFO_ORD]), { no: true })).toContain("SFO → ORD");
  });

  test("no line under a day already over, nor under a no we haven't checked", () => {
    const yesterday = ctxWith([SFO_ORD], {
      date: isoDateDaysAgo(2),
      daysOut: -2,
      nowSec: unixNow(),
    });
    expect(routeNextLine(yesterday, { no: true, origin: "SFO", destination: "ORD" })).toBe("");
    const unchecked: CheckFlightBody = {
      hasStarlink: false,
      fallback: {
        segments: [{ tail_number: "N333UA", hasStarlink: null, origin: "SFO", destination: "ORD" }],
      },
    } as CheckFlightBody;
    const card = renderFlightAnswer(unchecked, ctxWith([SFO_ORD]));
    expect(card.tone).toBe("unknown");
    expect(card.html).not.toContain("data-route-next");
  });

  test("the card puts it under a no and under odds, never under a yes", () => {
    const ctx = ctxWith([SFO_ORD]);
    const odds: CheckFlightBody = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.1, n_observations: 12 },
    };
    const yes: CheckFlightBody = {
      hasStarlink: true,
      flights: [{ tail_number: "N111UA", departure_airport: "SFO", arrival_airport: "ORD" }],
    };
    const no: CheckFlightBody = {
      hasStarlink: false,
      fallback: {
        segments: [
          {
            tail_number: "N222UA",
            hasStarlink: false,
            origin: "SFO",
            destination: "ORD",
            verified_wifi: "Viasat",
          },
        ],
      },
    } as CheckFlightBody;
    expect(renderFlightAnswer(odds, ctx).html).toContain("data-route-next");
    expect(renderFlightAnswer(no, ctx).html).toContain("data-route-next");
    expect(renderFlightAnswer(yes, ctx).html).not.toContain("data-route-next");
    // One link to the route, under the rows and ahead of the swap caveat.
    const html = renderFlightAnswer(no, ctx).html;
    expect(html.match(/\/route-planner\//g)).toHaveLength(1);
    expect(html.indexOf("data-route-next")).toBeLessThan(html.indexOf("Aircraft can be swapped"));
  });
});

describe("why a no or odds card has no line", () => {
  const missFor = (
    over: Partial<AnswerContext>,
    answer: Parameters<typeof routeLine>[1] = { odds: 0.1 }
  ) => {
    const line = routeLine(ctxWith(undefined, over), answer);
    expect(line.html).toBe("");
    return line.miss;
  };
  const SFO_DEN_GONE: RouteDropped = {
    origin: "SFO",
    destination: "DEN",
    lead: true,
    why: "none_likely",
  };

  test("a line drawn carries no reason", () => {
    const line = routeLine(ctxWith([SFO_ORD]), { odds: 0.1 });
    expect(line.html).toContain("data-route-next");
    expect(line.miss).toBeUndefined();
  });

  test("the site's planner, the date, and the server's read come first", () => {
    expect(missFor({ routeNext: [SFO_ORD], routePlannerEnabled: false })).toBe("off");
    expect(missFor({ routeNext: [SFO_ORD], date: isoDateDaysAgo(2), daysOut: -2 })).toBe("passed");
    expect(missFor({ routeUnread: "far" })).toBe("far");
    expect(missFor({ routeUnread: "failed" })).toBe("failed");
  });

  test("odds go by the page's route: none, dropped, or nothing better on it", () => {
    expect(missFor({})).toBe("no_route");
    expect(missFor({ routeDropped: [SFO_DEN_GONE] })).toBe("none_likely");
    expect(missFor({ routeDropped: [{ ...SFO_DEN_GONE, why: "unlisted" }] })).toBe("unlisted");
    // A route dropped that isn't the page's own says nothing of the page's.
    expect(missFor({ routeDropped: [{ ...SFO_DEN_GONE, lead: undefined }] })).toBe("no_route");
    expect(missFor({ routeNext: [SFO_ORD] }, { odds: 0.95 })).toBe("not_better");
  });

  test("a no goes by its own route: dropped, never read, or none named", () => {
    const sfoDen = { no: true as const, origin: "SFO", destination: "DEN" };
    expect(missFor({ routeDropped: [{ ...SFO_DEN_GONE, lead: undefined }] }, sfoDen)).toBe(
      "none_likely"
    );
    expect(
      missFor({ routeDropped: [{ ...SFO_DEN_GONE, lead: undefined, why: "unlisted" }] }, sfoDen)
    ).toBe("unlisted");
    // The server read SFO-ORD; a re-check's plane flies SFO-DEN.
    expect(missFor({ routeNext: [SFO_ORD] }, sfoDen)).toBe("other_route");
    expect(missFor({}, sfoDen)).toBe("other_route");
    // A no with an origin and no destination names no route to read.
    expect(missFor({ routeNext: [SFO_ORD] }, { no: true, origin: "SFO" })).toBe("no_route");
    // A no naming no route goes by the page's, as odds do.
    expect(missFor({ routeDropped: [SFO_DEN_GONE] }, { no: true })).toBe("none_likely");
  });

  test("the card keeps the reason beside the same HTML, on a no and on odds alone", () => {
    const ctx = ctxWith(undefined, { routeDropped: [SFO_DEN_GONE] });
    const odds: CheckFlightBody = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.1, n_observations: 12 },
    };
    const card = renderFlightAnswer(odds, ctx);
    expect(card.routeMiss).toBe("none_likely");
    expect(card.html).toBe(renderFlightAnswer(odds, ctxWith()).html);
    expect(card.html).not.toContain("none_likely");
    const no: CheckFlightBody = {
      hasStarlink: false,
      message: "UA100 is assigned to tail N222UA, verified as Viasat WiFi.",
    } as CheckFlightBody;
    expect(renderFlightAnswer(no, ctx).routeMiss).toBe("none_likely");
    const yes: CheckFlightBody = {
      hasStarlink: true,
      flights: [{ tail_number: "N111UA", departure_airport: "SFO", arrival_airport: "ORD" }],
    };
    expect(renderFlightAnswer(yes, ctx).routeMiss).toBeUndefined();
    const typeRule: CheckFlightBody = {
      hasStarlink: null,
      confidence: "type",
      prediction: { probability: 1, n_observations: 0 },
    };
    expect(renderFlightAnswer(typeRule, ctx).routeMiss).toBeUndefined();
    expect(renderFlightAnswer({ error: "Not found" } as CheckFlightBody, ctx).routeMiss).toBe(
      undefined
    );
  });
});

// ── synthetic: what the server finds on a route it seeds ────────────────────

describe("the page (synthetic)", () => {
  const now = unixNow();
  const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
  const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
  const FAR = isoDateDaysAgo(-20);
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function log(fn: string, tail: string, dep: number, pair: [string, string] = ["SFO", "ORD"]) {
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
      dep + 4 * 3600,
      now,
      now
    );
  }

  beforeAll(() => {
    db = makeFreshDb();
    addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
    addPlane(db, "N112UA", "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, "N112UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
    addFleet(db, "N222UA", "negative", {
      aircraftType: "Boeing 757-224",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY_SEC,
    });
    // SFO-ORD every day for two weeks: UA100 on a 757 without Starlink,
    // UA200 and UA300 on Starlink A321neos.
    for (let d = -14; d <= -1; d++) {
      log("UA100", "N222UA", at(d, 14));
      log("UA200", "N111UA", at(d, 17));
      log("UA300", "N112UA", at(d, 20));
      // SFO-DEN: UA400 alone, on the 757.
      log("UA400", "N222UA", at(d, 15), ["SFO", "DEN"]);
    }
    // Each number's route, from the live schedule, as the page reads it.
    addFlight(db, "N222UA", "UA100", "SFO", at(1, 14), { arrivalAirport: "ORD", lastUpdated: now });
    addFlight(db, "N111UA", "UA200", "SFO", at(1, 17), { arrivalAirport: "ORD", lastUpdated: now });
    addFlight(db, "N222UA", "UA400", "SFO", at(1, 15), { arrivalAirport: "DEN", lastUpdated: now });
    app = createApp(db);
  });

  const html = async (path: string, host = UA) =>
    (
      await app.dispatch(
        req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text();

  test("the server finds the route's likely flights, never the one asked", () => {
    const reader = createReaderFactory(db)("UA");
    const {
      next: [route],
      dropped,
    } = routeNextFor(AIRLINES.UA, reader, "UA100", FAR, {
      lead: { origin: "SFO", destination: "ORD" },
    });
    expect(dropped).toEqual([]);
    expect(route?.origin).toBe("SFO");
    expect(route?.lead).toBe(true);
    expect(route?.date).toBe(FAR);
    expect(route?.flights.map((f) => f.fn).sort()).toEqual(["UA200", "UA300"]);
    for (const f of route?.flights ?? []) expect(f.p).toBeGreaterThanOrEqual(0.7);
    const own = routeNextFor(AIRLINES.UA, reader, "UA200", FAR, {
      lead: { origin: "SFO", destination: "ORD" },
    });
    expect(own.next[0]?.flights.map((f) => f.fn)).toEqual(["UA300"]);
  });

  test("odds on a route with likelier flights: one line, one link, in the config too", async () => {
    const page = await html(`/check-flight/UA100/${FAR}`);
    const card = page.slice(page.indexOf('id="flight-answer"'));
    expect(card).toContain('data-route-next="odds"');
    expect(card).toContain(`/route-planner/SFO/ORD?date=${FAR}`);
    expect(card).toContain("See 2 SFO → ORD flights with better Starlink odds");
    const config = jsonIsland<{ routeNext?: RouteNext[] }>(page, "check-flight-config");
    expect(config.routeNext?.[0]?.flights.length).toBe(2);
  });

  type Config = { routeNext?: RouteNext[]; routeDropped?: RouteDropped[]; miss?: string };

  test("a route with no likelier flight shows no line, and its view says why", async () => {
    const page = await html(`/check-flight/UA400/${FAR}`);
    expect(page).not.toContain("data-route-next");
    const config = jsonIsland<Config>(page, "check-flight-config");
    expect(config.routeNext).toBeUndefined();
    expect(config.routeDropped).toEqual([
      { origin: "SFO", destination: "DEN", lead: true, why: "none_likely" },
    ]);
    expect(config.miss).toBe("none_likely");
  });

  test("a likely flight with nothing likelier shows no line", async () => {
    const page = await html(`/check-flight/UA200/${FAR}`);
    const card = page.slice(page.indexOf('id="flight-answer"'));
    // UA300 is listed for it, but its odds don't beat UA200's own.
    const config = jsonIsland<Config>(page, "check-flight-config");
    expect(config.routeNext?.[0]?.flights.map((f) => f.fn)).toEqual(["UA300"]);
    expect(card).not.toContain("data-route-next");
    expect(config.miss).toBe("not_better");
  });

  test("a line drawn sends no reason", async () => {
    const shown = jsonIsland<Config>(
      await html(`/check-flight/UA100/${FAR}`),
      "check-flight-config"
    );
    expect(shown.miss).toBeUndefined();
    expect(shown.routeDropped).toBeUndefined();
  });

  test("a date already flown says so: its panel stands in for the card", async () => {
    const dep = at(-3, 14);
    // As the logger keeps a departure it saw flown on a plane known without Starlink.
    db.query(
      `UPDATE flight_assignment_log SET starlink = 0
        WHERE flight_number = 'UA100' AND departure_time = ?`
    ).run(dep);
    const page = await html(`/check-flight/UA100/${departureLocalDate("SFO", dep)}`);
    const config = jsonIsland<Config & { kind?: string }>(page, "check-flight-config");
    expect(page).toContain('id="flown-answer"');
    expect(config.kind).toBe("no");
    expect(config.miss).toBe("flown");
  });

  test("a route with nothing on record is dropped as unlisted", () => {
    const reader = createReaderFactory(db)("UA");
    const { next, dropped } = routeNextFor(AIRLINES.UA, reader, "UA100", FAR, {
      answered: { origin: "SFO", destination: "DEN" },
      lead: { origin: "LAX", destination: "BOS" },
    });
    expect(next).toEqual([]);
    expect(dropped).toEqual([
      { origin: "SFO", destination: "DEN", why: "none_likely" },
      { origin: "LAX", destination: "BOS", lead: true, why: "unlisted" },
    ]);
  });

  test("the public API answer is unchanged: no route line key in its body", async () => {
    const res = await app.dispatch(
      req(`/api/check-flight?flight_number=UA100&date=${FAR}`, UA, {
        headers: { "x-forwarded-for": "127.0.0.2" },
      })
    );
    const body = await res.json();
    expect(body).not.toHaveProperty("routeNext");
    expect(JSON.stringify(body)).not.toContain("route-planner");
  });
});
