/**
 * A route page whose nonstops are all unlikely to have Starlink offers the
 * connections on a phone's first screen.
 *
 * Asked "which SFO to EWR flights have Starlink?", the page answers "none"
 * and the planner's connections were one small link under the board and the
 * month list, about two screens down at 390 px. Now, on a phone, the way to
 * them follows the answer. From `sm` up nothing is drawn differently.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import RoutePage, { noLikelyNonstop } from "../src/components/route-page";

const now = Math.floor(Date.now() / 1000);

function row(fn: string, over: Partial<RouteFlightRow> = {}): RouteFlightRow {
  return {
    flight_number: fn,
    typical_departure: "8:00 AM",
    departure_label: "usually 8:00 AM",
    weekdays: [],
    departures_logged: 10,
    established: true,
    operates_on_date: null,
    probability: 0.1,
    n_observations: 10,
    n_effective: 8,
    trend: null,
    history: null,
    confidence: "medium",
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: "10%",
    aircraft_types: ["777"],
    assignment: null,
    page: `/check-flight/${fn}`,
    summary: "",
    ...over,
  };
}

function assigned(
  starlink: "verified" | "listed" | "none",
  past = false
): NonNullable<RouteFlightRow["assignment"]> {
  return {
    date: "2026-12-20",
    departure_time: now + (past ? -3600 : 3600),
    tail_number: "N1TEST",
    aircraft_type: "737-800",
    starlink,
    past,
    label: "Sun Dec 20 · N1TEST",
  };
}

function board(flights: RouteFlightRow[], over: Partial<RouteFlightBoard> = {}): RouteFlightBoard {
  return {
    origin: "SFO",
    destination: "EWR",
    airline: "United",
    date: null,
    weekday: null,
    nonstop: flights.length > 0,
    min_observations: 3,
    flights,
    note: "Odds come from recent flights.",
    ...over,
  };
}

const page = (b: RouteFlightBoard) =>
  renderToStaticMarkup(
    createElement(RoutePage, {
      site: SITES.united,
      origin: b.origin,
      destination: b.destination,
      board: b,
      lead: "As of today, none of the nonstops has a Starlink plane assigned.",
    })
  );

/** The phone block's HTML, or null when the page has none. */
function phoneBlock(html: string): string | null {
  const start = html.indexOf('id="phone-connections"');
  if (start < 0) return null;
  return html.slice(html.lastIndexOf("<div", start), html.indexOf("</div>", start) + 6);
}

describe("noLikelyNonstop", () => {
  test("true when every row is under the likely tier and no Starlink plane is assigned", () => {
    expect(noLikelyNonstop(board([row("UA1", { probability: 0.06 }), row("UA2")]))).toBe(true);
    expect(
      noLikelyNonstop(board([row("UA1", { probability: null, odds_label: "Not enough history" })]))
    ).toBe(true);
    // A non-Starlink plane assigned, or a Starlink plane that has already left.
    expect(noLikelyNonstop(board([row("UA1", { assignment: assigned("none") })]))).toBe(true);
    expect(noLikelyNonstop(board([row("UA1", { assignment: assigned("verified", true) })]))).toBe(
      true
    );
  });

  test("false when a nonstop is likely by its odds", () => {
    expect(noLikelyNonstop(board([row("UA1"), row("UA2", { probability: 0.7 })]))).toBe(false);
    expect(noLikelyNonstop(board([row("UA1", { probability: 0.995, odds_label: "~>99%" })]))).toBe(
      false
    );
  });

  test("false when a coming departure has a Starlink plane, listed or verified", () => {
    expect(noLikelyNonstop(board([row("UA1", { assignment: assigned("verified") })]))).toBe(false);
    expect(noLikelyNonstop(board([row("UA1", { assignment: assigned("listed") })]))).toBe(false);
  });

  test("false with no nonstop: the empty board already links connections", () => {
    expect(noLikelyNonstop(board([]))).toBe(false);
  });
});

describe("the route page", () => {
  test("with no likely nonstop, a phone-only link to the pair's connections follows the answer", () => {
    const html = page(board([row("UA1642", { probability: 0.06 }), row("UA649")]));
    const block = phoneBlock(html);
    expect(block).not.toBeNull();
    expect(block).toContain("sm:hidden");
    expect(block).toContain('href="/route-planner?origin=SFO&amp;destination=EWR"');
    expect(block).toContain("Compare connections");
    // Straight after the answer, before the board.
    expect(html.indexOf('id="phone-connections"')).toBeLessThan(html.indexOf('id="all-flights"'));
    expect(html.indexOf('id="phone-connections"')).toBeGreaterThan(html.indexOf("</header>"));
  });

  test("a board filtered to one day hands that day to the planner", () => {
    const html = page(board([row("UA1642")], { date: "2026-12-20", weekday: "Sun" }));
    expect(phoneBlock(html)).toContain(
      'href="/route-planner?origin=SFO&amp;destination=EWR&amp;date=2026-12-20"'
    );
  });

  test("with a likely nonstop, or none at all, the page has no such block", () => {
    expect(phoneBlock(page(board([row("UA1", { probability: 0.8 })])))).toBeNull();
    expect(phoneBlock(page(board([row("UA1", { assignment: assigned("verified") })])))).toBeNull();
    expect(phoneBlock(page(board([])))).toBeNull();
  });

  test("the page's own Connections link under the board stays as it was", () => {
    for (const b of [board([row("UA1")]), board([row("UA1", { probability: 0.9 })])]) {
      expect(page(b)).toContain(
        '<a href="/route-planner?origin=SFO&amp;destination=EWR" class="text-accent hover:underline">Connections</a>'
      );
    }
  });
});
