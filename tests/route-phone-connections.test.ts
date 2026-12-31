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
import RoutePage, {
  mixedOddsSentence,
  noLikelyNonstop,
  nonstopOddsUnknown,
  unknownOddsSentence,
} from "../src/components/route-page";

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
    not_seen_since: null,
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

/** A row with no odds of its own, as the board labels it. */
function unknown(
  fn: string,
  label: "Not enough history" | "Depends on aircraft" = "Not enough history",
  assignment: RouteFlightRow["assignment"] = null
): RouteFlightRow {
  return row(fn, {
    probability: null,
    enough_history: false,
    n_observations: label === "Not enough history" ? 0 : 4,
    basis: label === "Not enough history" ? "flight_history" : "aircraft_type",
    odds_label: label,
    assignment,
  });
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
    // Mixed: one row with odds, under the tier, beside one we can't tell.
    expect(noLikelyNonstop(board([row("UA1", { probability: 0.06 }), unknown("UA2")]))).toBe(true);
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

  test("false when no row can be told: unknown odds are not unlikely ones", () => {
    expect(noLikelyNonstop(board([unknown("UA1"), unknown("UA2")]))).toBe(false);
    expect(noLikelyNonstop(board([unknown("UA1", "Depends on aircraft")]))).toBe(false);
    // A plane that has already flown says nothing about the next departure.
    expect(
      noLikelyNonstop(board([unknown("UA1", "Not enough history", assigned("none", true))]))
    ).toBe(false);
  });

  test("a coming departure's plane is an answer even without odds", () => {
    expect(noLikelyNonstop(board([unknown("UA1", "Not enough history", assigned("none"))]))).toBe(
      true
    );
  });
});

describe("nonstopOddsUnknown", () => {
  test("true only when every row reads Not enough history or Depends on aircraft", () => {
    expect(nonstopOddsUnknown(board([unknown("UA1"), unknown("UA2")]))).toBe(true);
    expect(nonstopOddsUnknown(board([unknown("AS1", "Depends on aircraft")]))).toBe(true);
    expect(nonstopOddsUnknown(board([unknown("UA1"), row("UA2")]))).toBe(false);
    expect(nonstopOddsUnknown(board([row("UA1"), row("UA2", { probability: 0 })]))).toBe(false);
    expect(
      nonstopOddsUnknown(board([unknown("UA1", "Not enough history", assigned("none"))]))
    ).toBe(false);
    expect(nonstopOddsUnknown(board([]))).toBe(false);
  });

  test("the sentence gives the rows' own reason, in the board's number", () => {
    expect(unknownOddsSentence(board([unknown("UA1"), unknown("UA2")]))).toBe(
      "We can't tell yet whether these nonstops have Starlink: we haven't logged enough of their flights."
    );
    expect(unknownOddsSentence(board([unknown("UA1")]))).toBe(
      "We can't tell yet whether this nonstop has Starlink: we haven't logged enough of its flights."
    );
    expect(
      unknownOddsSentence(
        board([unknown("AS1", "Depends on aircraft"), unknown("AS2", "Depends on aircraft")])
      )
    ).toBe(
      "We can't tell yet whether these nonstops have Starlink: it depends on which aircraft flies them."
    );
    expect(unknownOddsSentence(board([unknown("HA1", "Depends on aircraft")]))).toBe(
      "We can't tell yet whether this nonstop has Starlink: it depends on which aircraft flies it."
    );
    expect(
      unknownOddsSentence(board([unknown("AS1", "Depends on aircraft"), unknown("AS2")]))
    ).toBe("We can't tell yet whether these nonstops have Starlink: none has odds yet.");
  });
});

