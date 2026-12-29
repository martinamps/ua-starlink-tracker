/**
 * The planner lists a pair's nonstops, then the plan. The plan's own nonstop
 * was often another flight than the one the list led with: from Newark to Las
 * Vegas the list said UA2175 at 58% and the first card "#1 Nonstop" UA1102 at
 * 53%, and every reader who saw both doubted the page. So on a search with a
 * date the list alone speaks for the nonstops, and the cards are the trips with
 * a stop. Where the list is missing, the plan's nonstop is all there is, and
 * stays. It stays without a date too: the list then leads with the planes of
 * the next days, and only the card names the best usual odds.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import type { RouteFlightBoard, RouteFlightRow } from "../src/api/route-flights";
import { type PlanBody, renderResults, wireRoutePlanner } from "../src/client/route-planner";
import RoutePlannerPage from "../src/components/route-planner-page";

type Trip = NonNullable<PlanBody["itineraries"]>[number];

const DAY = "2026-12-30";
const trip = (flights: Record<string, number>, date?: string): Trip => {
  const odds = Object.values(flights);
  const stops = ["EWR", ...["IAD", "DEN"].slice(0, odds.length - 1), "LAS"];
  return {
    legs: Object.entries(flights).map(([flight_number, probability], i) => ({
      route: `${stops[i]}-${stops[i + 1]}`,
      flight_number,
      probability,
      confidence: "high",
      n_observations: 48,
      duration_hours: 5.8 / odds.length,
      confirmed: probability === 1,
      ...(date ? { date } : {}),
    })),
    via: stops.slice(1, -1),
    coverage: "full",
    joint_probability: odds.reduce((a, b) => a * b, 1),
    at_least_one_probability: 0.9,
    total_flight_hours: 5.8,
    expected_starlink_hours: 4,
  };
};

const NONSTOP = trip({ UA1102: 0.53 }, DAY);
const VIA_IAD = trip({ UA3514: 0.99, UA1431: 0.64 }, DAY);
const BASELINE = {
  probability: 0.58,
  n_observations: 58,
  duration_hours: 5.8,
  duration_source: "schedule",
};
const PLAN = {
  itineraries: [NONSTOP, VIA_IAD],
  baseline: { ...BASELINE, on_date: { date: DAY, basis: "starlink" } },
  page: null,
} as PlanBody;
const UNDATED = {
  itineraries: [trip({ UA1102: 0.53 }), trip({ UA3514: 0.99, UA1431: 0.64 })],
  baseline: BASELINE,
  page: null,
} as PlanBody;

const row = (flight_number: string, probability: number) =>
  ({
    flight_number,
    departure_label: "usually 6:48 PM",
    established: true,
    not_seen_since: null,
    operates_on_date: true,
    probability,
    n_observations: 58,
    trend: null,
    history: null,
    basis: "flight_history",
    fleet_share: null,
    flown_share: null,
    enough_history: true,
    odds_label: `${Math.round(probability * 100)}%`,
    aircraft_types: ["737-900"],
    assignment: null,
    page: `/check-flight/${flight_number}`,
  }) as RouteFlightRow;

const BOARD = {
  origin: "EWR",
  destination: "LAS",
  airline: "United",
  date: DAY,
  weekday: "Wednesday",
  nonstop: true,
  min_observations: 3,
  flights: [row("UA2175", 0.58), row("UA1102", 0.53)],
  note: "Odds come from recent flights.",
} as RouteFlightBoard;

const words = (html: string) => html.replace(/<[^>]+>/g, "");
const cardsOf = (html: string) => html.split('<div class="itin-card').slice(1);
const draw = (plan: PlanBody, listed: boolean) => {
  const out = { innerHTML: "" };
  renderResults(out, plan, listed);
  return out.innerHTML;
};

/** The one story: UA1102 is a row of the list, and no card names a nonstop. */
function expectOneStory(cards: string) {
  expect(cardsOf(cards)).toHaveLength(1);
  expect(cards).toContain("UA3514");
  expect(cards).not.toContain("UA1102");
}

/** The page's list and cards after its own script searched the filled boxes. */
async function searched(
  board: Response,
  plan: PlanBody = PLAN
): Promise<{ list: string; cards: string }> {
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
    origin: el("origin", "EWR"),
    destination: el("destination", "LAS"),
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
    url.startsWith("/api/route-flights") ? board : Response.json(plan);
  try {
    wireRoutePlanner();
    for (let i = 0; i < 200 && !els["route-results"].innerHTML.includes("UA3514"); i++) {
      await Bun.sleep(5);
    }
  } finally {
    Object.assign(g, before);
  }
  return { list: els["route-flights"].innerHTML, cards: els["route-results"].innerHTML };
}

describe("the list and the plan tell one story about the nonstops", () => {
  test("in the page the server draws", () => {
    const page = renderToStaticMarkup(
      createElement(RoutePlannerPage, {
        site: SITES.united,
        search: {
          origin: { value: "EWR", name: "Newark" },
          destination: { value: "LAS", name: "Las Vegas" },
          date: DAY,
          board: BOARD,
          plan: PLAN,
          drawn: true,
          answered: true,
        },
      })
    );
    const at = page.indexOf('id="route-results"');
    expect(page.slice(0, at)).toContain("UA1102");
    expectOneStory(page.slice(at));
  });

  test("after a search by the page's script", async () => {
    const { list, cards } = await searched(Response.json(BOARD));
    expect(list).toContain("UA1102");
    expectOneStory(cards);
  });

  test("a list that didn't load leaves the plan its nonstop, first", async () => {
    const { cards } = await searched(new Response("", { status: 503 }));
    expect(cardsOf(cards)).toHaveLength(2);
    expect(cardsOf(cards)[0]).toContain("UA1102");
  });

  test("without a date the card stays, first, and the trips keep the nonstop's odds", async () => {
    const board = () => Response.json({ ...BOARD, date: null, weekday: null });
    const { cards } = await searched(board(), UNDATED);
    expect(cardsOf(cards)).toHaveLength(2);
    expect(cardsOf(cards)[0]).toContain("UA1102");
    const trips = { ...UNDATED, itineraries: UNDATED.itineraries?.slice(1) };
    expect(words(draw(trips, true))).toStartWith("Nonstop: ~58% Starlink · ~5.8h flying");
  });

  test("a plan of the nonstop alone draws nothing under the list, nor calls it missing", () => {
    const only = { ...PLAN, itineraries: [NONSTOP] };
    expect(draw(only, true)).toBe("");
    expect(draw({ ...only, itineraries: [] }, true)).toBe("");
    expect(cardsOf(draw(only, false))).toHaveLength(1);
  });

  test("no trip with a stop is numbered as the page's first pick", () => {
    for (const plan of [PLAN, UNDATED]) {
      for (const listed of [true, false]) expect(words(draw(plan, listed))).not.toContain("#1");
    }
  });

  test("above the trips stands how long a nonstop flies; its odds and plane are in the list", () => {
    expect(words(draw(PLAN, true))).toStartWith("Nonstop: ~5.8h flying");
    const unlisted = words(draw({ ...PLAN, itineraries: [VIA_IAD] }, false));
    expect(unlisted).toStartWith(
      "Nonstop: ~58% Starlink · ~5.8h flying · Dec 30: a Starlink plane is assigned"
    );
  });
});
