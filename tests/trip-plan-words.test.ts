/**
 * What a first-time reader takes from a finished trip plan. Readers who had
 * never seen the site took the best of ten poor nonstops because no word
 * above the list said that a trip with a stop does better; they read the
 * "66%" under a confirmed plane's "Starlink" as that plane's odds, and "~1.4h
 * Starlink of ~5.3h flying" as Wi-Fi that stops on the way.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import {
  type PlanBody,
  renderResults,
  stopLine,
  wireRoutePlanner,
} from "../src/client/route-planner";
import { oddsCellHtml } from "../src/components/odds-history";
import RoutePlannerPage from "../src/components/route-planner-page";

const row = (fn: string, probability: number | null, over: Partial<RouteFlightRow> = {}) =>
  ({
    flight_number: fn,
    departure_label: "usually 8:00 AM",
    established: true,
    not_seen_since: null,
    operates_on_date: null,
    probability,
    n_observations: 72,
    trend: null,
    history: null,
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: probability === null ? "Not enough history" : `${Math.round(probability * 100)}%`,
    aircraft_types: ["757"],
    assignment: null,
    page: `/check-flight/${fn}`,
    ...over,
  }) as RouteFlightRow;

const plane = (starlink: "verified" | "none") => ({
  date: "2026-12-30",
  departure_time: 1_798_650_000,
  tail_number: "N37409",
  aircraft_type: "B739",
  starlink,
  past: false,
  label: "Wed Dec 30 · N37409",
});

type Trip = NonNullable<PlanBody["itineraries"]>[number];
const trip = (odds: number[], over: Partial<Trip> = {}): Trip => {
  const stops = ["LAX", "ORD", "CLE", "EWR"];
  return {
    legs: odds.map((probability, i) => ({
      route: `${stops[i]}-${i === odds.length - 1 ? "EWR" : stops[i + 1]}`,
      flight_number: `UA${i + 1}`,
      probability,
      confidence: "high",
      n_observations: 40,
      duration_hours: 3,
      confirmed: probability === 1,
    })),
    via: stops.slice(1, odds.length),
    coverage: "full",
    joint_probability: odds.reduce((a, b) => a * b, 1),
    at_least_one_probability: 0.9,
    total_flight_hours: 3 * odds.length,
    expected_starlink_hours: 3 * odds.reduce((a, b) => a + b, 0),
    ...over,
  };
};
const plan = (...itineraries: Trip[]): PlanBody => ({ itineraries, page: null });
const words = (html: string) => html.replace(/<[^>]+>/g, "");

const NONSTOPS = [row("UA1700", 0.26), row("UA1855", 0.24), row("UA2127", null)];
const under = (flights: RouteFlightRow[], date: string | null = null) => ({ date, flights });

describe("the nonstop list points down to a trip with better odds", () => {
  test("in one line that is a link to the trips", () => {
    const line = stopLine(plan(trip([0.75, 0.75])), under(NONSTOPS));
    expect(words(line)).toBe("With a stop: 56% that both flights have it ↓");
    expect(line).toContain('href="#route-results"');
  });

  test("counts the flights of a longer trip, and says yes where every plane is known", () => {
    expect(words(stopLine(plan(trip([0.9, 0.9, 0.9])), under(NONSTOPS)))).toBe(
      "With a stop: 73% that all 3 flights have it ↓"
    );
    expect(words(stopLine(plan(trip([1, 1])), under(NONSTOPS)))).toBe(
      "With a stop: yes, both flights have it ↓"
    );
  });

  test("not where a nonstop does as well", () => {
    const via = plan(trip([0.75, 0.75]));
    expect(stopLine(via, under([...NONSTOPS, row("UA9", 0.57)]))).toBe("");
  });

  test("not where a nonstop has a Starlink plane on the day; without a day it has none", () => {
    const via = plan(trip([0.75, 0.75]));
    const starlink = [row("UA9", 0.2, { assignment: plane("verified") })];
    expect(stopLine(via, under(starlink, "2026-12-30"))).toBe("");
    const other = [row("UA9", 0.2, { assignment: plane("none") })];
    expect(stopLine(via, under(other, "2026-12-30"))).not.toBe("");
    expect(stopLine(via, under(starlink))).not.toBe("");
  });

  test("not for a nonstop, for Starlink on some of the flights only, or without a plan", () => {
    expect(stopLine(plan(trip([0.75])), under(NONSTOPS))).toBe("");
    expect(stopLine(plan(trip([0.99, 0.2], { coverage: "partial" })), under(NONSTOPS))).toBe("");
    for (const none of [plan(), {}, "lost", "refused"] as const) {
      expect(stopLine(none, under(NONSTOPS))).toBe("");
    }
  });

  const BOARD = {
    origin: "LAX",
    destination: "EWR",
    airline: "United",
    date: null,
    weekday: null,
    nonstop: true,
    min_observations: 3,
    flights: NONSTOPS,
    note: "Odds come from recent flights.",
  } as RouteFlightBoard;
  /** The line stands under the list's heading and above its first flight. */
  const expectInPlace = (html: string) => {
    const line = html.indexOf("With a stop: 56% that both flights have it");
    expect(line).toBeGreaterThan(html.indexOf("Nonstop flights</h2>"));
    expect(line).toBeLessThan(html.indexOf("UA1700"));
  };

  test("in the page the server draws", () => {
    const page = renderToStaticMarkup(
      createElement(RoutePlannerPage, {
        site: SITES.united,
        search: {
          origin: { value: "LAX", name: "Los Angeles" },
          destination: { value: "EWR", name: "Newark" },
          date: "",
          board: BOARD,
          plan: plan(trip([0.75, 0.75])),
          drawn: true,
          answered: true,
        },
      })
    );
    expectInPlace(page);
    expect(page).toContain('id="route-results"');
  });

  /** The filled boxes searched by the script: what it draws in the nonstop list. */
  async function searched(planAnswer: Response): Promise<string> {
    const el = (id: string, value = "") => ({
      id,
      value,
      dataset: {} as Record<string, string>,
      innerHTML: "",
      textContent: "",
      childElementCount: 0,
      addEventListener() {},
      querySelector: () => null,
      getBoundingClientRect: () => ({ top: 0 }),
    });
    const els: Record<string, ReturnType<typeof el>> = {
      "route-form": el("route-form"),
      "route-results": el("route-results"),
      "route-flights": el("route-flights"),
      origin: el("origin", "LAX"),
      destination: el("destination", "EWR"),
    };
    const g = globalThis as Record<string, unknown>;
    const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
    g.document = { getElementById: (id: string) => els[id] ?? null };
    g.window = {
      location: { search: "" },
      innerHeight: 844,
      matchMedia: () => ({ matches: false }),
    };
    g.history = { replaceState() {} };
    g.fetch = async (url: string) =>
      url.startsWith("/api/route-flights") ? Response.json(BOARD) : planAnswer;
    try {
      wireRoutePlanner();
      for (let i = 0; i < 200 && !els["route-flights"].innerHTML; i++) await Bun.sleep(5);
    } finally {
      Object.assign(g, before);
    }
    return els["route-flights"].innerHTML;
  }

  test("after a search by the script, and not where the trips are missing", async () => {
    expectInPlace(await searched(Response.json(plan(trip([0.75, 0.75])))));
    for (const missing of [
      new Response("", { status: 429 }),
      new Response("", { status: 503 }),
      Response.json(plan()),
    ]) {
      const list = await searched(missing);
      expect(list).toContain("UA1700");
      expect(list).not.toContain("With a stop");
    }
  });
});

