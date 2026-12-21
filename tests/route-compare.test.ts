/**
 * Route-compare + planner behavior tests against the hermetic readonly
 * snapshot at TEST_DB (see tests/helpers.ts). Asserts shapes and bounded ranges (not exact values) so they
 * survive data drift; the SFO-AUS regression guard is the load-bearing case.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, publicAirlines } from "../src/airlines/registry";
import { getSubfleetPenetration } from "../src/database/database";
import {
  type RouteCompareResult,
  carrierPrediction,
  compareRoute,
  joinSentences,
  planItinerary,
  planRoute,
  subfleetBreakdown,
  subfleetPenetration,
} from "../src/scripts/starlink-predictor";
import { createReaderFactory } from "../src/server/context";
import { airportDistanceMiles, detourBoundMiles } from "../src/utils/airport-geo";
import { addFlight, addPlane, makeSyntheticDb, openSnapshot } from "./helpers";

let db: Database;
let hubReader: ReturnType<ReturnType<typeof createReaderFactory>>;
let getReader: (code: string) => ReturnType<ReturnType<typeof createReaderFactory>>;

beforeAll(() => {
  db = openSnapshot();
  const factory = createReaderFactory(db);
  hubReader = factory("ALL");
  getReader = (code: string) => factory(code);
});
afterAll(() => db.close());

const find = (o: string, d: string, code: string): RouteCompareResult | undefined =>
  compareRoute(getReader, o, d).find((r) => r.airline === code);

// ── compareRoute ──────────────────────────────────────────────────────────────
//
// Asserts RANGES, not exact values — the test snapshot drifts as the rollout
// progresses. The hard regression target is UA SFO-AUS: the old planItinerary
// path returned ~97% (cherry-picked SFO→OMA→AUS). Mainline penetration is the
// honest answer.

describe("compareRoute", () => {
  /**
   * The set of penetration rates an airline is allowed to publish: one per
   * subfleet, nothing in between and nothing above. compareRoute must ALWAYS
   * report a member of this set — the 97% SFO-AUS bug was a routing product
   * that matched no subfleet, so membership kills that bug class outright and,
   * unlike a numeric band, cannot be overtaken by the rollout.
   */
  /**
   * The per-subfleet rates compareRouteForAirline works from, resolved the same
   * way it resolves them (override → census → 0) so the derivations below read
   * the same numbers the code under test does.
   */
  function penetrations(code: string): { key: string; pct: number }[] {
    const cfg = AIRLINES[code as keyof typeof AIRLINES];
    const pen = getSubfleetPenetration(db, cfg.code);
    return cfg.subfleets.map((sf) => ({
      key: sf.key,
      pct: subfleetPenetration(pen, sf)?.pct ?? 0,
    }));
  }

  function penetrationPcts(code: string): number[] {
    return penetrations(code).map((p) => p.pct);
  }

  /** Rates absence-based inference may credit: route-scoped subfleets (HA 717
   * interisland) only answer routes they are observed on. */
  function inferablePcts(code: string): number[] {
    const cfg = AIRLINES[code as keyof typeof AIRLINES];
    return penetrations(code)
      .filter((p) => !cfg.subfleets.find((sf) => sf.key === p.key)?.routeScoped)
      .map((p) => p.pct);
  }

  const isMember = (n: number, pcts: number[]) => pcts.some((p) => Math.abs(p - n) < 1e-9);

  /**
   * Which of the airline's subfleets are OBSERVED flying this nonstop, read
   * from the same census compareRouteForAirline reads. The verdict `kind` is a
   * function of this count, so the test derives it instead of pinning a
   * route-composition fact that a single new flight_routes row can flip.
   */
  function seenSubfleets(code: string, o: string, d: string): Set<string> {
    const cfg = AIRLINES[code as keyof typeof AIRLINES];
    const fns = getReader(code).getObservedDirectFlightNumbers([cfg.iata, cfg.icao], o, d);
    const seen = new Set<string>();
    for (const fn of fns) {
      const sf = cfg.subfleets.find((s) => s.match(fn));
      if (sf) seen.add(sf.key);
    }
    return seen;
  }

  /**
   * The ONE verdict this route's own inputs admit, re-derived from the census,
   * the penetration map and the network-reach gate rather than asserted as a
   * data fact. Deriving beats listing: an admissible-set assertion cannot
   * distinguish "unobserved and honestly no_data" from "unobserved, credited
   * with the wrong subfleet, and fell through to no_data" — which is how a
   * predictor picking the HIGHEST-penetration subfleet instead of the lowest
   * (the 97% overstatement this suite exists to catch) slipped past.
   */
  function expectedKind(code: string, o: string, d: string): RouteCompareResult["kind"] {
    const pcts = penetrations(code);
    const seen = seenSubfleets(code, o, d);
    const maxPct = Math.max(...pcts.map((p) => p.pct));
    const minSub = pcts.reduce((a, b) => (a.pct <= b.pct ? a : b));

    if (seen.size >= 2) return "observed_mixed";
    if (seen.size === 1) {
      // A high-pen-only sighting widens into a range when a <50% sibling
      // exists, because we cannot prove that sibling does NOT fly the route.
      const sf = pcts.find((p) => seen.has(p.key))!;
      const lowSibling = pcts.find((p) => p.key !== sf.key && p.pct < 0.5);
      return sf.pct === maxPct && lowSibling ? "observed_mixed" : "observed_single";
    }
    // Unobserved: the absence argument only holds when the airline flies the
    // pair on some record and exactly the high-pen subfleets are ruled out by absence.
    const flies = getReader(code).airlineFliesPair(o, d);
    return flies && maxPct >= 0.5 && minSub.pct < 0.5 ? "inferred_absent" : "no_data";
  }

  type Case = {
    o: string;
    d: string;
    code: string;
    /**
     * Structural expectations only. "census" means the verdict is derived from
     * the observed-subfleet census at assert time rather than pinned here;
     * "type_rule" and "omitted" are code-path facts, not data facts.
     */
    kind: "census" | "type_rule" | "omitted";
    pLo?: number;
    pHi?: number;
    why: string;
  };

  const CASES: Case[] = [
    // SFO-AUS: primary regression guard — the route that used to read 97% via
    // a SFO→OMA→AUS itinerary nobody books. The fixture has no airline flying
    // it nonstop, so it must answer empty, not a fleet share.
    { o: "SFO", d: "AUS", code: "UA", kind: "census", why: "never a routing product" },
    { o: "SFO", d: "AUS", code: "AS", kind: "census", why: "never a routing product" },
    { o: "SFO", d: "AUS", code: "HA", kind: "census", why: "neither endpoint in HI" },

    // SEA-SFO: both UA subfleets fly it; AS's own census decides its verdict.
    { o: "SEA", d: "SFO", code: "UA", kind: "census", why: "mainline + express both observed" },
    { o: "SEA", d: "SFO", code: "AS", kind: "census", why: "honest floor is the mainline rate" },
    { o: "SEA", d: "SFO", code: "HA", kind: "census", why: "routeTypeRule null on mainland-only" },

    // SFO-HNL: HA's type rule fires regardless of census.
    {
      o: "SFO",
      d: "HNL",
      code: "HA",
      kind: "type_rule",
      pLo: 1,
      pHi: 1,
      why: "transpacific A330/A321neo",
    },
    { o: "SFO", d: "HNL", code: "UA", kind: "census", why: "no widebody subfleet to credit" },

    // OGG-KOA: HA interisland 717
    {
      o: "OGG",
      d: "KOA",
      code: "HA",
      kind: "type_rule",
      pLo: 0,
      pHi: 0,
      why: "interisland 717, no WiFi",
    },
    { o: "OGG", d: "KOA", code: "UA", kind: "census", why: "UA does not touch OGG/KOA" },

    // ORD-LAX: UA trunk route. Second regression guard — must never read ~100%.
    { o: "ORD", d: "LAX", code: "UA", kind: "census", why: "mainline trunk, NOT ~100%" },
    { o: "ORD", d: "LAX", code: "AS", kind: "census", why: "nonstop AS has never flown" },
  ];

  test.each(CASES)("$o-$d $code ($why)", (c) => {
    const r = find(c.o, c.d, c.code);
    if (c.kind === "omitted") {
      expect(r).toBeUndefined();
      return;
    }
    // compareRoute empties a pair every airline is no_data on.
    if (c.kind === "census" && r === undefined) {
      expect(expectedKind(c.code, c.o, c.d)).toBe("no_data");
      expect(compareRoute(getReader, c.o, c.d)).toEqual([]);
      return;
    }
    expect(r).toBeDefined();

    if (c.kind === "type_rule") {
      expect(r!.kind).toBe("type_rule");
      expect(r!.reason.length).toBeGreaterThan(5);
      if (c.pLo !== undefined) expect(r!.probability).toBeGreaterThanOrEqual(c.pLo);
      if (c.pHi !== undefined) expect(r!.probability).toBeLessThanOrEqual(c.pHi);
      return;
    }

    // The verdict must be the exact one this route's own inputs produce. The
    // inputs are read at assert time, so a new flight_routes row moves the
    // expectation with the data instead of breaking the test.
    const seen = seenSubfleets(c.code, c.o, c.d);
    expect(r!.kind, `${c.code} ${c.o}-${c.d}: ${seen.size} subfleet(s) observed`).toBe(
      expectedKind(c.code, c.o, c.d)
    );

    if (r!.kind === "no_data") {
      expect(r!.probability).toBeLessThan(0);
      expect(r!.breakdown.length).toBe(0);
      return;
    }

    expect(r!.reason.length).toBeGreaterThan(5);
    const pcts = penetrationPcts(c.code);
    const ceiling = Math.max(...pcts);

    if (r!.kind === "observed_mixed") {
      expect(r!.lo).toBeDefined();
      expect(r!.hi).toBeDefined();
      expect(r!.breakdown.length).toBeGreaterThanOrEqual(2);
      // Both ends of a published range are real subfleet rates, and the low end
      // is genuinely the floor — a range whose lo has been talked upward is the
      // same overstatement the 97% bug was.
      expect(isMember(r!.lo!, pcts), `lo ${r!.lo} is not a ${c.code} subfleet rate`).toBe(true);
      expect(isMember(r!.hi!, pcts), `hi ${r!.hi} is not a ${c.code} subfleet rate`).toBe(true);
      expect(r!.lo!).toBeLessThanOrEqual(r!.hi!);
      expect(r!.lo!).toBe(Math.min(...r!.breakdown.map((b) => b.pct)));
      expect(r!.hi!).toBeLessThanOrEqual(ceiling + 1e-9);
    } else {
      // observed_single | inferred_absent: one subfleet, one honest rate.
      expect(r!.breakdown.length).toBe(1);
      expect(
        isMember(r!.probability, pcts),
        `${r!.kind} probability ${r!.probability} is not a ${c.code} subfleet rate`
      ).toBe(true);
      expect(r!.probability).toBe(r!.breakdown[0].pct);
      expect(r!.probability).toBeLessThanOrEqual(ceiling + 1e-9);
      // An unobserved nonstop may only be credited with the LOWEST rate the
      // airline has — never a high-penetration subfleet we cannot prove flies it.
      if (r!.kind === "inferred_absent")
        expect(r!.probability).toBe(Math.min(...inferablePcts(c.code)));
    }
  });

  test("HA SFO-HNL reason mentions A330/A321neo", () => {
    expect(find("SFO", "HNL", "HA")?.reason).toMatch(/A330|A321/i);
  });

  // AS on SFO-HNL: AS800-999 are AS-marketed flights on Hawaiian A330/A321neo
  // metal post-merger (verified: tails N209HA, N213HA in upcoming_flights for
  // AS8xx). When the fixture has those routes cached, AS should map to the
  // hawaiian_metal subfleet at ~100%, NOT mainline 0%.
  test("AS SFO-HNL: maps to hawaiian_metal subfleet, not mainline", () => {
    const r = find("SFO", "HNL", "AS");
    if (r && r.kind !== "no_data" && r.kind !== "inferred_absent") {
      // hawaiian_metal observed: AS800-999 should resolve to ≥90%
      const ha = r.breakdown.find((b) => b.key === "hawaiian_metal");
      expect(ha).toBeDefined();
      expect(ha!.pct).toBeGreaterThanOrEqual(0.9);
    }
  });

  test("HA OGG-KOA reason mentions 717", () => {
    expect(find("OGG", "KOA", "HA")?.reason).toMatch(/717/);
  });

  test("rows sort: confident → inferred → no_data", () => {
    const rank = {
      type_rule: 2,
      observed_single: 2,
      observed_mixed: 2,
      inferred_absent: 1,
      no_data: 0,
    };
    for (const [o, d] of [
      ["SEA", "SFO"],
      ["SFO", "HNL"],
      ["SFO", "AUS"],
    ]) {
      let prev = 99;
      for (const r of compareRoute(getReader, o, d)) {
        const cur = rank[r.kind];
        expect(cur).toBeLessThanOrEqual(prev);
        prev = cur;
      }
    }
  });

  // Structural ceiling: no non-rule result may exceed that airline's
  // best-equipped subfleet rate. This single assertion would have caught
  // the 97% bug and guards every code path that feeds compareRoute.
  test("INVARIANT: probability ≤ max subfleet penetration", () => {
    const ROUTES = [
      ["SFO", "AUS"],
      ["SEA", "SFO"],
      ["SFO", "HNL"],
      ["OGG", "KOA"],
      ["ORD", "LAX"],
      ["DEN", "SAN"],
      ["SEA", "LAX"],
    ];
    const ceiling = new Map<string, number>();
    for (const cfg of publicAirlines()) {
      if (cfg.routeTypeRule) continue;
      const pen = getSubfleetPenetration(db, cfg.code);
      // Same ceiling the model uses: max over per-subfleet penetration,
      // including any penetrationOverride (e.g. AS800-999 on HA metal).
      const pcts = cfg.subfleets.map((sf) => sf.penetrationOverride ?? pen.get(sf.key)?.pct ?? 0);
      ceiling.set(cfg.code, Math.max(0, ...pcts));
    }
    for (const [o, d] of ROUTES) {
      for (const r of compareRoute(getReader, o, d)) {
        if (r.kind === "type_rule" || r.kind === "no_data") continue;
        const ceil = ceiling.get(r.airline);
        expect(ceil).toBeDefined();
        expect(r.hi ?? r.probability).toBeLessThanOrEqual(ceil! + 1e-6);
      }
    }
  });

  test("nonexistent airports → empty", () => {
    expect(compareRoute(getReader, "ZZZ", "YYY")).toEqual([]);
  });

  // OO/SKW prefix collision regression: SkyWest (OO) operates for Alaska,
  // Delta, and American — not just United. The flight_routes glob must NOT
  // attribute OO-prefixed rows to UA Express. Pre-fix, BOI-SEA showed UA at
  // 65% (phantom — UA doesn't fly it).
  test.each([
    ["SEA", "PDX"],
    ["BOI", "SEA"],
  ])("OO collision guard: UA on %s-%s is not observed_*", (o, d) => {
    const r = find(o, d, "UA");
    expect(["no_data", "inferred_absent", undefined]).toContain(r?.kind);
  });

  // SEA-ANC overstatement regression: AS flies it on ~10x daily mainline 737
  // (0% Starlink, structurally invisible) plus ~1x Horizon E175 (100%, the
  // only observable). Pre-fix, observed_single said "AS 100%". Now: when ONLY
  // the high-pen subfleet is seen and a <50% sibling exists, render a range.
  test("low-pen-sibling guard: never observed_single ≥50% when a <50% sibling exists", () => {
    for (const [o, d] of [
      ["SEA", "ANC"],
      ["DEN", "SAN"],
      ["SEA", "LAX"],
      ["SFO", "HNL"],
      ["PDX", "SFO"],
    ]) {
      for (const code of ["AS", "UA"]) {
        const r = find(o, d, code);
        if (r?.kind === "observed_single") {
          // Single is only allowed for the LOW-pen subfleet (no overstatement risk).
          expect(r.probability).toBeLessThan(0.5);
        }
      }
    }
  });

  test("symmetry: every non-routeTypeRule carrier appears on every real route", () => {
    // The bug this guards: AS shows on SFO-HNL but UA doesn't, despite both
    // flying it. Now every carrier without a routeTypeRule renders as one of
    // observed_*/inferred_absent/no_data — never silently absent.
    for (const [o, d] of [
      ["SFO", "HNL"],
      ["SEA", "SFO"],
      ["ORD", "LAX"],
    ]) {
      const codes = compareRoute(getReader, o, d).map((r) => r.airline);
      expect(codes).toContain("UA");
      expect(codes).toContain("AS");
    }
  });

  test("no_data rows sort after everything", () => {
    const r = compareRoute(getReader, "SFO", "HNL");
    const noDataIdx = r.findIndex((x) => x.kind === "no_data");
    if (noDataIdx >= 0) {
      for (let i = noDataIdx; i < r.length; i++) {
        expect(r[i].kind).toBe("no_data");
      }
    }
  });
});