describe("mixedOddsSentence", () => {
  test("says what the rows with odds show and what the others wait on", () => {
    expect(
      mixedOddsSentence(
        board([
          row("UA1", { probability: 0 }),
          row("UA2", { probability: 0.02 }),
          row("UA3", { probability: 0.05 }),
          unknown("UA4", "Depends on aircraft"),
          unknown("UA5", "Depends on aircraft"),
        ])
      )
    ).toBe(
      "None of the 3 nonstops we can tell about is likely to have Starlink. The other 2 depend on which aircraft flies them."
    );
    expect(
      mixedOddsSentence(
        board([row("UA1", { probability: 0 }), unknown("UA2", "Depends on aircraft")])
      )
    ).toBe(
      "The one nonstop we can tell about isn't likely to have Starlink. The other depends on which aircraft flies it."
    );
    expect(mixedOddsSentence(board([row("UA1", { probability: 0.06 }), unknown("UA2")]))).toBe(
      "The one nonstop we can tell about isn't likely to have Starlink. For the other, we haven't logged enough flights to tell."
    );
    expect(
      mixedOddsSentence(
        board([row("UA1"), row("UA2"), unknown("UA3"), unknown("UA4", "Depends on aircraft")])
      )
    ).toBe(
      "None of the 2 nonstops we can tell about is likely to have Starlink. The other 2 have no odds yet."
    );
    // A coming departure's plane is something we can tell about, odds or not.
    expect(
      mixedOddsSentence(
        board([
          unknown("UA1", "Not enough history", assigned("none")),
          unknown("UA2"),
          unknown("UA3"),
        ])
      )
    ).toBe(
      "The one nonstop we can tell about isn't likely to have Starlink. For the other 2, we haven't logged enough flights to tell."
    );
  });

  test("null where every row can be told, or none can", () => {
    expect(mixedOddsSentence(board([row("UA1"), row("UA2", { probability: 0 })]))).toBeNull();
    expect(mixedOddsSentence(board([unknown("UA1"), unknown("UA2")]))).toBeNull();
    expect(mixedOddsSentence(board([]))).toBeNull();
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

  test("with every nonstop stopped, the block says since when and keeps the link", () => {
    // Lubbock-Houston and Denver-Appleton on 22 Dec 2026: a likely figure on a
    // flight that has gone took the way to connections away with it.
    const gone = (fn: string, since: string, probability = 0.8) =>
      row(fn, { probability, not_seen_since: since });
    const one = phoneBlock(page(board([gone("UA1", "2026-12-16")])));
    expect(one).toContain("We haven&#x27;t seen this nonstop since Dec 16. The planner ranks");
    expect(one).toContain("Compare connections");
    const two = phoneBlock(page(board([gone("UA1", "2026-12-14"), gone("UA2", "2026-12-16", 0)])));
    expect(two).toContain("We haven&#x27;t seen any of these nonstops since Dec 16. The planner");
    // One that still flies answers for the board, as before.
    expect(phoneBlock(page(board([gone("UA1", "2026-12-16"), row("UA2")])))).toContain(
      "This nonstop isn&#x27;t likely to have Starlink."
    );
    expect(
      phoneBlock(page(board([gone("UA1", "2026-12-16"), row("UA2", { probability: 0.8 })])))
    ).toBeNull();
  });

  const NONE_LIKELY =
    "None of these nonstops is likely to have Starlink. The planner ranks connections by how much of the trip is on Starlink.";

  test("a board whose every nonstop can be told keeps the none-likely line", () => {
    const zero = page(board([row("UA1", { probability: 0 }), row("UA2", { probability: 0.02 })]));
    const planes = page(board([row("UA1", { assignment: assigned("none") }), row("UA2")]));
    for (const html of [zero, planes]) {
      expect(phoneBlock(html)).toContain(
        `<p class="text-sm text-secondary text-pretty">${NONE_LIKELY}</p>`
      );
    }
  });

  test("a mixed board says what is known and what is not, never that none is likely", () => {
    for (const b of [
      board([row("UA1", { probability: 0.06 }), unknown("UA2")]),
      board(
        [
          row("UA1", { probability: 0 }),
          unknown("UA2", "Depends on aircraft"),
          unknown("UA3", "Depends on aircraft"),
        ],
        { origin: "EWR", destination: "SJO" }
      ),
      board([row("AS1", { probability: 0 }), unknown("AS2", "Depends on aircraft")], {
        airline: "Alaska",
      }),
    ]) {
      const html = page(b);
      const block = phoneBlock(html);
      expect(block).not.toBeNull();
      expect(block).toContain("we can tell about");
      expect(block).toMatch(/The other|For the other/);
      expect(block).toContain(
        "The planner ranks connections by how much of the trip is on Starlink."
      );
      expect(block).toContain("Compare connections");
      expect(html).not.toContain("None of these nonstops is likely");
    }
  });

  test("an all-unknown board says we can't tell, never that none is likely, and keeps the link", () => {
    for (const b of [
      board([unknown("UA1800"), unknown("UA1801")]),
      board([unknown("AS100", "Depends on aircraft")], { airline: "Alaska" }),
    ]) {
      const html = page(b);
      const block = phoneBlock(html);
      expect(block).not.toBeNull();
      expect(block).toContain("We can&#x27;t tell yet whether"); // React escapes the apostrophe
      expect(block).toContain(
        "The planner ranks connections by how much of the trip is on Starlink."
      );
      expect(block).toContain("Compare connections");
      expect(html).not.toContain("None of these nonstops is likely");
    }
  });

  test("the page's own Connections link under the board stays as it was", () => {
    for (const b of [board([row("UA1")]), board([row("UA1", { probability: 0.9 })])]) {
      expect(page(b)).toContain(
        '<a href="/route-planner?origin=SFO&amp;destination=EWR" class="text-accent hover:underline">Connections</a>'
      );
    }
  });
});
