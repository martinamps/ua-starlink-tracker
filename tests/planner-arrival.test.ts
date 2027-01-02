/**
 * A search named in the planner's address (/route-planner?origin=&destination=)
 * is answered in the page itself: the boxes filled, each airport's name under
 * its box, the nonstop board and the plan drawn on the server from the same
 * answers /api/route-flights and /api/plan-route give. The page's script then
 * leaves that answer alone and brings it into view where it starts below the
 * fold. Pairs are picked from the snapshot, so the tests follow the data.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import type { RouteFlightBoard } from "../src/api/route-flights";
import { renderRouteFlights } from "../src/client/route-flights";
import { wireRoutePlanner } from "../src/client/route-planner";
import { createReaderFactory } from "../src/database/reader";
import {
  compareRouteForAirline,
  pairSubfleets,
  subfleetBreakdown,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { airportPlaceName } from "../src/utils/airport-names";
import { NAMES_BEYOND_TABLE } from "../src/utils/airport-other-names";
import { resolveAirport } from "../src/utils/airport-search";
import { airportTimezone } from "../src/utils/airport-tz";
import { bodyOf, elementAttrs, jsonOf, openSnapshot, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

type Pair = { origin: string; destination: string };
type Plan = { itineraries: { via: string[] }[]; message?: string };

/** The inner markup of the element carrying `id`, up to the next marker. */
function between(html: string, id: string, next: string): string {
  const start = html.indexOf(`id="${id}"`);
  if (start < 0) throw new Error(`no element with id="${id}"`);
  const open = html.indexOf(">", start) + 1;
  const end = html.indexOf(next, open);
  if (end < 0) throw new Error(`no "${next}" after id="${id}"`);
  return html.slice(open, end);
}
const boardOf = (html: string) => between(html, "route-flights", '<div id="route-results"');
const resultsOf = (html: string) => between(html, "route-results", "How it works");
const hintOf = (html: string, id: string) => readableText(between(html, `${id}-hint`, "</p>"));
/** The "How it works" panel's text, without React's text-node markers. */
const howOf = (html: string) =>
  readableText(between(html, "route-results", "Popular")).replaceAll("<!-- -->", "");
const query = (p: Pair, extra = "") =>
  `origin=${p.origin}&destination=${p.destination}${extra ? `&${extra}` : ""}`;