// ── compareRoute: a pair the airline does not fly (synthetic) ─────────────────
// United reaches BZN (express, from DEN) and LHR (mainline, from EWR) but has
// no BZN-LHR nonstop. Touching both airports once let the unobserved-nonstop
// inference price that pair at the mainline share (live: 36.9%, Alaska 14.8%).

describe("compareRoute on a pair the airline does not fly nonstop", () => {
  let sdb: Database;
  let ua: (o: string, d: string) => RouteCompareResult | undefined;

  beforeAll(() => {
    sdb = makeSyntheticDb();
    // A fleet with one well-equipped and one poorly-equipped subfleet, so
    // the inference's penetration gates pass and only the pair gate decides.
    const fleet = sdb.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, airline)
       VALUES (?, ?, 'test', 1, 1, ?, 'UA')`
    );
    for (let i = 0; i < 10; i++) {
      fleet.run(`N${100 + i}SK`, "Embraer ERJ-175", "express");
      fleet.run(`N${200 + i}UA`, "Boeing 737-900", "mainline");
    }
    for (let i = 0; i < 8; i++) addPlane(sdb, `N${100 + i}SK`, "Starlink");
    addPlane(sdb, "N200UA", "Starlink");
    addFlight(sdb, "N100SK", "UA5001", "DEN", 1, { arrivalAirport: "BZN" });
    addFlight(sdb, "N200UA", "UA14", "EWR", 1, { arrivalAirport: "LHR" });
    const factory = createReaderFactory(sdb);
    ua = (o, d) => compareRoute(factory, o, d).find((r) => r.airline === "UA");
  });
  afterAll(() => sdb.close());

  test("premise: United serves both airports and the inference's fleet gates pass", () => {
    const reader = createReaderFactory(sdb)("UA");
    expect(reader.airlineServesAirports(["UA", "UAL"], "BZN", "LHR")).toBe(true);
    const pcts = subfleetBreakdown(AIRLINES.UA, reader).map((p) => p.pct);
    expect(Math.max(...pcts)).toBeGreaterThanOrEqual(0.5);
    expect(Math.min(...pcts)).toBeLessThan(0.5);
  });

  test("no nonstop on record: no guessed odds, either direction", () => {
    for (const [o, d] of [
      ["BZN", "LHR"],
      ["LHR", "BZN"],
    ]) {
      const r = ua(o, d);
      // Every airline is no_data, so the whole answer is the empty state.
      expect(r?.kind ?? "no_data").toBe("no_data");
      expect(r?.probability ?? -1).toBeLessThan(0);
    }
  });

  // A nonstop no Starlink plane flies (a widebody route) is still answered:
  // each source of a nonstop gets the inferred figure. Mutates sdb, so last.
  test("a nonstop only the assignment log holds gets the inferred figure", () => {
    sdb
      .query(
        `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', 'UA837', '2026-05-01', 'SFO', 'NRT', 'N2140U', 1, 2, 1, 1)`
      )
      .run();
    addFlight(sdb, "N201UA", "UA15", "EWR", 1, { arrivalAirport: "SFO" });
    // Asked the other way round from the log's leg: the pair is undirected.
    const r = ua("NRT", "SFO");
    expect(r?.kind).toBe("inferred_absent");
    expect(r?.probability).toBe(0.1);
  });

  test("a nonstop only the ADS-B sweep placed gets the inferred figure", () => {
    addFlight(sdb, "N203UA", "UA17", "EWR", 1, { arrivalAirport: "EZE" });
    addFlight(sdb, "N204UA", "UA18", "DEN", 1, { arrivalAirport: "IAH" });
    expect(ua("EZE", "IAH")?.kind ?? "no_data").toBe("no_data");
    sdb
      .query(
        `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination)
         VALUES ('UA819', 'N2331U', 1, 2, 'IAH', 'EZE')`
      )
      .run();
    expect(ua("EZE", "IAH")?.kind).toBe("inferred_absent");
  });

  test("a domestic nonstop only BTS's census holds gets the inferred figure", () => {
    addFlight(sdb, "N202UA", "UA16", "EWR", 1, { arrivalAirport: "HDN" });
    expect(ua("DEN", "HDN")?.kind ?? "no_data").toBe("no_data");
    sdb
      .query(
        "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-02', 'HDN', 'DEN', 40)"
      )
      .run();
    expect(ua("DEN", "HDN")?.kind).toBe("inferred_absent");
  });
});

