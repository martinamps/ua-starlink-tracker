/**
 * Class-4 vocabulary pinning: every per-airline vocabulary (subfleet keys,
 * aircraft families, tail patterns, type→wifi tables, verification sources,
 * social-image naming) must derive from the registry, and the snapshot's
 * real-world strings must resolve through it. Shapes over values — the test
 * is parameterized over whatever the snapshot contains, so data drift can't
 * break it; only vocabulary drift can.
 */

import { describe, expect, test } from "bun:test";
import { AIRCRAFT_FAMILY_KEYS } from "../src/airlines/aircraft-families";
import { getContent } from "../src/airlines/content";
import { content as hubContent } from "../src/airlines/content/hub";
import { detectAirline } from "../src/airlines/flight-number";
import {
  AIRLINES,
  HUB_BRAND,
  SUBFLEET_KEYS,
  SUBFLEET_KEY_LIST,
  VERIFICATION_SOURCES,
  enabledAirlines,
  hubLookupAirlines,
  operatorIatas,
  verifierSourceTag,
} from "../src/airlines/registry";
import { VALID_SCOPES } from "../src/api/mcp-server";
import {
  computeWifiConsensus,
  getRecentInstalls,
  isBulkGid,
  logVerification,
  reconcileConsensus,
} from "../src/database/database";
import { normalizeAircraftType, normalizeFleet, normalizeOpCarrier } from "../src/observability";
import { callsignMatchesAssignment } from "../src/scripts/adsb-sweep";
import { AIRCRAFT_SPECS } from "../src/utils/aircraft-specs";
import { addFleet, makeSyntheticDb, openSnapshot } from "./helpers";

const airlineCodes = Object.keys(AIRLINES);

// ── snapshot vocabulary: every real aircraft_type resolves end-to-end ───────

const snap = openSnapshot();
const typeRows = snap
  .query(
    `SELECT DISTINCT airline, aircraft_type FROM united_fleet
     WHERE airline IN (${airlineCodes.map(() => "?").join(",")})
       AND aircraft_type IS NOT NULL AND TRIM(aircraft_type) <> ''
       AND LOWER(aircraft_type) <> 'unknown'`
  )
  .all(...airlineCodes) as Array<{ airline: string; aircraft_type: string }>;
snap.close();

describe("snapshot aircraft_type vocabulary", () => {
  test("snapshot has aircraft types to pin against", () => {
    expect(typeRows.length).toBeGreaterThan(0);
  });

  test.each(typeRows.map((r) => [r.airline, r.aircraft_type] as const))(
    "%s %s → known family with spec, registry subfleet",
    (airline, aircraftType) => {
      const family = normalizeAircraftType(aircraftType);
      expect(family).not.toBe("other");
      expect(family).not.toBe("unknown");
      expect(AIRCRAFT_SPECS[family]).toBeDefined();

      const fleet = AIRLINES[airline].classifyFleet?.(aircraftType) ?? "mainline";
      expect(SUBFLEET_KEYS.has(fleet)).toBe(true);
      expect(normalizeFleet(fleet)).toBe(fleet);
    }
  );
});

describe("aircraft family normalizer", () => {
  test.each([
    ["Airbus A220-300", "A220"],
    ["BCS3", "A220"],
    ["Airbus A318-111", "A318"],
    ["Embraer E170STD", "E170"],
    ["Embraer E170SE", "E170"],
    ["Embraer E190LR", "E190"],
    ["E190STD", "E190"],
    ["Embraer 190", "E190"],
    ["E175LR", "E175"],
    ["ERJ-175", "E175"],
    ["E75L", "E175"],
    ["ERJ-170-200", "E175"],
    ["EMB 170-200LR", "E175"],
    ["Embraer 170-200", "E175"],
    ["ERJ 170-100", "E170"],
    // The global family stays whole; airline-local programme types split it.
    ["Boeing 777-328(ER)", "B777"],
    ["777-228(ER)", "B777"],
  ])("%s → %s", (raw, family) => {
    expect(normalizeAircraftType(raw)).toBe(family);
  });

  test.each(["A220", "A318", "E170", "E190"])(
    "%s is a family with specs whose fun fact names no registered airline",
    (family) => {
      expect(AIRCRAFT_FAMILY_KEYS).toContain(family);
      const spec = AIRCRAFT_SPECS[family];
      expect(spec).toBeDefined();
      for (const a of Object.values(AIRLINES)) {
        expect(spec.fun_fact).not.toContain(a.shortName);
      }
    }
  );

  test("United's E170s stay United Express after the re-bucket", () => {
    expect(AIRLINES.UA.classifyFleet?.("Embraer E170SE")).toBe("express");
  });
});

// ── subfleet keys ────────────────────────────────────────────────────────────