describe("a search named in the planner's address", () => {
  let app: ReturnType<typeof createApp>;
  let db: ReturnType<typeof openSnapshot>;
  let uaPairs: Pair[];
  beforeAll(() => {
    db = openSnapshot();
    app = createApp(db);
    uaPairs = db
      .query(
        "SELECT DISTINCT departure_airport AS origin, arrival_airport AS destination FROM upcoming_flights WHERE airline = 'UA' UNION SELECT DISTINCT origin, destination FROM flight_routes WHERE flight_number LIKE 'UA%'"
      )
      .all() as Pair[];
  });
  const page = async (path: string, host = UA) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status, path).toBe(200);
    return text;
  };
  /** The first pair whose API answer passes `want`. */
  async function pairWhere<T>(
    api: string,
    host: string,
    pairs: Pair[],
    want: (body: T) => boolean
  ): Promise<{ pair: Pair; body: T }> {
    for (const pair of pairs) {
      const json = (await jsonOf(app, `${api}?${query(pair)}`, host)) as T;
      if (want(json)) return { pair, body: json };
    }
    throw new Error(`the snapshot holds no pair for ${api}`);
  }

  test("the plan is drawn in the page, card for card with /api/plan-route", async () => {
    const { pair, body } = await pairWhere<Plan>("/api/plan-route", UA, uaPairs, (b) =>
      (b.itineraries ?? []).some((it) => it.via.length > 0)
    );
    const html = await page(`/route-planner?${query(pair)}`);
    const cards = resultsOf(html).match(/class="itin-card /g) ?? [];
    // The list above speaks for the nonstops, where there is one.
    const listed = boardOf(html).includes('<tr class="align-top">');
    expect(cards.length).toBe(body.itineraries.filter((it) => it.via.length > 0 || !listed).length);
    expect(elementAttrs(html, "route-form")["data-drawn"]).toBe("");
    expect(elementAttrs(html, "origin").value).toBe(pair.origin);
    expect(elementAttrs(html, "destination").value).toBe(pair.destination);
  });

  test("with a date, a nonstop is a row of the board above and no card", async () => {
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const dated = (p: Pair) => query(p, `date=${day}`);
    let seen = 0;
    for (const pair of uaPairs) {
      const body = (await jsonOf(app, `/api/plan-route?${dated(pair)}`, UA)) as Plan;
      if (!body.itineraries.some((it) => it.via.length === 0)) continue;
      const html = await page(`/route-planner?${dated(pair)}`);
      if (!boardOf(html).includes('<tr class="align-top">')) continue;
      const cards = resultsOf(html).match(/class="itin-card /g) ?? [];
      expect(cards.length).toBe(body.itineraries.filter((it) => it.via.length > 0).length);
      if (++seen === 3) break;
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("the nonstop board is drawn row for row with /api/route-flights, cards left to fetch", async () => {
    const { pair, body } = await pairWhere<RouteFlightBoard>(
      "/api/route-flights",
      UA,
      uaPairs,
      (b) => (b.flights?.length ?? 0) > 0
    );
    const board = boardOf(await page(`/route-planner?${query(pair)}`));
    expect((board.match(/<tr class="align-top">/g) ?? []).length).toBe(body.flights.length);
    for (const f of body.flights) expect(board).toContain(`>${f.flight_number}</a>`);
    expect(readableText(board)).toContain(
      `data-history-src="/api/route-flights?${query(pair, "history=1")}"`
    );
    expect(board).not.toContain("js-odds-card");
  });

  test("each filled box carries its airport's name, as after a choice by hand", async () => {
    const pair = uaPairs.find(
      (p) =>
        resolveAirport(p.origin).kind === "code" && resolveAirport(p.destination).kind === "code"
    ) as Pair;
    const html = await page(`/route-planner?${query(pair)}`);
    for (const [id, code] of [
      ["origin", pair.origin],
      ["destination", pair.destination],
    ]) {
      const r = resolveAirport(code);
      const name = r.kind === "code" ? r.name : null;
      expect(name, code).toBeTruthy();
      expect(hintOf(html, id), code).toBe(name as string);
    }
  });

  test("a code the names table lacks gets its own name or none, never another airport's", async () => {
    // Read as typed text, AZO (Kalamazoo) found "Santa Maria, Azores", YAK
    // (Yakutat) "Yakima" and BUS "Houston Bush Intercontinental".
    const held = uaPairs.find((p) => airportPlaceName(p.destination)) as Pair;
    for (const code of ["AZO", "YAK", "BUS"]) {
      expect(airportPlaceName(code), code).toBeNull();
      expect(resolveAirport(code), code).toMatchObject({ kind: "code" });
      for (const path of [
        `/route-planner?origin=${code}`,
        `/route-planner?origin=${code}&destination=${held.destination}`,
        `/route-planner?origin=${held.destination}&destination=${code}`,
      ]) {
        const html = await page(path);
        const id = path.includes(`origin=${code}`) ? "origin" : "destination";
        expect(elementAttrs(html, id).value, path).toBe(code);
        expect(hintOf(html, id), path).toBe(NAMES_BEYOND_TABLE[code] ?? "");
      }
    }
    // Every airport on record that the names table lacks, and one it holds.
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let unnamed = 0;
    for (const a of letters) {
      for (const b of letters) {
        for (const c of letters) {
          const code = `${a}${b}${c}`;
          if (!airportTimezone(code) || airportPlaceName(code)) continue;
          // Only those whose letters, read as text, find one other airport.
          const asText = resolveAirport(code);
          if (asText.kind !== "code" || !asText.name) continue;
          const html = await page(`/route-planner?origin=${code}`);
          if (elementAttrs(html, "origin").value !== code) continue;
          unnamed++;
          expect(hintOf(html, "origin"), code).toBe(NAMES_BEYOND_TABLE[code] ?? "");
        }
      }
    }
    expect(unnamed).toBeGreaterThan(0);
    const html = await page(`/route-planner?origin=${held.destination}`);
    expect(hintOf(html, "origin")).toBe(airportPlaceName(held.destination) as string);
  });

  test("the page plans from the two airports and the date alone: max_stops and stray keys change nothing", async () => {
    // A pair the setting would change, so the test can tell: the API, which
    // takes max_stops, answers it differently with none allowed.
    let pair: Pair | undefined;
    for (const p of uaPairs) {
      const [plain, nonstopOnly] = await Promise.all(
        ["", "&max_stops=0"].map((extra) =>
          bodyOf(app, `/api/plan-route?${query(p)}${extra}`, UA).then((r) => r.text)
        )
      );
      if (plain !== nonstopOnly) {
        pair = p;
        break;
      }
    }
    if (!pair) throw new Error("the snapshot holds no pair that max_stops changes");
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const strays = [
      "max_stops=abc",
      "max_stops=NaN",
      "max_stops=-5",
      "max_stops=0",
      "max_stops=1",
      "max_stops=3",
      "max_stops=99",
      "max_stops=1e9",
      "max_stops=",
      "max_stops=0&max_stops=3",
      "maxStops=0&stops=0",
      "history=1",
      "limit=1&min_probability=0.99&airline=AS&scope=ALL",
      "foo=bar",
    ];
    for (const { host, base } of [
      { host: UA, base: query(pair) },
      { host: UA, base: query(pair, `date=${day}`) },
      { host: UA, base: `origin=${pair.origin}` },
      { host: UA, base: "" },
      { host: AS, base: "origin=SEA&destination=PDX" },
    ]) {
      const plain = await page(`/route-planner?${base}`, host);
      expect(plain).not.toContain("NaN");
      for (const stray of strays) {
        const path = `/route-planner?${base}${base ? "&" : ""}${stray}`;
        expect(await page(path, host), path).toBe(plain);
        // Ahead of the airports too: the keys are read by name, not by place.
        const ahead = `/route-planner?${stray}${base ? "&" : ""}${base}`;
        expect(await page(ahead, host), ahead).toBe(plain);
      }
    }
  });

  test("a date with spaces round it plans as the date the board shows", async () => {
    const pair = uaPairs[0];
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    expect(await page(`/route-planner?${query(pair, `date=%20${day}%20`)}`)).toBe(
      await page(`/route-planner?${query(pair, `date=${day}`)}`)
    );
  });

  test("lower case and a K spelling are answered as the airport's own code", async () => {
    const pair = uaPairs[0];
    const html = await page(
      `/route-planner?origin=${pair.origin.toLowerCase()}&destination=K${pair.destination}`
    );
    expect(elementAttrs(html, "origin").value).toBe(pair.origin);
    expect(elementAttrs(html, "destination").value).toBe(pair.destination);
    expect(html).toBe(await page(`/route-planner?${query(pair)}`));
  });

  test("a date in the address fills the date box, and a bad one is dropped", async () => {
    const pair = uaPairs[0];
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    expect(
      elementAttrs(await page(`/route-planner?${query(pair, `date=${day}`)}`), "travel-date").value
    ).toBe(day);
    const bad = elementAttrs(
      await page(`/route-planner?${query(pair, "date=2020-13-45")}`),
      "travel-date"
    );
    expect(bad.value).toBeUndefined();
  });

  test("only a whole search is answered: one airport fills its box, the bare planner and the hub are as they were", async () => {
    const bare = await page("/route-planner");
    expect(boardOf(bare)).toBe("</section>");
    expect(resultsOf(bare)).not.toContain("itin-card");
    expect(elementAttrs(bare, "route-form")["data-drawn"]).toBeUndefined();
    expect(elementAttrs(bare, "origin").value).toBeUndefined();
    expect(hintOf(bare, "origin")).toBe("");
    // The hub has no planner: it sends the address to what answers it there.
    expect((await bodyOf(app, "/route-planner", HUB)).status).toBe(301);
    expect((await bodyOf(app, "/route-planner?origin=SFO&destination=EWR", HUB)).status).toBe(302);

    const html = await page("/route-planner?origin=DEN");
    expect(elementAttrs(html, "origin").value).toBe("DEN");
    expect(hintOf(html, "origin")).toBe("Denver");
    expect(elementAttrs(html, "destination").value).toBeUndefined();
    expect(elementAttrs(html, "route-form")["data-drawn"]).toBeUndefined();
    expect(resultsOf(html)).not.toContain("<p");
  });

  test("an airport not on record gets the plan address's own words, and the script may still resolve it", async () => {
    const json = await jsonOf(app, "/api/plan-route?origin=NYC&destination=DEN", UA);
    const html = await page("/route-planner?origin=NYC&destination=DEN");
    expect(readableText(resultsOf(html))).toContain((json as Plan).message as string);
    expect(elementAttrs(html, "route-form")["data-drawn"]).toBeUndefined();
    expect(elementAttrs(html, "origin").value).toBe("NYC");
    expect(hintOf(html, "origin")).toBe("");
    expect(hintOf(html, "destination")).toBe("Denver");
  });

  test("the same airport twice says so", async () => {
    const html = await page("/route-planner?origin=DEN&destination=KDEN");
    expect(resultsOf(html)).toContain("Enter two different airports.");
    expect(resultsOf(html)).not.toContain("itin-card");
    expect(elementAttrs(html, "route-form")["data-drawn"]).toBe("");
  });

  describe("an airline with no flight-history model", () => {
    const cfg = AIRLINES.AS;
    let asPairs: Pair[];
    beforeAll(() => {
      asPairs = db
        .query(
          "SELECT DISTINCT departure_airport AS origin, arrival_airport AS destination FROM upcoming_flights WHERE airline = 'AS'"
        )
        .all() as Pair[];
    });

    test("its one-line plan is drawn too", async () => {
      const { pair, body } = await pairWhere<Plan>("/api/plan-route", AS, asPairs, (b) =>
        Boolean(b.message)
      );
      const html = await page(`/route-planner?${query(pair)}`, AS);
      expect(readableText(html)).toContain(body.message as string);
      expect(elementAttrs(html, "route-form")["data-drawn"]).toBe("");
    });

    test("How it works says what the odds are made of: the aircraft type and a flight's own departures, no history model", async () => {
      expect(cfg.flightHistoryModel).toBe(false);
      // The rule, read from the answers themselves: every row's odds are its
      // subfleet's share of aircraft with Starlink, and none rests on history.
      const shares = subfleetBreakdown(cfg, createReaderFactory(db)(cfg.code)).map((s) => s.pct);
      expect(shares.length).toBeGreaterThan(0);
      let rows = 0;
      for (const pair of asPairs) {
        const json = await jsonOf(app, `/api/route-flights?${query(pair)}`, AS);
        for (const f of (json as RouteFlightBoard).flights ?? []) {
          rows++;
          expect(f.basis, f.flight_number).toBe("aircraft_type");
          expect(f.history, f.flight_number).toBeNull();
          if (f.probability !== null) expect(shares, f.flight_number).toContain(f.probability);
        }
      }
      expect(rows).toBeGreaterThan(0);

      const how = howOf(await page("/route-planner", AS));
      expect(how).toContain(
        "Odds come from the aircraft type and, where we have seen enough, the flight's own recent departures."
      );
      expect(how).toContain("we show each kind's share");
      expect(how).not.toContain("has used recently");
      expect(how).not.toContain("A connection can beat");

      // United's odds do come from each flight's recent aircraft, and say so.
      const united = howOf(await page("/route-planner"));
      expect(united).toContain(
        "Odds come from which aircraft each United flight has used recently."
      );
      expect(united).not.toContain("we show each kind's share");
    });

    test("How it works says when a route shows two kinds, true of each case the code has", async () => {
      const how = howOf(await page("/route-planner", AS));
      // Two cases draw two kinds: more than one kind seen, and the
      // best-equipped kind alone seen while a kind under half equipped may fly
      // unseen. Each has its sentence.
      expect(how).toContain(
        "Where we have seen more than one kind on a route, we show each kind's share"
      );
      expect(how).toContain(
        "Where we have seen only the best-equipped kind, we also give the share of a kind less than half equipped that may fly it too."
      );
      expect(how).not.toContain("midpoint");
      expect(how).not.toContain("A route flown by more than one kind shows");

      // The rule, read from the answers: every mixed route is one of those two.
      const reader = createReaderFactory(db)(cfg.code);
      const shares = subfleetBreakdown(cfg, reader);
      const best = Math.max(...shares.map((s) => s.pct));
      for (const pair of asPairs) {
        const r = compareRouteForAirline(cfg, reader, pair.origin, pair.destination);
        const label = `${pair.origin}-${pair.destination}`;
        const { seen } = pairSubfleets(cfg, reader, pair.origin, pair.destination);
        if (r?.kind !== "observed_mixed") {
          // One kind's own share, or no figure at all.
          if (r && r.probability >= 0) {
            expect(
              shares.map((s) => s.pct),
              label
            ).toContain(r.probability);
          }
          continue;
        }
        const lo = r.lo as number;
        const hi = r.hi as number;
        expect(r.probability, label).toBe((lo + hi) / 2);
        const drawn = r.breakdown.map((b) => b.pct);
        expect(drawn, label).toContain(lo);
        expect(drawn, label).toContain(hi);
        expect(Boolean(r.oneKindSeen), label).toBe(seen.size === 1);
        if (seen.size >= 2) {
          expect(r.breakdown.map((b) => b.key).sort(), label).toEqual([...seen].sort() as string[]);
        } else {
          expect(seen.size, label).toBe(1);
          expect(hi, label).toBe(best);
          expect(lo, label).toBeLessThan(0.5);
          expect(seen.has(r.breakdown[0].key), label).toBe(true);
        }
      }
    });
  });
});

describe("the board drawn for the page", () => {
  const history = {
    weeks: [{ start: "2026-11-02", flights: 3, starlink: 1 }],
    window: { flights: 3, starlink: 1 },
    last_14_days: { flights: 3, starlink: 1 },
    recent: [{ date: "2026-11-03", tail: "N12345", type: "737-800", starlink: true }],
  };
  const board = {
    origin: "SFO",
    destination: "EWR",
    airline: "United",
    date: null,
    weekday: null,
    nonstop: true,
    min_observations: 3,
    note: "Odds come from recent flights.",
    flights: [
      {
        flight_number: "UA1",
        departure_label: null,
        aircraft_types: [],
        probability: 0.5,
        n_observations: 3,
        trend: null,
        history,
        basis: "flight_history",
        enough_history: true,
        odds_label: "50%",
        assignment: null,
        page: "/check-flight/UA1",
      },
    ],
  } as unknown as RouteFlightBoard;

  test("with a history address the cards stay out and the frame names where to fetch them", () => {
    const eager = renderRouteFlights(board);
    const lazy = renderRouteFlights(
      board,
      "",
      "/api/route-flights?origin=SFO&destination=EWR&history=1"
    );
    expect(eager).toContain("js-odds-card");
    expect(eager).not.toContain("data-history-src");
    expect(lazy).not.toContain("js-odds-card");
    expect(lazy).toContain("js-odds-trigger");
    expect(lazy).toContain(
      'data-history-src="/api/route-flights?origin=SFO&amp;destination=EWR&amp;history=1"'
    );
  });
});

/**
 * The page's script on arrival, against a stand-in for the few DOM calls it
 * makes; the browser walk in the pull request holds the real one.
 */
describe("the planner's script on a page the server drew", () => {
  async function arrive(opts: { drawn: boolean; answerTop: number; search?: string }) {
    const scrolled: string[] = [];
    const fetched: string[] = [];
    const el = (id: string, more: Record<string, unknown> = {}) => ({
      id,
      dataset: {} as Record<string, string>,
      value: "",
      defaultValue: "",
      innerHTML: "",
      childElementCount: 0,
      addEventListener() {},
      focus() {},
      getBoundingClientRect: () => ({ top: opts.answerTop }),
      scrollIntoView: () => scrolled.push(id),
      ...more,
    });
    const filled = opts.drawn || Boolean(opts.search);
    const els: Record<string, ReturnType<typeof el>> = {
      "route-form": el("route-form", { dataset: opts.drawn ? { drawn: "" } : {} }),
      "route-results": el("route-results", { childElementCount: opts.drawn ? 2 : 0 }),
      "route-flights": el("route-flights"),
      // What a reload restores: text typed after the search.
      origin: el("origin", {
        value: filled ? "typed later" : "",
        defaultValue: filled ? "SFO" : "",
      }),
      destination: el("destination", {
        value: filled ? "EWR" : "",
        defaultValue: filled ? "EWR" : "",
      }),
      "travel-date": el("travel-date"),
    };
    const g = globalThis as Record<string, unknown>;
    const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
    g.document = { getElementById: (id: string) => els[id] ?? null };
    g.window = {
      location: { search: opts.search ?? "" },
      innerHeight: 844,
      matchMedia: () => ({ matches: false }),
    };
    g.history = { replaceState() {} };
    g.fetch = (url: string) => {
      fetched.push(url);
      return new Promise(() => {});
    };
    try {
      wireRoutePlanner();
      // The script's own search runs on past this call.
      await Bun.sleep(5);
    } finally {
      Object.assign(g, before);
    }
    return { scrolled, fetched, els };
  }

  test("it asks for nothing again, and the boxes say what the answer is for", async () => {
    const { fetched, els } = await arrive({ drawn: true, answerTop: 100 });
    expect(fetched).toEqual([]);
    expect(els.origin.value).toBe("SFO");
    // An address the server did not settle is still searched by the script.
    const open = await arrive({
      drawn: false,
      answerTop: 100,
      search: "?origin=SFO&destination=EWR",
    });
    expect(open.fetched.length).toBe(2);
  });

  test("an answer that starts below the fold is brought into view, and nothing else moves", async () => {
    expect((await arrive({ drawn: true, answerTop: 747 })).scrolled).toEqual(["route-results"]);
    expect((await arrive({ drawn: true, answerTop: 553 })).scrolled).toEqual([]);
    const bare = await arrive({ drawn: false, answerTop: 747 });
    expect(bare.scrolled).toEqual([]);
    expect(bare.fetched).toEqual([]);
  });
});
