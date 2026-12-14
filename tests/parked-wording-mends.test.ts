/**
 * Small wording faults found by earlier looks and left for a batch of mends:
 * each line here failed on main before the mend.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { listedPct } from "../src/api/mcp-server";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import { oddsBasis, recentFlights } from "../src/components/route-flights-copy";
import RoutePage, { mixedOddsSentence } from "../src/components/route-page";
import { readableText } from "./helpers";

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

const noHistory = (fn: string) =>
  row(fn, {
    probability: null,
    enough_history: false,
    n_observations: 0,
    odds_label: "Not enough history",
  });

function board(flights: RouteFlightRow[]): RouteFlightBoard {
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
  };
}

function phoneLine(b: RouteFlightBoard): string | null {
  const html = renderToStaticMarkup(
    createElement(RoutePage, {
      site: SITES.united,
      origin: b.origin,
      destination: b.destination,
      board: b,
      lead: "As of today, none of the nonstops has a Starlink plane assigned.",
    })
  );
  const at = html.indexOf('id="phone-connections"');
  if (at < 0) return null;
  const p = html.slice(html.indexOf("<p", at), html.indexOf("</p>", at));
  return readableText(p.replace(/<[^>]+>/g, ""));
}

describe("route board: a row with no departure logged on the route", () => {
  test('says so, never "0 flights, weighted to recent"', () => {
    expect(recentFlights({ n_observations: 0 })).toBe("no flights logged on this route yet");
    expect(oddsBasis(noHistory("UA2641"))).not.toContain("0 flights");
    // A row with flights keeps its count.
    expect(recentFlights({ n_observations: 1 })).toBe("1 flight, weighted to recent");
    expect(recentFlights({ n_observations: 53 })).toBe("53 flights, weighted to recent");
  });
});

describe('route page on a phone: "none is likely" under a best of 40% to 69%', () => {
  test("a board whose best nonstop is 55% gives that figure, not 'none is likely'", () => {
    const line = phoneLine(
      board([row("UA1", { probability: 0.55, odds_label: "55%" }), row("UA2")])
    );
    expect(line).not.toBeNull();
    expect(line).toContain("The best of these nonstops has 55% Starlink odds.");
    expect(line).not.toContain("None of these nonstops is likely");
  });

  test("a lone 45% nonstop names its own odds", () => {
    expect(phoneLine(board([row("UA1", { probability: 0.45, odds_label: "45%" })]))).toContain(
      "This nonstop has 45% Starlink odds."
    );
  });

  test("under 40% the board still says none is likely", () => {
    expect(phoneLine(board([row("UA1", { probability: 0.3, odds_label: "30%" })]))).toContain(
      "None of these nonstops is likely to have Starlink."
    );
  });

  test("a mixed board with a 55% best gives the figure for the ones we can tell", () => {
    const s = mixedOddsSentence(
      board([row("UA1", { probability: 0.55, odds_label: "55%" }), row("UA2"), noHistory("UA3")])
    );
    expect(s).toStartWith("The best of the 2 nonstops we can tell about has 55% Starlink odds.");
    expect(s).not.toContain("is likely");
  });
});

describe("assistant route tools print odds as the pages do", () => {
  test("never a rounded 100% or 0% for odds from flight history", () => {
    expect(listedPct(0.996, 40)).toBe(">99%");
    expect(listedPct(0.004, 40)).toBe("<1%");
    expect(listedPct(0.5, 40)).toBe("50%");
    // A fleet share (no history) keeps its own label.
    expect(listedPct(0.5, 0)).not.toContain(">");
  });
});

describe("a summary that would read stale from 1 Jan 2027", () => {
  test("Virgin Atlantic's 787 plan is said as reported, not in the present tense", () => {
    const vs = AIRLINE_FACTS.find((e) => e.iata === "VS");
    expect(vs?.summary).toBeDefined();
    expect(vs?.summary).not.toContain("787 installs start in the second half of 2026");
    expect(vs?.summary).toContain("As reported that day");
  });
});
