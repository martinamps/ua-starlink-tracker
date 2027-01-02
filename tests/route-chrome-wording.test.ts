/**
 * Three wordings the 14 Dec sweep of parked faults found still true:
 *
 * - A route board's clock line said "Times local to SKB": the browser bundle
 *   holds no city table, so the board answer now carries the origin's city
 *   and the line reads "Times local to St. Kitts (SKB)".
 * - A route with one nonstop, none likely, read "None of these nonstops is
 *   likely to have Starlink": a plural for a single row.
 * - The Chrome page's opening line named only Alaska, Hawaiian and Qatar as
 *   coming, not the three airlines the page lists as answered from their own
 *   statement; and the stated badge promised "its date" where Virgin
 *   Atlantic's page carries none.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AIRLINES, SITES } from "../src/airlines/registry";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import ChromePage, {
  chromeHeroDek,
  STATED_CODES,
  statedDateWords,
} from "../src/components/chrome-page";
import { boardDek, originPlace } from "../src/components/route-flights-copy";
import RoutePage, { noneLikelySentence } from "../src/components/route-page";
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
    aircraft_types: ["737-800"],
    assignment: null,
    page: `/check-flight/${fn}`,
    summary: "",
    ...over,
  };
}

function board(flights: RouteFlightRow[], over: Partial<RouteFlightBoard> = {}): RouteFlightBoard {
  return {
    origin: "SKB",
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

const assigned = (fn: string, starlink: "verified" | "none", over: Partial<RouteFlightRow> = {}) =>
  row(fn, {
    ...over,
    assignment: {
      date: "2026-12-15",
      departure_time: 1_800_000_000,
      tail_number: "N12345",
      aircraft_type: "A320",
      starlink,
      past: false,
      label: "Tue Dec 15 · N12345",
    },
  });

const assignedNone = (fn: string, probability: number, odds_label: string) =>
  assigned(fn, "none", { probability, odds_label });

describe("how the route boards say their order", () => {
  test("a Starlink plane first, then the odds, and nothing of one flight's order", () => {
    const two = boardDek(board([assigned("UA1", "verified"), row("UA2")]));
    expect(two).toContain(", flights with a Starlink plane first, then by odds. Times local to");
    expect(boardDek(board([row("UA1")]))).toContain("in the past week. Times local to");
  });

  test("the surest first is said of several Starlink planes on a chosen day alone", () => {
    const planes = [assigned("UA1", "verified"), assigned("UA2", "verified"), row("UA3")];
    const on = { date: "2026-12-15", weekday: 2 };
    const surest = ", the surest Starlink planes first, then by odds. Times local to";
    expect(boardDek(board(planes, on))).toContain(surest);
    // With no day chosen each plane is for its own day, and the list isn't in that order.
    expect(boardDek(board(planes))).toContain(", flights with a Starlink plane first,");
    expect(boardDek(board(planes.slice(1), on))).toContain(
      ", flights with a Starlink plane first,"
    );
  });
});

describe("over a list with no Starlink plane, the order names none", () => {
  test("odds alone, and planes without Starlink, say best odds first", () => {
    for (const first of [row("UA1"), assignedNone("UA1", 0.55, "55%")]) {
      const dek = boardDek(board([first, row("UA2")]));
      expect(dek).toContain("in the past week, best odds first. Times local to");
      expect(dek).not.toContain("Starlink plane");
    }
  });
});

describe("route board clock line", () => {
  test("names the origin's city beside its code when the answer carries one", () => {
    const b = board([row("UA1")], { origin_city: "St. Kitts" });
    expect(originPlace(b)).toBe("St. Kitts (SKB)");
    expect(boardDek(b)).toContain("Times local to St. Kitts (SKB).");
  });

  test("falls back to the bare code where no name is known, and UTC stays UTC", () => {
    expect(boardDek(board([row("UA1")], { origin: "QQX" }))).toContain("Times local to QQX.");
    const utc = boardDek(board([row("UA1")], { origin: "QQX", utc_times: true }));
    expect(utc).toContain("Times in UTC.");
    expect(utc).not.toContain("local");
  });
});

describe("a lone nonstop is 'this', never 'none of these'", () => {
  test("a lone row under 40%", () => {
    expect(noneLikelySentence(board([row("UA1", { probability: 0.3, odds_label: "30%" })]))).toBe(
      "This nonstop isn't likely to have Starlink."
    );
  });

  test("a lone 55% row already assigned a non-Starlink plane (the review's case)", () => {
    const s = noneLikelySentence(board([assignedNone("UA1", 0.55, "55%")]));
    expect(s).toBe("This nonstop isn't likely to have Starlink.");
    expect(s).not.toContain("these");
  });

  test("several rows keep the plural; a lone row in the 40-69% band keeps its figure", () => {
    expect(noneLikelySentence(board([row("UA1"), row("UA2", { probability: 0.2 })]))).toBe(
      "None of these nonstops is likely to have Starlink."
    );
    expect(
      noneLikelySentence(board([row("UA1", { probability: 0.55, odds_label: "55%" }), row("UA2")]))
    ).toBe("The best of these nonstops has 55% Starlink odds.");
    expect(noneLikelySentence(board([row("UA1", { probability: 0.45, odds_label: "45%" })]))).toBe(
      "This nonstop has 45% Starlink odds."
    );
  });

  test("the rendered page says it in the singular, on a phone and nowhere in the plural", () => {
    const html = renderToStaticMarkup(
      createElement(RoutePage, {
        site: SITES.united,
        origin: "SKB",
        destination: "EWR",
        board: board([row("UA1", { probability: 0.05, odds_label: "5%" })]),
      })
    );
    const text = readableText(html).replace(/&#x27;/g, "'");
    expect(text).toContain("This nonstop isn't likely to have Starlink.");
    expect(text).not.toContain("None of these nonstops");
  });
});

describe("/chrome names what its own airline list names", () => {
  const render = (live: boolean) =>
    readableText(
      renderToStaticMarkup(createElement(ChromePage, { site: SITES.united, live }))
    ).replace(/&#x27;/g, "'");
  const stated = STATED_CODES.map((c) => AIRLINES[c].shortName);

  test("the stated airlines are the extension's, each answered by a statement rule", () => {
    const lib = readFileSync(new URL("../chrome-extension/lib.js", import.meta.url), "utf8");
    const table = lib.slice(lib.indexOf("TRACKED_CARRIERS = Object.freeze({"));
    const carriers = [
      ...table.slice(0, table.indexOf("\n  });")).matchAll(/^ {4}([A-Z0-9]{2}): Object\.freeze/gm),
    ].map((m) => m[1]);
    const ruled = carriers.filter((c) => AIRLINES[c]?.statementRule);
    expect([...STATED_CODES].sort()).toEqual(ruled.sort());
  });

  test("the opening line names every airline the next version adds, stated ones too", () => {
    for (const live of [false, true]) {
      const dek = chromeHeroDek(live);
      for (const name of ["United", "Alaska", "Hawaiian", "Qatar", ...stated]) {
        expect(dek, `${live} ${name}`).toContain(name);
      }
      expect(dek).toContain("where the airline says the route or the aircraft type has Starlink");
    }
    expect(chromeHeroDek(false)).toContain(
      "The next version adds Alaska, Hawaiian and Qatar, odds before an aircraft is assigned, and a badge on Aer Lingus, Virgin Atlantic and SAS flights"
    );
    expect(chromeHeroDek(true)).toStartWith(
      "A small badge on United, Alaska, Hawaiian and Qatar results"
    );
  });

  test("the stated badge says 'its date' nowhere; an undated page is named as such", () => {
    const undated = STATED_CODES.filter(
      (c) => AIRLINES[c].statementRule?.asOfKind === "checked"
    ).map((c) => AIRLINES[c].shortName);
    expect(undated).toContain("Virgin Atlantic");
    for (const live of [false, true]) {
      const html = render(live);
      expect(html).not.toContain("and its date");
      expect(html).not.toContain("own dated words");
      expect(html).toContain(
        "Hover the badge for the airline's sentence and the day it was said, or, for Virgin Atlantic, whose page carries no date, the day the tracker last read it."
      );
    }
  });

  test("with every page dated, the clause is just the day it was said", () => {
    expect(statedDateWords("it was said", [])).toBe("the day it was said");
    expect(statedDateWords("they were said", ["A", "B"])).toBe(
      "the day they were said, or, for A and B, whose pages carry no date, the day the tracker last read them"
    );
  });
});