// ── planItinerary ─────────────────────────────────────────────────────────────

describe("planItinerary", () => {
  const CASES: Array<[string, string, number, string]> = [
    ["SEA", "LAX", 1, "direct AS route"],
    ["HNL", "LAX", 1, "direct HA route"],
    ["ZZZ", "YYY", 0, "nonexistent → empty"],
  ];
  // SEA→BOI is a 400 mi hop whose only Starlink path in the snapshot
  // backtracks through SFO, so the detour gate is right to return nothing —
  // it stays in the invariant sweep but has no meaningful count to assert.
  const PAIRS = [...CASES.map(([o, d]) => [o, d]), ["SEA", "BOI"]];

  test.each(CASES)("%s → %s: ≥%d itineraries", (o, d, minN) => {
    const its = planItinerary(hubReader, o, d, { maxItineraries: 5 });
    expect(its.length).toBeGreaterThanOrEqual(minN);
  });

  test("no itinerary exceeds the geographic detour bound", () => {
    for (const [o, d] of PAIRS) {
      const direct = airportDistanceMiles(o, d);
      if (direct === null) continue;
      for (const it of planItinerary(hubReader, o, d, { maxItineraries: 10 })) {
        let path = 0;
        for (const leg of it.legs) {
          const [a, b] = leg.route.split("-");
          path += airportDistanceMiles(a, b) ?? 0;
        }
        // +1 mi absorbs float noise; the bound is what matters.
        expect(path).toBeLessThanOrEqual(detourBoundMiles(direct) + 1);
      }
    }
  });

  test("itinerary shape: legs, joint probability, totals", () => {
    const its = planItinerary(hubReader, "SEA", "LAX", { maxItineraries: 3 });
    for (const it of its) {
      expect(it.legs.length).toBeGreaterThan(0);
      expect(it.joint_probability).toBeGreaterThanOrEqual(0);
      expect(it.joint_probability).toBeLessThanOrEqual(1);
      expect(it.at_least_one_probability).toBeGreaterThanOrEqual(it.joint_probability);
      for (const leg of it.legs) {
        expect(leg.route).toMatch(/^[A-Z]{3}-[A-Z]{3}$/);
        expect(leg.probability).toBeGreaterThanOrEqual(0);
        expect(leg.probability).toBeLessThanOrEqual(1);
      }
    }
  });

  test("maxStops is respected", () => {
    for (const maxStops of [0, 1, 2]) {
      const its = planItinerary(hubReader, "SEA", "LAX", { maxStops, maxItineraries: 10 });
      for (const it of its) {
        expect(it.legs.length).toBeLessThanOrEqual(maxStops + 1);
      }
    }
  });

  test("origin == destination returns empty", () => {
    expect(planItinerary(hubReader, "SEA", "SEA")).toEqual([]);
    expect(planItinerary(hubReader, "sea", "SEA")).toEqual([]);
  });
});