describe("subfleet keys", () => {
  // SubfleetKey (src/types.ts) derives from SUBFLEET_KEY_LIST; this equality
  // pins the literal list to the keys actually registered in AIRLINE_DEFS.
  test("SUBFLEET_KEY_LIST = registry-derived keys", () => {
    expect(new Set<string>(SUBFLEET_KEY_LIST)).toEqual(new Set(SUBFLEET_KEYS));
  });

  test.each([...SUBFLEET_KEYS])("normalizeFleet accepts registry key %s", (key) => {
    expect(normalizeFleet(key)).toBe(key);
  });

  test("normalizeFleet rejects junk", () => {
    expect(normalizeFleet("widebody")).toBe("unknown");
    expect(normalizeFleet("")).toBe("unknown");
    expect(normalizeFleet(null)).toBe("unknown");
    expect(normalizeFleet(undefined)).toBe("unknown");
  });
});

// ── carrier prefixes: no prefix claimed by two airlines ─────────────────────

describe("carrier prefixes", () => {
  test("pairwise disjoint across airlines", () => {
    const owner = new Map<string, string>();
    for (const a of Object.values(AIRLINES)) {
      for (const prefix of a.carrierPrefixes) {
        const prior = owner.get(prefix);
        expect(prior === undefined, `prefix ${prefix} claimed by ${prior} and ${a.code}`).toBe(
          true
        );
        owner.set(prefix, a.code);
      }
    }
  });

  test("operators are the one source for prefixes, op_carrier and ADS-B callsigns", () => {
    for (const a of Object.values(AIRLINES)) {
      expect(new Set(a.carrierPrefixes)).toEqual(
        new Set(a.operators.flatMap((o) => [o.icao, o.iata]))
      );
      expect(a.operators[0], a.code).toEqual({ icao: a.icao, iata: a.iata });
    }
    for (const o of AIRLINES.UA.operators) {
      expect(normalizeOpCarrier(o.iata)).toBe(o.iata.toLowerCase());
      expect(callsignMatchesAssignment(`${o.icao}123`, `${o.iata}123`), o.icao).toBe(true);
    }
    expect(operatorIatas("UA")).toContain("UA");
  });

  test("foreign-carrier prefixes resolve to no airline (ACA/PDT/ENY are not United Express)", () => {
    for (const fn of ["ACA123", "PDT123", "ENY123"]) {
      expect(detectAirline(fn), fn).toBeNull();
    }
  });
});

// ── bulk sheet_gids: write-side vocabulary ties to the INSTALL_FILTER read ──

describe("bulk writer sheet_gids are excluded from install surfaces", () => {
  // Every gid a bulk writer stamps (one run date across many tails: seeds,
  // type rules, FlyerTalk backfills). A new bulk writer must pick a gid
  // matching INSTALL_FILTER's exclusion patterns ('%_seed',
  // 'type_deterministic', 'flyertalk_%') and join this list.
  const BULK_GIDS = ["ha_seed", "as_seed", "flyertalk_qr", "flyertalk_as", "type_deterministic"];

  test("bulk gids never read as recent installs; discovery does", () => {
    const db = makeSyntheticDb();
    const ins = db.query(
      `INSERT INTO starlink_planes (TailNumber, aircraft, wifi, OperatedBy, fleet, airline, sheet_gid, DateFound)
       VALUES (?, 'B737', 'Starlink', 'Test', 'mainline', 'UA', ?, date('now'))`
    );
    BULK_GIDS.forEach((gid, i) => ins.run(`N9${i}BULK`, gid));
    ins.run("N99DISC", "discovery");

    const tails = getRecentInstalls(db, "UA", 500).map((r) => r.TailNumber);
    BULK_GIDS.forEach((gid, i) =>
      expect(tails.includes(`N9${i}BULK`), `${gid} surfaced as a recent install`).toBe(false)
    );
    expect(tails).toContain("N99DISC");
    db.close();
  });

  test("isBulkGid (JS mirror) agrees with INSTALL_FILTER (SQL) over the known gid set", () => {
    // The OG sparkline filters in JS; install surfaces filter in SQL. For
    // every known gid, a row surfaces as a recent install iff isBulkGid says
    // it isn't bulk — the two vocabularies cannot drift.
    const db = makeSyntheticDb();
    const allGids = [...BULK_GIDS, "discovery", "100", "flyertalk", "seed_x"];
    const ins = db.query(
      `INSERT INTO starlink_planes (TailNumber, aircraft, wifi, OperatedBy, fleet, airline, sheet_gid, DateFound)
       VALUES (?, 'B737', 'Starlink', 'Test', 'mainline', 'UA', ?, date('now'))`
    );
    allGids.forEach((gid, i) => ins.run(`N8${i}GID`, gid));

    const surfaced = new Set(getRecentInstalls(db, "UA", 500).map((r) => r.TailNumber));
    allGids.forEach((gid, i) =>
      expect(isBulkGid(gid), `isBulkGid(${gid}) disagrees with INSTALL_FILTER`).toBe(
        !surfaced.has(`N8${i}GID`)
      )
    );
    db.close();
  });
});