describe("the odds under a plane's own answer are those of other days", () => {
  test("whatever that answer is, and with no count or arrow beside them", () => {
    for (const starlink of ["verified", "none"] as const) {
      const cell = words(
        oddsCellHtml(row("UA1799", 0.66, { assignment: plane(starlink), trend: "up" }))
      );
      expect(cell).toBe(
        `${starlink === "none" ? "No Starlink" : "Starlink"} · other\u00a0days\u00a066%`
      );
    }
  });

  test("odds by aircraft type still say so", () => {
    const cell = words(
      oddsCellHtml(
        row("UA1", 0.63, {
          assignment: plane("verified"),
          basis: "aircraft_type",
          odds_label: "~63%",
        })
      )
    );
    expect(cell).toEndWith("other\u00a0days\u00a0~63% · by type");
  });

  test("a flight with no plane yet keeps its odds, its arrow and its count", () => {
    expect(words(oddsCellHtml(row("UA1524", 0.68, { trend: "up" })))).toBe(
      "68%↑, rising lately · 72\u00a0recent\u00a0flights"
    );
  });
});

describe("no line gives one flight part of its hours on Starlink", () => {
  const draw = (body: PlanBody) => {
    const out = { innerHTML: "" };
    renderResults(out, body, false);
    return words(out.innerHTML.replaceAll("</div>", "\n"));
  };

  test("a nonstop's card says how long it flies", () => {
    const card = draw(plan(trip([0.58])));
    expect(card).toContain("~3.0h flying\n");
    expect(card).not.toContain("expected on Starlink");
  });

  test("nor does the nonstop that the trips stand against", () => {
    const text = draw({
      ...plan(trip([0.75, 0.75])),
      baseline: {
        probability: 0.26,
        n_observations: 72,
        duration_hours: 5.3,
        duration_source: "route_history",
      },
    });
    expect(text).toStartWith("Nonstop: ~26% Starlink · ~5.3h flying\n");
  });

  test("a trip with a stop gives its hours, and one percent for the trip", () => {
    const card = draw(plan(trip([0.75, 0.75])));
    expect(card).toContain("~4.5h of ~6.0h flying expected on Starlink\n");
    expect(card.match(/\d+%/g)).toEqual(["56%", "75%", "75%"]);
  });
});