// ── planItinerary detour + census gates (synthetic, deterministic) ────────────
// Real airports (the static coord table drives the geometry) with
// `minLegProbability: 0` so the probability model can't hide an edge.

describe("planItinerary geographic gates", () => {
  let sdb: Database;
  let reader: ReturnType<typeof getReader>;
  // Every synthetic leg lasts 3h (addFlight), so a 3h OGG→SFO "direct" would
  // put the on-the-way LAX partial over the time budget; these tests isolate
  // the geographic and census gates.
  const NO_PROB = { maxItineraries: 10, minLegProbability: 0, enforceTimeBudget: false } as const;
  const vias = (o: string, d: string) =>
    planItinerary(reader, o, d, NO_PROB).map((it) => it.via.join(","));

  beforeAll(() => {
    sdb = makeSyntheticDb();
    let n = 5000;
    const edge = (dep: string, arr: string) =>
      addFlight(sdb, `N${n}X`, `UA${n++}`, dep, 1, { arrivalAirport: arr });
    // Direct OGG→SFO, plus two Starlink-flown detours that must never be
    // offered for OGG→SFO: OGG→ORD→SFO (2.6x) and a SAT→SFO leg the partial
    // fallback would otherwise pair with a fabricated OGG→SAT positioning hop.
    edge("OGG", "SFO");
    edge("OGG", "ORD");
    edge("ORD", "SFO");
    edge("SAT", "SFO");
    // LAX is genuinely on the way OGG→SFO (1.12x); its Starlink LAX→SFO leg
    // is the one partial the gates should keep.
    edge("LAX", "SFO");
    reader = createReaderFactory(sdb)("UA");
  });
  afterAll(() => sdb.close());

  test("direct survives; the ORD backtrack and the fabricated SAT hop do not", () => {
    const v = vias("OGG", "SFO");
    expect(v).toContain("");
    expect(v).not.toContain("ORD");
    expect(v).not.toContain("SAT");
  });

  test("an on-the-way partial survives while no census exists to refute it", () => {
    // bts_monthly_routes is empty → getServedRoutePairs() is null → the
    // route-existence gate fails OPEN and keeps the geographically-valid LAX option.
    expect(reader.getServedRoutePairs()).toBeNull();
    expect(vias("OGG", "SFO")).toContain("LAX");
  });

  test("the census never applies to a scope that is not exactly UA", () => {
    // bts_monthly_routes is UA-marketed; using it to judge an AS/HA/hub
    // positioning leg would reject every route United does not fly.
    expect(createReaderFactory(sdb)("ALL").getServedRoutePairs()).toBeNull();
  });

  test("an origin outside the coordinate table is offered no connection", () => {
    // QQQ has no coordinates, so no connection from it can be held to the
    // detour bound. This once asserted the opposite (the gate failed open and
    // paired every Starlink leg into SFO with a made-up QQQ positioning hop);
    // its nonstops are what stays, in tests/planner-unplaced-hub.test.ts.
    expect(vias("QQQ", "SFO")).toEqual([]);
    expect(planRoute(reader, "QQQ", "SFO", NO_PROB).empty).toEqual({
      kind: "unplaced_airport",
      airports: ["QQQ"],
    });
  });

  // Mutates the census, so it must stay LAST in this describe.
  test("the census rejects a positioning leg on a route United never flies", () => {
    const ins = sdb.query(
      "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-05', ?, ?, 1)"
    );
    // A non-empty census that omits OGG-LAX proves the positioning leg is
    // fabricated; adding it brings the option back.
    // Premise first: without the LAX partial present to begin with, the
    // .not.toContain below would pass for the wrong reason (planItinerary
    // suppresses ALL partials once the direct leg scores high enough, so a
    // shifted prior could silently empty this test out).
    expect(vias("OGG", "SFO"), "no LAX partial to reject — premise gone").toContain("LAX");
    ins.run("SFO", "LAX");
    expect(vias("OGG", "SFO")).not.toContain("LAX");
    ins.run("OGG", "LAX");
    expect(vias("OGG", "SFO")).toContain("LAX");
  });
});