// ── MCP scopes: ?scope= vocabulary derives from the registry ────────────────

describe("MCP scope vocabulary", () => {
  // A hand-enumerated list compiles clean when an airline is registered but
  // silently ignores its ?scope= override (falls back to the host scope).
  // An airline answered by statement alone has no fleet for a scoped
  // server's tools to read: the hub's check_flight is its only MCP surface.
  test("VALID_SCOPES = ALL + every hub-lookup airline that has a roster", () => {
    expect([...VALID_SCOPES].sort()).toEqual(
      [
        "ALL",
        ...hubLookupAirlines()
          .filter((a) => !a.statementRule)
          .map((a) => a.code),
      ].sort()
    );
    expect(hubLookupAirlines().some((a) => a.statementRule)).toBe(true);
  });

  test("an enabled but unpublished airline is not a valid scope", () => {
    const hidden = enabledAirlines().filter((a) => !hubLookupAirlines().includes(a));
    for (const a of hidden) expect(VALID_SCOPES).not.toContain(a.code);
  });
});

// ── tail patterns: scan regex and validation share one vocabulary ───────────

const TAIL_SAMPLES: Record<string, string> = {
  UA: "N127SY",
  HA: "N390HA",
  AS: "N967AK",
  QR: "A7-ALA",
  AF: "F-HTYA",
  EI: "EI-EIN",
  VS: "G-VLUX",
  SK: "SE-ROA",
  ZG: "JA822J",
};

describe("tail patterns", () => {
  test("a sample tail exists for every registered airline", () => {
    expect(new Set(Object.keys(TAIL_SAMPLES))).toEqual(new Set(airlineCodes));
  });

  test.each(airlineCodes)("%s: scan finds tails in prose; matches validate", (code) => {
    const cfg = AIRLINES[code];
    const tail = TAIL_SAMPLES[code];
    expect(cfg.tailPattern.test(tail)).toBe(true);

    const prose = `Spotted ${tail} at the gate today, antenna visible.`;
    const matches = prose.match(cfg.tailScanPattern) ?? [];
    expect(matches).toContain(tail);
    for (const m of matches) {
      expect(cfg.tailPattern.test(m)).toBe(true);
    }
  });
});

// ── homepage content: exhaustive over registry codes ────────────────────────

describe("airline content", () => {
  const rosterCodes = airlineCodes.filter((c) => !AIRLINES[c].statementRule);
  test.each(rosterCodes)("%s has its own homepage content (not hub fallback)", (code) => {
    const content = getContent(AIRLINES[code]);
    expect(content).toBeDefined();
    expect(content).not.toBe(hubContent);
  });

  // No site, no homepage: asking for one must fail loudly, never fall back.
  test.each(airlineCodes.filter((c) => AIRLINES[c].statementRule))(
    "%s, answered by statement alone, has no homepage content",
    (code) => {
      expect(() => getContent(AIRLINES[code])).toThrow();
    }
  );

  test("hub tenant gets hub content", () => {
    expect(getContent("ALL")).toBe(hubContent);
  });
});

// ── social image naming: pinned to the og-images.yml glob ───────────────────

describe("socialImagePath convention", () => {
  // SITES brands are reference-identical to these (AIRLINES.X.brand / HUB_BRAND),
  // so airline + hub rows cover every site.
  const brands = [
    ...Object.values(AIRLINES).map((a) => [a.code, a.brand.socialImagePath] as const),
    ["HUB", HUB_BRAND.socialImagePath] as const,
  ];

  // og-images.yml commits `static/social-image*.webp` — a basename outside
  // that glob would render but silently never be committed.
  test.each(brands)("%s socialImagePath matches static/social-image*.webp", (_key, p) => {
    expect(p).toMatch(/^\/static\/social-image[A-Za-z0-9-]*\.webp$/);
  });
});

// ── consensus: accepted sources derive from the registry ────────────────────