// ── carrierPrediction (registry answers for model-less carriers) ─────────────

describe("carrierPrediction", () => {
  function asReaderWithMainline(tails: number) {
    const sdb = makeSyntheticDb();
    const insert = sdb.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, airline)
       VALUES (?, 'Boeing 737-900', 'test', 1, 1, 'mainline', 'AS')`
    );
    for (let i = 0; i < tails; i++) insert.run(`N${100 + i}AS`);
    return { sdb, reader: createReaderFactory(sdb)("AS") };
  }

  test("penetration floor: below MIN total → no_model, at floor → penetration", () => {
    const small = asReaderWithMainline(4);
    expect(carrierPrediction(AIRLINES.AS, small.reader, "AS1").kind).toBe("no_model");
    small.sdb.close();

    const enough = asReaderWithMainline(5);
    const answer = carrierPrediction(AIRLINES.AS, enough.reader, "AS1");
    if (answer.kind !== "penetration") throw new Error(`expected penetration, got ${answer.kind}`);
    expect(answer.pen.synthetic).toBe(false);
    if (!answer.pen.synthetic) {
      expect(answer.pen.total).toBe(5);
      expect(answer.pen.equipped).toBe(0);
    }
    enough.sdb.close();
  });

  test("mismatched reader scope fails closed to no_model (never another roster's counts)", () => {
    const answer = carrierPrediction(AIRLINES.AS, getReader("HA"), "AS1");
    expect(answer.kind).toBe("no_model");
  });

  test("split-phase carriers return type_split, never a blended number", () => {
    for (const [cfg, confirmedFamily, otherFamily] of [
      [AIRLINES.HA, "A330", "B717"],
      [AIRLINES.QR, "B777", "B787-9"],
    ] as const) {
      const answer = carrierPrediction(cfg, getReader(cfg.code), `${cfg.iata}50`);
      if (answer.kind !== "type_split") throw new Error(`${cfg.code}: expected type_split`);
      const phases = answer.groups.map((g) => g.phase);
      expect(phases).toContain("confirmed");
      expect(phases.some((p) => p === "negative" || p === "rolling")).toBe(true);
      const families = answer.groups.flatMap((g) => g.families);
      expect(families).toContain(confirmedFamily);
      expect(families).toContain(otherFamily);
    }
  });

  test("override subfleets resolve synthetic — counts are not even present", () => {
    const sf = AIRLINES.AS.subfleets.find((s) => s.key === "hawaiian_metal");
    if (!sf) throw new Error("hawaiian_metal subfleet missing");
    const pen = subfleetPenetration(new Map(), sf);
    if (!pen?.synthetic) throw new Error("expected synthetic penetration");
    expect(pen.pct).toBe(1);
    expect("equipped" in pen).toBe(false);
    expect("total" in pen).toBe(false);
  });
});

describe("joinSentences", () => {
  test("exactly one terminal period whether the fragment has one or not", () => {
    expect(joinSentences("No trailing period", "Already has one.")).toBe(
      "No trailing period. Already has one."
    );
    expect(joinSentences("Ends with bang!", null, "", "last")).toBe("Ends with bang! last.");
  });
});