describe("verification sources", () => {
  test("every enabled verifier's written source is accepted by consensus", () => {
    const verifying = enabledAirlines().filter((a) => a.verifierBackend);
    expect(verifying.length).toBeGreaterThan(0);
    for (const a of verifying) {
      expect(VERIFICATION_SOURCES).toContain(verifierSourceTag(a));
    }
    expect(new Set(VERIFICATION_SOURCES).size).toBe(VERIFICATION_SOURCES.length);
  });

  function logRows(
    db: ReturnType<typeof makeSyntheticDb>,
    tail: string,
    source: "united" | "alaska" | "spreadsheet",
    airline: string,
    hasStarlink: boolean,
    n: number
  ) {
    for (let i = 0; i < n; i++) {
      logVerification(db, {
        tail_number: tail,
        source,
        has_starlink: hasStarlink,
        wifi_provider: hasStarlink ? "Starlink" : "Viasat",
        aircraft_type: "Boeing 737-890",
        flight_number: `${airline}123`,
        error: null,
        tail_confirmed: 1,
        airline,
      });
    }
  }

  test("AS verification rows settle consensus for an AS tail (display read)", () => {
    const db = makeSyntheticDb();
    logRows(db, "N967AK", "alaska", "AS", true, 2);
    const c = computeWifiConsensus(db, "N967AK");
    expect(c.verdict).toBe("Starlink");
    expect(c.n).toBe(2);
    db.close();
  });

  function addPlaneRow(db: ReturnType<typeof makeSyntheticDb>, tail: string, airline: string) {
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, airline)
       VALUES ('Boeing 737-890', 'StrLnk', 'discovery', 'discovery', '2026-01-01', ?, 'x', 'mainline', ?)`
    ).run(tail, airline);
  }

  test("type-derived alaska rows have no verified_wifi write authority", () => {
    const db = makeSyntheticDb();
    addPlaneRow(db, "N967AK", "AS");
    logRows(db, "N967AK", "alaska", "AS", true, 2);
    expect(reconcileConsensus(db)).toBe(0);
    const row = db
      .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = 'N967AK'")
      .get() as { verified_wifi: string | null };
    expect(row.verified_wifi).toBeNull();
    db.close();
  });

  test("observed united rows still flip verified_wifi via reconcileConsensus", () => {
    const db = makeSyntheticDb();
    addPlaneRow(db, "N37502", "UA");
    logRows(db, "N37502", "united", "UA", true, 2);
    expect(reconcileConsensus(db)).toBe(1);
    const row = db
      .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = 'N37502'")
      .get() as { verified_wifi: string | null };
    expect(row.verified_wifi).toBe("Starlink");
    db.close();
  });

  test("reconcileConsensus settles each airline's listing from its own rows; the count sums both plus demotions", () => {
    const db = makeSyntheticDb();
    addPlaneRow(db, "N50001", "UA");
    logRows(db, "N50001", "united", "UA", true, 2);
    // One registration listed by two airlines, each with its own evidence.
    addPlaneRow(db, "N50002", "UA");
    addPlaneRow(db, "N50002", "AS");
    logRows(db, "N50002", "united", "UA", true, 2);
    logRows(db, "N50002", "united", "AS", false, 2);
    // A retrofit: settled negative, two newest checks on Starlink.
    addPlaneRow(db, "N50003", "UA");
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = 'N50003'"
    ).run();
    addFleet(db, "N50003", "negative", { verifiedWifi: "Viasat" });
    logRows(db, "N50003", "united", "UA", true, 2);

    // UA heals N50001, N50002 and N50003; AS heals N50002; one demotion.
    expect(reconcileConsensus(db)).toBe(5);
    const listing = db
      .query(
        "SELECT TailNumber AS tail, airline, verified_wifi AS wifi FROM starlink_planes WHERE TailNumber LIKE 'N5000%' ORDER BY tail, airline"
      )
      .all();
    expect(listing).toEqual([
      { tail: "N50001", airline: "UA", wifi: "Starlink" },
      { tail: "N50002", airline: "AS", wifi: "Viasat" },
      { tail: "N50002", airline: "UA", wifi: "Starlink" },
      { tail: "N50003", airline: "UA", wifi: "Starlink" },
    ]);
    expect(
      db.query("SELECT starlink_status AS s FROM united_fleet WHERE tail_number = 'N50003'").get()
    ).toEqual({ s: "unknown" });
    expect(reconcileConsensus(db)).toBe(0);
    db.close();
  });

  test("united rows keep settling UA tails (semantics pin)", () => {
    const db = makeSyntheticDb();
    logRows(db, "N37502", "united", "UA", false, 2);
    const c = computeWifiConsensus(db, "N37502");
    expect(c.verdict).toBe("Viasat");
    expect(c.n).toBe(2);
    db.close();
  });

  test("non-verifier sources stay invisible to consensus", () => {
    const db = makeSyntheticDb();
    logRows(db, "N11111", "spreadsheet", "UA", true, 3);
    const c = computeWifiConsensus(db, "N11111");
    expect(c.verdict).toBeNull();
    expect(c.n).toBe(0);
    db.close();
  });
});
