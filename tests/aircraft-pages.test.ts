/**
 * /fleet/{slug} aircraft-type pages. Shapes and invariants only: which types
 * serve, and every count, drifts with the data. What must hold is that the
 * page count equals the /fleet family row, the verdict never says "no" for
 * "not verified yet", zero-signal pages stay out of the index, and every link
 * a page renders resolves.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  AIRCRAFT_FAMILY_KEYS,
  isFreighterFamily,
  normalizeAircraftType,
} from "../src/airlines/aircraft-families";
import {
  AIRCRAFT_PAGES,
  type AircraftAnswer,
  type AircraftPageDef,
  MIN_TYPE_TAILS,
  type OfficialCount,
  SHEET_CODE_TO_FAMILY,
  type SentenceForms,
  TYPE_INVITATION,
  aircraftPageForFamily,
  aircraftPagesFor,
  aircraftTypeFaq,
  aircraftTypeTitle,
  answerChipFigure,
  answerFor,
  answerSummary,
  countDay,
  datedSnippet,
  officialCountFor,
  pipelineClauseForms,
  resolveAircraftSlug,
  shareCardText,
  sheetUndatedOn,
  shortFormsFor,
  typeFactsFor,
} from "../src/airlines/aircraft-pages";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { conversionForSlug } from "../src/airlines/type-conversions";
import { lowerFirst, pct, shortDate } from "../src/components/ui/format";
import {
  bodyClassOf,
  getAircraftTypePageData,
  getFleetPageData,
  getSitemapFlights,
  getSitemapRoutes,
} from "../src/database/database";
import { clampMetaDescription, createApp } from "../src/server/app";
import type { AircraftTypePageData, AircraftVerdictKind, WifiProvider } from "../src/types";
import { baseNormalizeAircraftType } from "./fixtures/aircraft-families-base";
import { addFleet, addFlight, addPlane, makeSyntheticDb, openSnapshot, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const TENANTS = [
  ["UA", UA],
  ["AS", AS],
] as const;

let snap: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  snap = openSnapshot();
  app = createApp(snap);
});

const get = (path: string, host: string, init?: RequestInit) => app.dispatch(req(path, host, init));

function unescapeHtml(s: string): string {
  return s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function jsonLd(html: string): Array<Record<string, unknown>> {
  return [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) =>
    JSON.parse(m[1])
  );
}

async function sitemapPaths(host: string): Promise<Map<string, string | undefined>> {
  const xml = await (await get("/sitemap.xml", host)).text();
  const out = new Map<string, string | undefined>();
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = m[1].match(/<loc>https:\/\/[^/]+([^<]*)<\/loc>/)?.[1] ?? "";
    out.set(loc, m[1].match(/<lastmod>([^<]+)<\/lastmod>/)?.[1]);
  }
  return out;
}

async function servedDefs(code: "UA" | "AS", host: string): Promise<AircraftPageDef[]> {
  const out: AircraftPageDef[] = [];
  for (const def of aircraftPagesFor(code)) {
    // An announced type with too few tails answers from the airline's words
    // (announced-type-page.test.ts), not as an ordinary type page.
    if (conversionForSlug(code, def.slug) && !getAircraftTypePageData(snap, code, def.slug)) {
      continue;
    }
    if ((await get(`/fleet/${def.slug}`, host)).status === 200) out.push(def);
  }
  return out;
}

// ── 1. registry hygiene ─────────────────────────────────────────────────────

describe("page registry", () => {
  for (const [code] of TENANTS) {
    const defs = AIRCRAFT_PAGES[code];

    test(`${code}: families are real, passenger, and one page each`, () => {
      const families = defs.map((d) => d.family);
      expect(new Set(families).size).toBe(families.length);
      for (const d of defs) {
        expect(AIRCRAFT_FAMILY_KEYS).toContain(d.family);
        expect(isFreighterFamily(d.family)).toBe(false);
        expect(aircraftPageForFamily(code, d.family)).toBe(d);
      }
    });

    test(`${code}: slugs and aliases are URL-safe and never collide`, () => {
      const all = defs.flatMap((d) => [d.slug, ...d.aliases]);
      for (const s of all) expect(s).toMatch(/^[a-z0-9-]+$/);
      expect(new Set(all).size).toBe(all.length);
    });

    test(`${code}: ambiguous spellings are never aliases`, () => {
      const all = new Set(defs.flatMap((d) => d.aliases));
      for (const bad of ["737-8", "737-9", "737", "max"]) expect(all.has(bad)).toBe(false);
    });

    test(`${code}: slugs resolve in place, aliases and case variants redirect`, () => {
      for (const d of defs) {
        expect(resolveAircraftSlug(code, d.slug)).toEqual({ def: d, redirect: false });
        expect(resolveAircraftSlug(code, d.slug.toUpperCase())?.redirect).toBe(
          d.slug !== d.slug.toUpperCase()
        );
        for (const a of d.aliases)
          expect(resolveAircraftSlug(code, a)).toEqual({ def: d, redirect: true });
      }
    });

    test(`${code}: junk segments resolve to nothing`, () => {
      for (const bad of ["", "x".repeat(41), "737%2d800", "777f", "foo", "737-800/x"]) {
        expect(resolveAircraftSlug(code, bad)).toBeNull();
      }
    });
  }

  test("the hub has no type pages", () => {
    expect(aircraftPagesFor("ALL")).toEqual([]);
    expect(SITES.airline.features.aircraftPages).toBe(false);
  });
});

// ── 2. sheet codes ──────────────────────────────────────────────────────────

// Every column the United fleet progress sheet carried on the Aug 2026 prod
// snapshot, plus the fleet-progress test fixtures and "Cstlnr" (its "XLR/
// Cstlnr" column, Dec 2026). A new column must be mapped (or it silently drops
// out of its type's pipeline).
const OBSERVED_SHEET_CODES = [
  ["319", "320", "73G", "738", "739", "38M", "39M", "753", "321", "321XLR", "Cstlnr", "752"],
  ["763A/Q", "763L", "764S/U", "788", "78X", "789", "789L", "772A/E", "PW", "GE", "77W"],
  ["E175", "E175SC", "E170", "CRJ7", "CRJ550", "E145X", "CRJ2"],
].flat();

describe("sheet-code coverage", () => {
  test("every observed code maps to a real family", () => {
    const snapCodes = (
      snap
        .query("SELECT DISTINCT type_code FROM fleet_progress WHERE type_code <> 'Totals'")
        .all() as { type_code: string }[]
    ).map((r) => r.type_code);
    for (const code of [...OBSERVED_SHEET_CODES, ...snapCodes]) {
      expect(SHEET_CODE_TO_FAMILY[code], code).toBeDefined();
      expect(AIRCRAFT_FAMILY_KEYS).toContain(SHEET_CODE_TO_FAMILY[code]);
    }
    expect(SHEET_CODE_TO_FAMILY.E170).toBe("E170");
    expect(SHEET_CODE_TO_FAMILY.CRJ7).toBe("CRJ-700");
  });
});

// ── 3. normalizer ───────────────────────────────────────────────────────────

// The only strings the E170 split and the coverage rules may move, as
// predicates over (raw, before, after).
const ALLOWED_MOVES: Array<(raw: string, before: string, after: string) => boolean> = [
  (raw, before, after) => /170/.test(raw) && before === "E175" && after === "E170",
  (raw, before, after) => /737-?M8/i.test(raw) && before === "other" && after === "B737-MAX8",
  (raw, before, after) => /737-?M9/i.test(raw) && before === "other" && after === "B737-MAX9",
  (raw, before, after) => /Airbus\s+320\b/i.test(raw) && before === "other" && after === "A320",
];

// Raw strings from the Aug 2026 prod snapshot's united_fleet and verification
// log, so the diff is exercised on production vocabulary, not just the
// fixture's handful. (upcoming_flights has no aircraft_type column.)
const PROD_TYPE_STRINGS = [
  ...["Embraer E170SE", "Embraer E-170", "Embraer E-175", "Embraer E175LL", "Embraer E175LR"],
  ...["ERJ-175", "E175SC", "E175", "737-M8E", "737-M9E", "737-800E", "737-900E", "737-900R"],
  ...["Airbus 320", "Airbus A320", "Airbus A321neo", "Airbus A321XLR", "Boeing 737"],
  ...["Boeing 737-924(ER)", "Boeing 737-900ER", "Bombardier CRJ-550", "Mitsubishi CRJ-701ER"],
  ...["Boeing 787-10 Dreamliner", "Boeing 777-300ER", "A321-NEO", "A330-200", "Unknown"],
];

describe("normalizeAircraftType after the E170 split", () => {
  test.each([
    ["Embraer E170SE", "E170"],
    ["ERJ-175", "E175"],
    ["E175SC", "E175"],
    ["Embraer E175LR", "E175"],
    ["Embraer E175LL", "E175"],
    ["E75L", "E175"],
    ["737-M8E", "B737-MAX8"],
    ["Airbus 320", "A320"],
  ])("%s → %s", (raw, family) => {
    expect(normalizeAircraftType(raw)).toBe(family);
  });

  test("E170 is a regional family", () => {
    expect(bodyClassOf("E170")).toBe("regional");
  });

  test("only the allowed strings change family versus the base rules", () => {
    const fromSnap = [
      "SELECT DISTINCT aircraft_type AS t FROM united_fleet",
      "SELECT DISTINCT aircraft_type AS t FROM starlink_verification_log",
    ].flatMap((sql) => (snap.query(sql).all() as { t: string | null }[]).map((r) => r.t ?? ""));
    const moved: string[] = [];
    for (const raw of new Set([...fromSnap, ...PROD_TYPE_STRINGS])) {
      const before = baseNormalizeAircraftType(raw);
      const after = normalizeAircraftType(raw);
      if (before === after) continue;
      moved.push(raw);
      expect(
        ALLOWED_MOVES.some((ok) => ok(raw, before, after)),
        `${raw}: ${before} → ${after}`
      ).toBe(true);
    }
    expect(moved.length).toBeGreaterThan(0);
  });
});

// ── 4. provider consistency ────────────────────────────────────────────────

describe("provider buckets (snapshot)", () => {
  for (const [code] of TENANTS) {
    test(`${code}: starlink tails and provider sums match the family count`, () => {
      let seen = 0;
      for (const def of aircraftPagesFor(code)) {
        const d = getAircraftTypePageData(snap, code, def.slug);
        if (!d) continue;
        seen++;
        expect(d.starlinkTails.length).toBe(d.starlink);
        expect(d.providers.starlink).toBe(d.starlink);
        const sum = Object.values(d.providers).reduce((a, b) => a + b, 0);
        expect(sum).toBe(d.total);
        expect(d.checked).toBe(d.total - d.unchecked - d.providers.starlink_listed);
        expect(d.equipped).toBe(d.starlink + d.listedAwaitingVerification.length);
        expect(d.providers.starlink_listed).toBe(d.listedAwaitingVerification.length);
        expect(d.total).toBeGreaterThanOrEqual(1);
      }
      expect(seen).toBeGreaterThan(0);
    });
  }
});

// ── 5. answerFor ────────────────────────────────────────────────────────────

const UA_E175 = aircraftPagesFor("UA").find((d) => d.slug === "e175") as AircraftPageDef;
const UA_ERJ145 = aircraftPagesFor("UA").find((d) => d.slug === "erj-145") as AircraftPageDef;
const UA_787 = aircraftPagesFor("UA").find((d) => d.slug === "787") as AircraftPageDef;
const AS_MAX8 = aircraftPagesFor("AS").find((d) => d.slug === "737-max-8") as AircraftPageDef;
const AS_MAX9 = aircraftPagesFor("AS").find((d) => d.slug === "737-max-9") as AircraftPageDef;
const UA_767 = aircraftPagesFor("UA").find((d) => d.slug === "767") as AircraftPageDef;
const AS_E175 = aircraftPagesFor("AS").find((d) => d.slug === "e175") as AircraftPageDef;
const AS_738 = aircraftPagesFor("AS").find((d) => d.slug === "737-800") as AircraftPageDef;

const CLOCK = Date.parse("2026-09-01T00:00:00Z") / 1000;

function input(over: Partial<AircraftTypePageData> = {}): AircraftTypePageData {
  const providers: Record<WifiProvider, number> = {
    starlink: 0,
    viasat: 0,
    panasonic: 0,
    thales: 0,
    none: 0,
    unknown: 0,
    ...(over.providers ?? {}),
  };
  return {
    airline: "UA",
    family: "E175",
    total: 10,
    starlink: 0,
    providers,
    checked: 10,
    knownOther: 0,
    unchecked: 0,
    unsettled: 0,
    tails: [],
    starlinkTails: [],
    variants: null,
    listedAwaitingVerification: [],
    firstSeen: null,
    recentInstalls: [],
    pipeline: null,
    routes: [],
    routeTotals: { departures: 0, pairs: 0 },
    flightNumbers: [],
    flightNumbersScope: "all",
    logClock: CLOCK,
    ...over,
  };
}

const official = (
  count: number,
  asOf = "2026-08-28",
  all = false,
  total: number | null = all ? count : null
): OfficialCount => ({
  count,
  total,
  all,
  asOf,
  sourceLabel: "Alaska Airlines newsroom — Starlink tracker",
  url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
});

const pipeline = (over: Partial<NonNullable<AircraftTypePageData["pipeline"]>> = {}) => ({
  total: 12,
  starlink_complete: 0,
  in_mod: 1,
  verification_needed: 0,
  sheet_day: null,
  fetched_at: CLOCK - 86400,
  rows: [],
  tails: [],
  movements: [],
  ...over,
});

describe("answerFor", () => {
  const cases: Array<
    [AircraftVerdictKind, AircraftPageDef, AircraftTypePageData, OfficialCount | null]
  > = [
    ["all", UA_E175, input({ total: 10, starlink: 10 }), null],
    ["all_checked", UA_E175, input({ total: 10, starlink: 9, unchecked: 1, checked: 9 }), null],
    ["most", UA_E175, input({ total: 10, starlink: 6, knownOther: 4 }), null],
    ["some", UA_E175, input({ total: 10, starlink: 2, knownOther: 8 }), null],
    ["installing", UA_787, input({ knownOther: 10, pipeline: pipeline() }), null],
    [
      "verifying",
      UA_787,
      input({ knownOther: 10, pipeline: pipeline({ in_mod: 0, verification_needed: 1 }) }),
      null,
    ],
    [
      "verifying",
      UA_787,
      input({ knownOther: 9, unchecked: 1, listedAwaitingVerification: ["N1"] }),
      null,
    ],
    ["none", UA_787, input({ knownOther: 10 }), null],
    [
      "not_in_programme",
      UA_ERJ145,
      input({
        family: "ERJ-145",
        total: 55,
        knownOther: 55,
        outsideProgramme: { label: "Not in the programme" },
      }),
      null,
    ],
    ["official_none", AS_738, input({ airline: "AS", unchecked: 10, checked: 0 }), official(0)],
    ["unknown", AS_738, input({ airline: "AS", unchecked: 10, checked: 0 }), null],
  ];

  test.each(cases)("%s", (kind, def, data, o) => {
    const a = answerFor(data, def, o);
    expect(a.kind).toBe(kind);
    expect(a.indexable).toBe(!["none", "official_none", "unknown"].includes(kind));
    expect(a.shareLine === null).toBe(
      ["verifying", "installing", "none", "official_none", "not_in_programme", "unknown"].includes(
        kind
      )
    );
    if (["verifying", "official_none", "unknown"].includes(kind)) {
      expect(a.headline).not.toMatch(/^No\b/);
      expect(a.sentence).not.toMatch(/^No\b/);
    }
    expect(answerSummary(data, def, a)).toContain(def.short);
    expect(answerSummary(data, def, a)).toMatch(/\d/);
    // The meta description lowers the summary's first word behind its day,
    // so no summary may open with a name.
    const summary = answerSummary(data, def, a);
    expect(summary).not.toMatch(/^(United|Alaska|Horizon|Starlink)\b/);
    const opening = "As of Dec 3, 2026, ";
    const snippet = datedSnippet(summary, "Dec 3, 2026", 1000, def.short) ?? "";
    expect(snippet).toMatch(/^As of Dec 3, 2026, [a-z0-9]/);
    expect(snippet.slice(opening.length + 1)).toBe(`${summary.slice(1)}${TYPE_INVITATION}`);
    // None of these quotes a count the airline published: the day is the page's.
    expect(a.perAirline).toBe(false);
    expect(countDay(a, "Dec 3, 2026")).toBe("Dec 3, 2026");
    expect(countDay(a, null)).toBeNull();
  });

  test("the listed-driven verifying case names the listing", () => {
    const a = answerFor(
      input({ knownOther: 9, unchecked: 1, listedAwaitingVerification: ["N1"] }),
      UA_787,
      null
    );
    expect(a.sentence).toContain("not yet verified on united.com");
  });

  // A type is whole by our count while some of its planes are only listed:
  // those are "Probably" on the same page, so nothing above them says "every
  // one has", and the count called checked leaves them out.
  describe("a whole type with planes only listed", () => {
    const tails = (n: number) => Array.from({ length: n }, (_, i) => `N${i + 1}`);
    const said = (starlink: number, listed: number, unchecked = 0) => {
      const d = input({
        total: starlink + listed + unchecked,
        starlink,
        equipped: starlink + listed,
        unchecked,
        listedAwaitingVerification: tails(listed),
      });
      const a = answerFor(d, UA_E175, null);
      return { a, title: aircraftTypeTitle(d, UA_E175, a), summary: answerSummary(d, UA_E175, a) };
    };

    test("all verified: a plain yes", () => {
      const { a, title, summary } = said(88, 0);
      expect(a.kind).toBe("all");
      expect(title).toBe("United E175 Starlink: Yes, All 88");
      expect(summary).toBe(
        "Yes, every one. All 88 United E175s have Starlink, verified against united.com."
      );
      expect(a.shareLine).toMatch(/^Every United E175 has Starlink, so/);
    });

    test.each([
      [78, 10, "78 of 88 United E175s are verified against united.com. 10 are listed"],
      [87, 1, "87 of 88 United E175s are verified against united.com. One is listed"],
      [1, 1, "1 of 2 United E175s is verified against united.com. One is listed"],
    ])("%i verified and %i listed: every one, or probably", (starlink, listed, sentence) => {
      const { a, title, summary } = said(starlink, listed);
      expect(a.kind).toBe("all");
      expect(answerChipFigure(a).figure).toBe("100%");
      expect(title).toBe(`United E175 Starlink: Yes or Probably, All ${starlink + listed}`);
      expect(summary).toBe(
        `Every one does, or probably does. ${sentence} by the fleet sheet, not yet verified on united.com.`
      );
      expect(a.shareLine).toContain("has Starlink or probably has it");
      expect(`${summary} ${a.shareLine}`).not.toMatch(/every one\. All|near-certain/);
    });

    test("none verified: not verified yet, whatever the sheet lists", () => {
      const { a, title } = said(0, 2);
      expect(a.kind).toBe("verifying");
      expect(title).not.toMatch(/Yes|All/);
    });

    test("a new plane unchecked beside them: the title counts only the checked", () => {
      const { a, title } = said(78, 10, 1);
      expect(a.kind).toBe("all_checked");
      expect(title).toBe("United E175 Starlink: Every One Checked (78)");
    });
  });

  test("100% only when every tail has it; floors elsewhere", () => {
    expect(pct(10, 10)).toBe("100%");
    expect(pct(248, 249)).toBe(">99%");
    expect(pct(1, 173)).toBe("<1%");
    expect(pct(199, 200)).toBe(">99%");
    expect(pct(99, 100)).toBe("99%");
    expect(pct(2, 3)).toBe("66%");
    for (const [s, t] of [
      [248, 249],
      [6, 10],
      [1, 173],
    ]) {
      const a = answerFor(input({ total: t, starlink: s, knownOther: t - s }), UA_E175, null);
      expect(`${a.headline} ${a.sentence} ${a.shareLine}`).not.toContain("100%");
    }
  });

  test("an unchecked new tail keeps 'every one' — never 'most'", () => {
    const a = answerFor(
      input({ total: 249, starlink: 248, unchecked: 1, checked: 248 }),
      UA_E175,
      null
    );
    expect(a.kind).toBe("all_checked");
  });

  test("a tail verified on another provider is a conflict, never a positive word", () => {
    // N2 is listed with Starlink but united.com showed Viasat: it is knownOther,
    // not listed-awaiting, so a zero-Starlink type stays "none", not "verifying".
    const a = answerFor(input({ knownOther: 10, listedAwaitingVerification: [] }), UA_787, null);
    expect(a.kind).toBe("none");
    expect(a.sentence).not.toMatch(/listed with Starlink/);
  });

  test("AS MAX 8: Alaska's higher figure drives the verdict, attributed, with ours alongside", () => {
    const a = answerFor(
      input({ airline: "AS", total: 20, starlink: 7, unchecked: 13, checked: 7 }),
      AS_MAX8,
      official(12)
    );
    expect(a.kind).toBe("most");
    expect(a.effective).toBe(12);
    for (const s of [a.headline, a.shareLine ?? ""]) {
      expect(s).toContain("12");
      expect(s).toContain("60%");
    }
    expect(a.shareLine).toContain("Aug 28, 2026");
    expect(a.shareLine).toContain("7");
    expect(`${a.sentence} ${a.shareLine}`).not.toContain("united.com");
  });

  test("AS E175: Alaska's 93 and our 92 without a contradiction", () => {
    const a = answerFor(
      input({ airline: "AS", total: 92, starlink: 92, checked: 92 }),
      AS_E175,
      official(93, "2026-08-28", true)
    );
    expect(a.kind).toBe("all");
    expect(a.sentence).toContain("93");
    expect(a.sentence).toContain("92");
    expect(a.sentence).not.toMatch(/reports 93[^.]*confirmation for 92/);
  });

  test("an official figure older than 45 days says so", () => {
    const fresh = answerFor(
      input({ airline: "AS", unchecked: 10, checked: 0 }),
      AS_738,
      official(0)
    );
    const stale = answerFor(
      input({ airline: "AS", unchecked: 10, checked: 0 }),
      AS_738,
      official(0, "2026-06-01")
    );
    expect(fresh.sentence).not.toContain("hasn't been updated since");
    expect(stale.sentence).toContain("hasn't been updated since Jun 1, 2026");
  });
});

// ── 6. serve and render (snapshot) ──────────────────────────────────────────

describe("answerFor edge verdicts", () => {
  const fullyChecked = input({ total: 91, checked: 91, knownOther: 91 });

  test("an in-mod first install on an all-checked type states the no, not 'not verified'", () => {
    const a = answerFor({ ...fullyChecked, pipeline: pipeline({ in_mod: 1 }) }, UA_787, null);
    expect(a.kind).toBe("installing");
    expect(a.indexable).toBe(true);
    expect(a.headline).toMatch(/^Not yet/);
    expect(a.sentence).toMatch(/under way/);
    const title = aircraftTypeTitle(fullyChecked, UA_787, a);
    expect(title).not.toMatch(/Verified/);
    expect(title).toMatch(/Not Yet/);
  });

  test("a finished-but-unconfirmed install is still 'verifying'", () => {
    for (const over of [{ starlink_complete: 1 }, { verification_needed: 1 }]) {
      const a = answerFor(
        { ...fullyChecked, pipeline: pipeline({ in_mod: 0, ...over }) },
        UA_787,
        null
      );
      expect(a.kind).toBe("verifying");
    }
  });

  test("a type with no tail checked is never a 'no'", () => {
    for (const p of [null, pipeline({ in_mod: 2 })]) {
      const a = answerFor(
        input({ total: 10, checked: 0, unchecked: 10, pipeline: p }),
        UA_787,
        null
      );
      expect(a.kind).toBe("unknown");
      expect(a.indexable).toBe(false);
      expect(`${a.headline} ${a.sentence}`).not.toMatch(/Not yet|has Starlink yet/);
    }
  });

  test("Alaska listings never produce united.com wording", () => {
    const a = answerFor(
      input({ airline: "AS", checked: 0, unchecked: 10, listedAwaitingVerification: ["N1"] }),
      AS_738,
      official(0)
    );
    expect(a.kind).toBe("official_none");
    expect(`${a.headline} ${a.sentence}`).not.toContain("united.com");
  });

  test.each([
    ["equal to our list", 1, 1, 0],
    ["equal to a longer list", 19, 19, 12],
    ["above our list", 12, 14, 7],
  ])(
    "a short roster's summary follows its headline: Alaska's count %s, and no share",
    (_n, total, counted, starlink) => {
      const data = input({
        airline: "AS",
        total,
        starlink,
        checked: starlink,
        unchecked: total - starlink,
      });
      const a = answerFor(data, AS_MAX8, official(counted));
      expect(a.rosterShort).toBe(true);
      expect(a.headline).toBe(`${counted} do, per Alaska.`);
      const summary = answerSummary(data, AS_MAX8, a);
      expect(summary).toBe(`${a.headline} ${a.sentence}`);
      expect(summary).toContain("so no share is shown");
      expect(summary).not.toMatch(/\d+%|\d+ of Alaska's \d+/);
      const [first] = aircraftTypeFaq(data, AS_MAX8, [], official(counted));
      expect(first.a).toBe(summary);
    }
  );

  describe("whose day leads the meta description", () => {
    const alaska = (over: Partial<AircraftTypePageData>) => input({ airline: "AS", ...over });
    const chart = official(12, "2026-08-28");
    const ownDay = "Dec 3, 2026";

    test.each<[string, AircraftTypePageData, AircraftPageDef, OfficialCount]>([
      ["a share", alaska({ total: 20, starlink: 7, checked: 7, unchecked: 13 }), AS_MAX8, chart],
      [
        "a short roster",
        alaska({ total: 12, starlink: 7, checked: 7, unchecked: 5 }),
        AS_MAX8,
        chart,
      ],
      [
        "every one",
        alaska({ total: 12, starlink: 7, checked: 7, unchecked: 5 }),
        AS_E175,
        official(12, "2026-08-28", true),
      ],
    ])("the airline's own date, for %s the airline counted", (_what, data, def, o) => {
      const a = answerFor(data, def, o);
      expect(answerSummary(data, def, a)).toMatch(/per Alaska|Alaska reports/);
      // Lowered behind its day, so it may not open with a name either.
      expect(answerSummary(data, def, a)).toMatch(/^(\d|Yes\b)/);
      expect(a.perAirline).toBe(true);
      expect(countDay(a, ownDay)).toBe(formatFactDate(o.asOf));
      // The airline's date stands even where the page prints no day of ours.
      expect(countDay(a, null)).toBe(formatFactDate(o.asOf));
    });

    test.each<[string, AircraftTypePageData, AircraftPageDef, OfficialCount]>([
      [
        "our count reaches the airline's",
        alaska({ total: 20, starlink: 12, checked: 12, unchecked: 8 }),
        AS_MAX8,
        chart,
      ],
      ["the airline counts none", alaska({ unchecked: 10, checked: 0 }), AS_738, official(0)],
      [
        "the type is outside the rollout",
        input({
          family: "ERJ-145",
          total: 55,
          knownOther: 55,
          outsideProgramme: { label: "Not in the programme" },
        }),
        UA_ERJ145,
        official(60),
      ],
    ])("the page's own day, when %s", (_what, data, def, o) => {
      const a = answerFor(data, def, o);
      expect(a.perAirline).toBe(false);
      expect(countDay(a, ownDay)).toBe(ownDay);
      expect(countDay(a, null)).toBeNull();
    });
  });

  describe("the snippet's cut", () => {
    const MAX = 158;
    const DAY = "Dec 3, 2026";
    const opening = `As of ${DAY}, `;
    const room = MAX - opening.length;
    /** A sentence of exactly `n` characters that opens with a count. */
    const sentence = (n: number) => `${"7".repeat(n - 1)}.`;
    /** The type's name, which every such sentence carries. */
    const NAME = "7";
    const cut = (answer: string) => datedSnippet(answer, DAY, MAX, NAME);

    test("keeps the invitation while the whole text fits", () => {
      for (const n of [40, room - TYPE_INVITATION.length]) {
        expect(cut(sentence(n))).toBe(`${opening}${sentence(n)}${TYPE_INVITATION}`);
      }
      expect(cut(sentence(room - TYPE_INVITATION.length))?.length).toBe(MAX);
    });

    test("ends on the answer where the invitation would not fit whole", () => {
      for (const n of [room - TYPE_INVITATION.length + 1, room]) {
        expect(cut(sentence(n))).toBe(`${opening}${sentence(n)}`);
      }
    });

    test("drops a sentence that does not fit whole, never part of one", () => {
      const first = sentence(60);
      const fits = sentence(room - 60 - 1);
      expect(cut(`${first} ${fits}`)).toBe(`${opening}${first} ${fits}`);
      const oneOver = sentence(room - 60);
      expect(cut(`${first} ${oneOver}`)).toBe(`${opening}${first}${TYPE_INVITATION}`);
    });

    test("takes no sentence after one it dropped", () => {
      const answer = `${sentence(60)} ${sentence(120)} ${sentence(5)}`;
      expect(cut(answer)).toBe(`${opening}${sentence(60)}${TYPE_INVITATION}`);
    });

    test("gives no dated snippet when not even the first sentence fits", () => {
      expect(cut(`${sentence(room + 1)} ${sentence(5)}`)).toBeNull();
    });

    test("gives no dated snippet when what fits no longer names the type", () => {
      expect(datedSnippet(`Not yet. ${sentence(150)}`, DAY, MAX, NAME)).toBeNull();
      expect(datedSnippet(`Not yet. ${sentence(100)}`, DAY, MAX, NAME)).toBe(
        `${opening}not yet. ${sentence(100)}`
      );
    });

    test("at every length: whole sentences in order, nothing over the limit, or no snippet", () => {
      let snippets = 0;
      for (let n = 20; n <= 300; n++) {
        const parts = [sentence(20), sentence(Math.max(2, n - 60)), sentence(40)];
        const dated = `${opening}${parts.join(" ")}`;
        const snippet = cut(parts.join(" "));
        if (snippet === null) continue;
        snippets++;
        const answer = snippet.endsWith(TYPE_INVITATION)
          ? snippet.slice(0, -TYPE_INVITATION.length)
          : snippet;
        expect(snippet.length).toBeLessThanOrEqual(MAX);
        expect(dated.startsWith(answer)).toBe(true);
        expect(answer.endsWith(".")).toBe(true);
        expect(["", " "]).toContain(dated.charAt(answer.length));
        expect(clampMetaDescription(snippet)).toBe(snippet);
      }
      expect(snippets).toBeGreaterThan(200);
    });

    // How many we can name has no short form: behind Alaska's date, where it
    // runs past the limit, it is left off whole.
    test("Alaska's own count just over the limit ends on its last whole sentence", () => {
      const data = input({ airline: "AS", total: 180, equipped: 100, checked: 0, unchecked: 180 });
      const a = answerFor(data, AS_MAX9, official(100, "2026-12-01"));
      const summary = answerSummary(data, AS_MAX9, a);
      const day = countDay(a, DAY) as string;
      const dated = `As of ${day}, ${summary}`;
      expect(dated.length).toBeGreaterThan(MAX);
      expect(a.shortForms).toEqual([]);
      const snippet = datedSnippet(summary, day, MAX, AS_MAX9.short, a.shortForms) ?? "";
      expect(snippet.length).toBeLessThanOrEqual(MAX);
      expect(dated.startsWith(snippet)).toBe(true);
      expect(snippet).toMatch(/ connected\.$/);
    });

    test("an install-sheet clause that cannot fit whole is left off whole", () => {
      const answer =
        "72 of 193 United 737 MAX 9s have Starlink (37%). 112 more being installed and 100 awaiting verification per the United fleet progress sheet.";
      expect(`${opening}${answer}`.length).toBeGreaterThan(MAX);
      expect(datedSnippet(answer, DAY, MAX, "737 MAX 9")).toBe(
        `${opening}72 of 193 United 737 MAX 9s have Starlink (37%).${TYPE_INVITATION}`
      );
    });

    // Live on 4 Dec 2026, United's 767: the one sentence that names the type
    // is too long to follow a day, and it carries the sheet's own date.
    test("a verdict whose only naming sentence cannot fit stays undated", () => {
      const data = input({
        family: "B767",
        total: 53,
        knownOther: 53,
        pipeline: pipeline({ in_mod: 0, starlink_complete: 1 }),
      });
      const a = answerFor(data, UA_767, null);
      const summary = answerSummary(data, UA_767, a);
      expect(a.kind).toBe("verifying");
      expect(summary).toContain(UA_767.short);
      expect(datedSnippet(summary, DAY, MAX, UA_767.short)).toBeNull();
    });
  });

  describe("the snippet's short forms", () => {
    const MAX = 158;
    const DAY = "Dec 4, 2026";
    const opening = `As of ${DAY}, `;
    const room = MAX - opening.length;
    const sentence = (n: number, digit = "7") => `${digit.repeat(n - 1)}.`;
    const NAME = "7";
    const breaks = /(?<=[.!?])\s+(?=[A-Z0-9])/;

    /** The description as the handler words it: the summary, the install
     * sheet's clause, and every short form either has. */
    const worded = (data: AircraftTypePageData, def: AircraftPageDef, o: OfficialCount | null) => {
      const a = answerFor(data, def, o);
      const day = countDay(a, DAY) as string;
      const clause = pipelineClauseForms(data.pipeline, a.kind, day);
      const text = `${answerSummary(data, def, a)}${clause ? ` ${clause[0]}` : ""}`;
      const forms = [...shortFormsFor(a, day), ...(clause ? [clause] : [])];
      return { a, text, forms, day, snippet: datedSnippet(text, day, MAX, def.short, forms) };
    };
    /** A sheet fetched on the snippet's own day, and one fetched before it. */
    const FETCHED_THAT_DAY = Date.parse("2026-12-04T05:00:00Z") / 1000;
    const FETCHED_BEFORE = Date.parse("2026-11-30T05:00:00Z") / 1000;
    const united = (family: string, over: Partial<AircraftTypePageData>) =>
      input({ family, checked: 0, ...over });
    const UA = (slug: string) =>
      aircraftPagesFor("UA").find((d) => d.slug === slug) as AircraftPageDef;
    const tails = (n: number) => Array.from({ length: n }, (_, i) => `N${i}`);

    test("a sentence keeps its long form while every sentence fits", () => {
      const caveat = sentence(40);
      const answer = `${sentence(30)} ${caveat}`;
      const forms: SentenceForms[] = [[caveat, "9."]];
      expect(datedSnippet(answer, DAY, MAX, NAME, forms)).toBe(
        `${opening}${answer}${TYPE_INVITATION}`
      );
    });

    test("no sentence is shortened to make room for the invitation", () => {
      const caveat = sentence(room - 30 - 1);
      const answer = `${sentence(30)} ${caveat}`;
      expect(datedSnippet(answer, DAY, MAX, NAME, [[caveat, "9."]])).toBe(`${opening}${answer}`);
    });

    test("a sentence that cannot fit long takes its longest form that fits, before the invitation", () => {
      const caveat = sentence(room - 30);
      const answer = `${sentence(30)} ${caveat}`;
      const mid = sentence(room - 31, "8");
      const forms: SentenceForms[] = [[caveat, mid, "9."]];
      expect(datedSnippet(answer, DAY, MAX, NAME, forms)).toBe(`${opening}${sentence(30)} ${mid}`);
      // One character less room, and the next form down, with the invitation
      // now that it fits behind it.
      expect(datedSnippet(answer, DAY, MAX - 1, NAME, forms)).toBe(
        `${opening}${sentence(30)} 9.${TYPE_INVITATION}`
      );
    });

    test("the last sentence gives up its words first, and an earlier one only if that is not enough", () => {
      const caveat = sentence(60, "8");
      const install = sentence(60, "9");
      const answer = `${sentence(20)} ${caveat} ${install}`;
      const forms: SentenceForms[] = [
        [caveat, "88."],
        [install, sentence(40, "9"), "99."],
      ];
      // 20 + 60 + 60 with two spaces is 142 of the 139 there is room for.
      expect(room).toBe(139);
      expect(datedSnippet(answer, DAY, MAX, NAME, forms)).toBe(
        `${opening}${sentence(20)} ${caveat} ${sentence(40, "9")}`
      );
      const longer = `${sentence(40)} ${caveat} ${install}`;
      expect(datedSnippet(longer, DAY, MAX, NAME, forms)).toBe(
        `${opening}${sentence(40)} ${caveat} 99.`
      );
      const longest = `${sentence(120)} ${caveat} ${install}`;
      expect(datedSnippet(longest, DAY, MAX, NAME, forms)).toBe(
        `${opening}${sentence(120)} 88. 99.`
      );
    });

    test("a sentence left off takes no words from the ones kept", () => {
      // The install clause fits in no form, so it is left off, and the caveat
      // before it is whole again: nothing was gained by shortening it.
      const caveat = sentence(60, "8");
      const install = sentence(90, "9");
      const answer = `${sentence(70)} ${caveat} ${install}`;
      const forms: SentenceForms[] = [
        [caveat, "88."],
        [install, sentence(70, "9")],
      ];
      expect(datedSnippet(answer, DAY, MAX, NAME, forms)).toBe(
        `${opening}${sentence(70)} ${caveat}`
      );
    });

    test("at every length: sentences in order, each in one of its forms, nothing over the limit", () => {
      const caveat = [sentence(64, "8"), sentence(36, "8")];
      const install = [sentence(59, "9"), sentence(43, "9"), sentence(24, "9")];
      let short = 0;
      let dropped = 0;
      for (let n = 10; n <= 200; n++) {
        const parts = [[sentence(n)], caveat, install];
        const snippet = datedSnippet(
          parts.map((p) => p[0]).join(" "),
          DAY,
          MAX,
          NAME,
          parts.slice(1)
        );
        if (snippet === null) {
          expect(opening.length + n).toBeGreaterThan(MAX);
          continue;
        }
        expect(snippet.length).toBeLessThanOrEqual(MAX);
        expect(clampMetaDescription(snippet)).toBe(snippet);
        const invited = snippet.endsWith(TYPE_INVITATION);
        const kept = (invited ? snippet.slice(0, -TYPE_INVITATION.length) : snippet)
          .slice(opening.length)
          .split(" ");
        // In order, each one a form of the sentence in its place.
        kept.forEach((s, i) => expect(parts[i], `${n}: ${s}`).toContain(s));
        // The most sentences that fit: the next one's shortest form would not.
        const used = opening.length + kept.join(" ").length;
        const shortest = kept.reduce((sum, _s, i) => sum + (parts[i].at(-1) as string).length, 0);
        const next = parts[kept.length]?.at(-1);
        if (next) {
          dropped++;
          expect(opening.length + shortest + kept.length + next.length).toBeGreaterThan(MAX);
        }
        // A short form only where the next longer one would not fit behind
        // those before it, with those after it at their shortest: the last
        // sentence gives up its words first.
        kept.forEach((s, i) => {
          if (s === parts[i][0]) return;
          short++;
          const longer = [
            ...kept.slice(0, i),
            parts[i][parts[i].indexOf(s) - 1],
            ...kept.slice(i + 1).map((_s, j) => parts[i + 1 + j].at(-1) as string),
          ];
          expect(opening.length + longer.join(" ").length, `${n}: ${s}`).toBeGreaterThan(MAX);
        });
        // The invitation whenever it fits behind what is kept, and only then.
        expect(invited).toBe(used + TYPE_INVITATION.length <= MAX);
      }
      expect(short).toBeGreaterThan(20);
      expect(dropped).toBeGreaterThan(20);
    });

    // The verdicts that carry a short form, with a clause from the install
    // sheet where one applies.
    const carriers: Array<[string, AircraftTypePageData, AircraftPageDef, OfficialCount | null]> = [
      [
        "listed tails behind a verified count",
        united("B737-MAX8", {
          total: 123,
          starlink: 17,
          knownOther: 104,
          listedAwaitingVerification: tails(2),
          pipeline: pipeline({ in_mod: 10, starlink_complete: 19 }),
        }),
        UA("737-max-8"),
        null,
      ],
      [
        "one listed tail on an every-one-checked type",
        united("E175", {
          total: 253,
          starlink: 251,
          unchecked: 1,
          listedAwaitingVerification: tails(1),
        }),
        UA_E175,
        null,
      ],
      [
        "a listed tail on a type that is all Starlink",
        united("E175", { total: 10, starlink: 9, listedAwaitingVerification: tails(1) }),
        UA_E175,
        null,
      ],
      [
        "a first install",
        united("B757", {
          total: 61,
          knownOther: 61,
          pipeline: pipeline({ in_mod: 1, fetched_at: FETCHED_THAT_DAY }),
        }),
        UA("757"),
        null,
      ],
      [
        "three first installs, on a sheet fetched days before",
        united("B757", {
          total: 61,
          knownOther: 61,
          pipeline: pipeline({ in_mod: 3, fetched_at: FETCHED_BEFORE }),
        }),
        UA("757"),
        null,
      ],
      [
        "installs on a type not checked yet",
        united("B787", {
          total: 10,
          unchecked: 10,
          pipeline: pipeline({ in_mod: 2, fetched_at: FETCHED_THAT_DAY }),
        }),
        UA_787,
        null,
      ],
      [
        "installs and unverified ones on the sheet",
        united("B737-MAX9", {
          total: 193,
          starlink: 72,
          unchecked: 2,
          knownOther: 119,
          pipeline: pipeline({
            in_mod: 5,
            verification_needed: 2,
            starlink_complete: 74,
            fetched_at: FETCHED_THAT_DAY,
          }),
        }),
        UA("737-max-9"),
        null,
      ],
    ];

    test.each(carriers)(
      "%s: each long form is a sentence of the answer, and a short one says no more",
      (_what, data, def, o) => {
        const { text, forms } = worded(data, def, o);
        expect(forms.length).toBeGreaterThan(0);
        const sentences = text.split(breaks);
        const numbers = (t: string) =>
          (t.replace(/\b[Oo]ne\b|\bfirst install\b/g, "1").match(/\d+/g) ?? []).map(Number).sort();
        for (const [long, ...shorter] of forms) {
          // Matched by its text: a long form that is not a sentence of the
          // answer would never be shortened, and nothing would say so.
          expect(sentences, long).toContain(long);
          expect(shorter.length).toBeGreaterThan(0);
          let longer = long;
          for (const short of shorter) {
            expect(short.length, short).toBeLessThan(longer.length);
            expect(short, short).toMatch(/^[A-Z0-9].*\.$/);
            expect(short.split(breaks).length, short).toBe(1);
            // A day in a short form is the day the long form says its sheet
            // was fetched, and it is there unless the snippet opens with it.
            const fetched = long.match(/\(fetched ([^)]*)\)/)?.[1];
            // "As of" it: the day the sheet was read, which "on" would make
            // the day of the install.
            const asOf = short.match(/ as of ([A-Z][a-z]{2} \d{1,2}, \d{4})\b/)?.[1];
            expect(asOf, short).toBe(
              fetched === undefined || fetched === DAY ? undefined : fetched
            );
            expect(short, short).not.toMatch(/ on [A-Z][a-z]{2} \d/);
            // The same figures, bar that day.
            const dateless = (t: string) => (fetched ? t.replace(fetched, "") : t);
            expect(numbers(dateless(short)), short).toEqual(numbers(dateless(long)));
            // A source it names is the long form's own, by words of its name,
            // and it never names the airline or the airline's site.
            const source =
              short.match(/ per the ([a-z ]+)\.$/)?.[1] ?? short.match(/^([A-Z][a-z ]+): /)?.[1];
            if (source) expect(long.toLowerCase(), short).toContain(source.toLowerCase());
            expect(short).not.toMatch(
              /sheet/.test(long) ? /united\.com|United|Alaska/ : /sheet|united\.com|United|Alaska/
            );
            longer = short;
          }
        }
      }
    );

    test.each(carriers)("%s: squeezed, the snippet uses the short form", (_what, data, def, o) => {
      const { text, forms, day } = worded(data, def, o);
      // Behind its own day the sheet goes undated (sheetUndatedOn).
      const undated = sheetUndatedOn(text, day);
      const dated = `As of ${day}, ${undated}`.length;
      const [long, ...shorter] = (forms.at(-1) as SentenceForms).map((f) => sheetUndatedOn(f, day));
      // One character short of the whole answer: the last sentence that has
      // a short form is the one that gives.
      const snippet = datedSnippet(text, day, dated - 1, def.short, forms) ?? "";
      expect(snippet).not.toContain(long);
      expect(snippet).toContain(shorter[0]);
      expect(snippet.length).toBeLessThan(dated);
      // With room for all of it, every sentence is the long one.
      expect(datedSnippet(text, day, dated, def.short, forms)).toBe(
        `As of ${day}, ${lowerFirst(undated)}`
      );
    });

    test("listed tails are 'more' only behind the count of verified ones", () => {
      const [behindVerified, everyOneChecked, all] = carriers.map(
        ([, data, def, o]) => answerFor(data, def, o).shortForms
      );
      expect(behindVerified).toEqual([
        [
          "2 are listed by the fleet sheet, not yet verified on united.com.",
          "2 more are listed, not yet verified.",
        ],
      ]);
      expect(everyOneChecked).toEqual([
        [
          "One is listed by the fleet sheet, not yet verified on united.com.",
          "One is listed, not yet verified.",
        ],
      ]);
      expect(all).toEqual([
        [
          "One is listed by the fleet sheet, not yet verified on united.com.",
          "One more is listed, not yet verified.",
        ],
      ]);
      const one = answerFor(
        united("CRJ550", {
          total: 104,
          starlink: 102,
          knownOther: 1,
          listedAwaitingVerification: tails(1),
        }),
        UA("crj-550"),
        null
      );
      expect(one.shortForms[0][1]).toBe("One more is listed, not yet verified.");
    });

    test("install news keeps the sheet's name where that fits, then a label, and drops it before the news", () => {
      const first = answerFor(
        ...(carriers[3].slice(1) as [AircraftTypePageData, AircraftPageDef, null])
      );
      expect(first.shortForms).toEqual([]);
      expect(shortFormsFor(first, DAY)).toEqual([
        [
          "The first install is under way per the United fleet progress sheet (fetched Dec 4, 2026).",
          "One is being installed per the progress sheet.",
          "Progress sheet: one is being installed.",
          "One is being installed.",
        ],
      ]);
      const busy = pipeline({ in_mod: 5, verification_needed: 2, fetched_at: FETCHED_THAT_DAY });
      expect(pipelineClauseForms(busy, "some", DAY)).toEqual([
        "5 more being installed and 2 awaiting verification per the United fleet progress sheet (fetched Dec 4, 2026).",
        "5 more being installed and 2 awaiting verification per the progress sheet.",
        "Progress sheet: 5 more being installed, 2 awaiting verification.",
        "5 more being installed and 2 awaiting verification.",
      ]);
      expect(
        pipelineClauseForms(
          pipeline({ in_mod: 0, verification_needed: 4, fetched_at: FETCHED_THAT_DAY }),
          "most",
          DAY
        )?.slice(2)
      ).toEqual(["Progress sheet: 4 awaiting verification.", "4 awaiting verification."]);
    });

    test("the sheet's figures behind another day say the sheet's own day", () => {
      // 19 Dec 2026: the widebody tab still read "Updated 12/10 1am", and the
      // 787's snippet put its "2 more being installed" behind "As of Dec 19,
      // 2026". Every shorter form names the tab's day; the long one names it
      // as the page's sheet line does.
      const stale = pipeline({
        in_mod: 5,
        verification_needed: 2,
        sheet_day: "2026-11-30",
        fetched_at: FETCHED_THAT_DAY,
      });
      expect(pipelineClauseForms(stale, "some", DAY)).toEqual([
        "5 more being installed and 2 awaiting verification per the United fleet progress sheet (updated Nov 30, 2026).",
        "5 more being installed and 2 awaiting verification as of Nov 30, 2026 per the progress sheet.",
        "Progress sheet: 5 more being installed, 2 awaiting verification as of Nov 30, 2026.",
        "5 more being installed and 2 awaiting verification as of Nov 30, 2026.",
      ]);
      // Behind the stamp's own day, the snippet's day stands in for it.
      expect(pipelineClauseForms(stale, "some", "Nov 30, 2026")?.slice(1)).toEqual([
        "5 more being installed and 2 awaiting verification per the progress sheet.",
        "Progress sheet: 5 more being installed, 2 awaiting verification.",
        "5 more being installed and 2 awaiting verification.",
      ]);
      // A tab with no stamp that reads, fetched before the snippet's day, says
      // when we read it.
      const unstamped = pipeline({ in_mod: 2, fetched_at: FETCHED_BEFORE });
      expect(pipelineClauseForms(unstamped, "some", DAY)).toEqual([
        "2 more being installed per the United fleet progress sheet (fetched Nov 30, 2026).",
        "2 more being installed as of Nov 30, 2026 per the progress sheet.",
        "Progress sheet: 2 more being installed as of Nov 30, 2026.",
        "2 more being installed as of Nov 30, 2026.",
      ]);
      // A description with no day of its own has only the long form to match.
      expect(pipelineClauseForms(stale, "some", null)?.[0]).toContain("(updated Nov 30, 2026)");

      // The 787's page as it read on 19 Dec 2026, nine days past its tab's
      // stamp, moved to this block's day: the tab's own day follows the page's.
      const live = united("B787", {
        total: 98,
        starlink: 4,
        knownOther: 94,
        pipeline: pipeline({ in_mod: 2, sheet_day: "2026-11-25", fetched_at: FETCHED_THAT_DAY }),
      });
      expect(worded(live, UA_787, null).snippet).toBe(
        "As of Dec 4, 2026, 4 of 98 United 787s have Starlink (4%). 2 more being installed per the United fleet progress sheet (updated Nov 25, 2026)."
      );
    });

    test("a tab stamped on the snippet's own day says that day once", () => {
      // The 787 as it read on 19 Dec 2026, its tab stamped that same day:
      // "As of Dec 19, 2026, … (updated Dec 19, 2026)" said the day twice and
      // cost the invitation, which fits once the second day is gone.
      const today = united("B787", {
        total: 98,
        starlink: 4,
        knownOther: 94,
        pipeline: pipeline({ in_mod: 2, sheet_day: "2026-12-04", fetched_at: FETCHED_THAT_DAY }),
      });
      const { text, snippet } = worded(today, UA_787, null);
      expect(text).toContain("(updated Dec 4, 2026)");
      expect(snippet).toBe(
        `As of Dec 4, 2026, 4 of 98 United 787s have Starlink (4%). 2 more being installed per the United fleet progress sheet.${TYPE_INVITATION}`
      );
      // Unstamped and fetched that day: the same, never "(fetched Dec 4, 2026)".
      const fetched = united("B787", {
        total: 98,
        starlink: 4,
        knownOther: 94,
        pipeline: pipeline({ in_mod: 2, fetched_at: FETCHED_THAT_DAY }),
      });
      expect(worded(fetched, UA_787, null).snippet).toBe(snippet);
      // Another day stays: it is the figure's own.
      expect(sheetUndatedOn(text, "Dec 5, 2026")).toBe(text);
    });

    test("the share card is cut by the sentence, never inside the sheet's day", () => {
      // A summary of 73-87 characters put a cut at a word inside "(updated
      // Dec 10, 2026)". Every length in and around that span: the card keeps
      // whole sentences, and its sheet clause names the tab's day.
      const clause = pipelineClauseForms(
        pipeline({ in_mod: 2, sheet_day: "2026-11-25", fetched_at: FETCHED_THAT_DAY }),
        "some",
        null
      ) as SentenceForms;
      expect(clause[0]).toContain("(updated Nov 25, 2026)");
      for (let n = 40; n <= 120; n++) {
        const summary = `${"7".repeat(n - 1)}.`;
        const answer = `${summary} ${clause[0]}`;
        const card = shareCardText(answer, MAX, [clause]) as string;
        expect(card.length, `${n}`).toBeLessThanOrEqual(MAX);
        expect(card, `${n}`).not.toContain("…");
        expect(card, `${n}`).toMatch(/\.$/);
        expect(card.startsWith(summary), `${n}`).toBe(true);
        const kept = card.slice(summary.length).replace(TYPE_INVITATION, "").trim();
        if (kept) {
          expect(clause, `${n}`).toContain(kept);
          expect(kept, `${n}`).toContain("Nov 25, 2026");
        }
        // What fits whole is the description as it was.
        if (answer.length + TYPE_INVITATION.length <= MAX)
          expect(card).toBe(`${answer}${TYPE_INVITATION}`);
      }
    });

    test("install news from a sheet fetched on another day says that day, never the snippet's", () => {
      // The sheet is kept for two weeks after its last fetch. "One is being
      // installed." behind today's date would date its news later than the
      // long sentence, which says when the sheet was read.
      const three = answerFor(
        ...(carriers[4].slice(1) as [AircraftTypePageData, AircraftPageDef, null])
      );
      const long =
        "The first 3 installs are under way per the United fleet progress sheet (fetched Nov 30, 2026).";
      expect(three.installNews).toEqual({ sentence: long, inMod: 3, day: "Nov 30, 2026" });
      expect(shortFormsFor(three, DAY)).toEqual([
        [
          long,
          "3 were being installed as of Nov 30, 2026 per the progress sheet.",
          "Progress sheet: 3 were being installed as of Nov 30, 2026.",
          "3 were being installed as of Nov 30, 2026.",
          "3 being installed as of Nov 30, 2026.",
        ],
      ]);
      expect(shortFormsFor(three, "Nov 30, 2026")[0].slice(1)).toEqual([
        "3 are being installed per the progress sheet.",
        "Progress sheet: 3 are being installed.",
        "3 are being installed.",
      ]);
      const [, data, def] = carriers[3];
      const one = answerFor(
        { ...data, pipeline: pipeline({ in_mod: 1, fetched_at: FETCHED_BEFORE }) },
        def,
        null
      );
      expect(shortFormsFor(one, DAY)[0].slice(1)).toEqual([
        "One was being installed as of Nov 30, 2026 per the progress sheet.",
        "Progress sheet: one was being installed as of Nov 30, 2026.",
        "One was being installed as of Nov 30, 2026.",
        "One being installed as of Nov 30, 2026.",
      ]);
      // "As of" costs three characters over the "on" it replaced. The last
      // form has no verb and is one shorter than "One was being installed on
      // Nov 30, 2026." was, so a description that fitted then keeps its news.
      const withWas =
        "As of Dec 4, 2026, not yet: 0 of 61. None of the 61 United 757s has Starlink yet (each checked on united.com). One was being installed as of Nov 30, 2026.";
      const wasOn = withWas.replace("as of Nov 30", "on Nov 30");
      expect(wasOn.length).toBe(withWas.length - 3);
      for (const room of [withWas.length - 1, wasOn.length, wasOn.length - 1]) {
        const kept = datedSnippet(
          answerSummary(data, def, one),
          DAY,
          room,
          def.short,
          shortFormsFor(one, DAY)
        );
        expect(kept).toBe(withWas.replace("One was being", "One being"));
        expect((kept as string).length).toBeLessThanOrEqual(room);
      }
      // Behind the sheet's own day there is nothing to drop: no fourth form.
      expect(shortFormsFor(one, "Nov 30, 2026")[0]).toHaveLength(4);
      // The 757's page of 4 Dec 2026, had its sheet last been read on 30 Nov.
      const summary = answerSummary(data, def, one);
      expect(datedSnippet(summary, DAY, MAX, def.short, shortFormsFor(one, DAY))).toBe(
        "As of Dec 4, 2026, not yet: 0 of 61. None of the 61 United 757s has Starlink yet (each checked on united.com). One was being installed as of Nov 30, 2026."
      );
      // The day a short form is matched against is the day the page prints.
      for (const iso of ["2026-01-01", "2026-05-05", "2026-11-30", "2027-02-28"]) {
        const sec = Date.parse(`${iso}T23:59:59Z`) / 1000;
        const a = answerFor(
          { ...data, pipeline: pipeline({ in_mod: 1, fetched_at: sec }) },
          def,
          null
        );
        expect(shortFormsFor(a, shortDate(new Date(sec * 1000).toISOString()))[0].at(-1)).toBe(
          "One is being installed."
        );
      }
    });

    test("the install sheet adds a clause only to a count, and only when it has news", () => {
      expect(pipelineClauseForms(null, "some", DAY)).toBeNull();
      expect(pipelineClauseForms(pipeline({ in_mod: 0 }), "some", DAY)).toBeNull();
      for (const kind of [
        "installing",
        "verifying",
        "none",
        "unknown",
        "not_in_programme",
      ] as const) {
        expect(pipelineClauseForms(pipeline({ in_mod: 3 }), kind, DAY), kind).toBeNull();
      }
    });

    test("how many we can name, behind the airline's earlier date, has no short form", () => {
      for (const starlink of [1, 3, 12]) {
        const data = input({
          airline: "AS",
          total: 80,
          starlink,
          equipped: starlink,
          checked: starlink,
          unchecked: 80 - starlink,
        });
        const a = answerFor(data, AS_MAX9, official(24, "2026-12-01"));
        expect(a.perAirline).toBe(true);
        expect(a.sentence).toContain(`We can name ${starlink} of them.`);
        expect(shortFormsFor(a, DAY)).toEqual([]);
      }
    });

    test("an answer with nothing to shorten carries no short form", () => {
      for (const [data, def, o] of [
        [input({ total: 10, starlink: 10 }), UA_E175, null],
        [input({ total: 10, starlink: 2, knownOther: 8 }), UA_E175, null],
        [input({ knownOther: 10 }), UA_787, null],
        [input({ airline: "AS", unchecked: 10, checked: 0 }), AS_738, official(0)],
      ] as const) {
        expect(shortFormsFor(answerFor(data, def, o), DAY)).toEqual([]);
      }
    });

    // The live pages of 4 Dec 2026 that left a sentence off behind their
    // day, by their real wording.
    test.each<[string, number, string]>([
      [
        "United's 737 MAX 8: the caveat short, the install news still left off",
        0,
        "As of Dec 4, 2026, 19 of 123 United 737 MAX 8s have Starlink (15%). 17 of them are verified against united.com. 2 more are listed, not yet verified.",
      ],
      [
        "United's E175: both caveats, the first short",
        1,
        "As of Dec 4, 2026, every one we've checked. 252 of 253 United E175s have Starlink. One is listed, not yet verified. 1 tail not checked yet.",
      ],
      [
        "United's 757: the install, by the sheet's word",
        3,
        "As of Dec 4, 2026, not yet: 0 of 61. None of the 61 United 757s has Starlink yet (each checked on united.com). One is being installed per the progress sheet.",
      ],
      [
        "United's 737 MAX 9: the install news whole, its sheet named in a label",
        6,
        "As of Dec 4, 2026, 72 of 193 United 737 MAX 9s have Starlink (37%). 2 tails not checked yet. Progress sheet: 5 more being installed, 2 awaiting verification.",
      ],
    ])("%s", (_what, at, expected) => {
      const [, data, def, o] = carriers[at];
      const { snippet, text, day } = worded(data, def, o);
      expect(`As of ${day}, ${text}`.length).toBeGreaterThan(MAX);
      expect(snippet).toBe(expected);
      expect((snippet as string).length).toBeLessThanOrEqual(MAX);
    });

    test("the sheet's figures lose its name when the characters run out", () => {
      // The 737 MAX 9 of the line above, with ten tails not checked where it has
      // two: the label fits the sheet's name to the character. With a hundred
      // there is no room for it.
      const [, two, def] = carriers[6];
      const unread = (n: number) => ({ ...two, unchecked: n, knownOther: two.knownOther + 2 - n });
      const [ten, hundred] = [unread(10), unread(100)];
      const { snippet, forms } = worded(ten, def, null);
      expect(snippet).toBe(
        "As of Dec 4, 2026, 72 of 193 United 737 MAX 9s have Starlink (37%). 10 tails not checked yet. Progress sheet: 5 more being installed, 2 awaiting verification."
      );
      expect(snippet).toHaveLength(MAX);
      expect(worded(hundred, def, null).snippet).toBe(
        "As of Dec 4, 2026, 72 of 193 United 737 MAX 9s have Starlink (37%). 100 tails not checked yet. 5 more being installed and 2 awaiting verification."
      );
      // The caveat before it is whole in each: the sheet's name never costs one.
      const clause = forms.at(-1) as SentenceForms;
      for (const data of [two, ten, hundred]) {
        const cut = worded(data, def, null).snippet as string;
        expect(cut).toContain(" not checked yet. ");
        expect(clause.slice(2).some((form) => cut.endsWith(` ${form}`))).toBe(true);
      }
    });

    test("United's CRJ550, live on 4 Dec 2026: one more listed", () => {
      const data = united("CRJ550", {
        total: 104,
        starlink: 102,
        knownOther: 1,
        listedAwaitingVerification: tails(1),
      });
      expect(worded(data, UA("crj-550"), null).snippet).toBe(
        "As of Dec 4, 2026, 103 of United's 104 CRJ550s have Starlink (>99%). 102 of them are verified against united.com. One more is listed, not yet verified."
      );
    });

    test("over a grid of counts, both airlines: every dated description keeps the cut's rules", () => {
      // The grid's sheet was fetched on 31 Aug 2026: one day is that day.
      const days = ["May 5, 2026", "Aug 31, 2026", "Dec 14, 2026"];
      const seen = { dated: 0, undated: 0, short: 0, leftOff: 0, invited: 0 };
      // The figures a sentence gives, read once for each of the grid's sentences.
      const read = new Map<string, Set<string>>();
      const figures = (t: string) => {
        const known = read.get(t);
        if (known) return known;
        const found = new Set(
          t
            .replace(/\b[Oo]ne\b|\bfirst install\b/g, "1")
            .replace(/\bnone\b/, "0")
            .match(/\d+/g)
        );
        read.set(t, found);
        return found;
      };
      // Over a million checks: an expect() costs more than what it checks here,
      // so one is made only for a check that failed, to print it.
      const holds = (ok: boolean, rule: string, where: string) => {
        if (!ok) expect(ok, `${rule}: ${where}`).toBe(true);
      };
      const check = (
        data: AircraftTypePageData,
        def: AircraftPageDef,
        a: AircraftAnswer,
        pageDay: string
      ) => {
        const day = countDay(a, pageDay) as string;
        const clause = pipelineClauseForms(data.pipeline, a.kind, day);
        const text = `${answerSummary(data, def, a)}${clause ? ` ${clause[0]}` : ""}`;
        const forms = [...shortFormsFor(a, day), ...(clause ? [clause] : [])];
        const lead = `As of ${day}, `;
        // Behind its own day the sheet goes undated (sheetUndatedOn).
        const ladder = new Map(
          forms.map((f) => f.map((x) => sheetUndatedOn(x, day))).map((f) => [f[0], f])
        );
        const all = `${lead}${lowerFirst(sheetUndatedOn(text, day))}`
          .split(breaks)
          .map((x) => ladder.get(x) ?? [x]);
        const snippet = datedSnippet(text, day, MAX, def.short, forms);
        const where = `${data.airline} ${def.slug}: ${text}`;

        // Dated exactly when the sentence that names the type can follow the day.
        const naming = all.findIndex((f) => f[0].includes(def.short));
        const throughNaming = all.slice(0, naming + 1).reduce((n, f) => n + f[0].length + 1, -1);
        const canDate = naming >= 0 && throughNaming <= MAX;
        holds((snippet !== null) === canDate, "dated when the type's name fits", where);
        if (snippet === null) {
          seen.undated++;
          return;
        }
        seen.dated++;
        const shown = `${where} -> ${snippet}`;
        holds(snippet.length <= MAX, "within the limit", shown);
        holds(snippet.endsWith("."), "ends on a full stop", shown);
        holds(snippet.includes(def.short), "names the type", shown);
        const invited = snippet.endsWith(TYPE_INVITATION);
        const body = invited ? snippet.slice(0, -TYPE_INVITATION.length) : snippet;
        // The answer's sentences in order, each in one of its own forms.
        let rest = body;
        const kept: string[] = [];
        for (const f of all) {
          const form = f.find((x) => rest === x || rest.startsWith(`${x} `));
          if (form === undefined) break;
          kept.push(form);
          rest = rest.slice(form.length).trimStart();
        }
        holds(rest === "", "only the answer's sentences, in order", shown);
        // The opening sentence, which carries the count or the verdict, whole.
        holds(kept[0] === all[0][0], "opens on the whole first sentence", shown);
        const length = (sentences: string[]) => sentences.reduce((n, x) => n + x.length + 1, -1);
        const shortest = (f: SentenceForms) => f[f.length - 1];
        // A sentence is left off only when no form of it fits behind the
        // others at their shortest.
        if (kept.length < all.length) {
          seen.leftOff++;
          const withNext = length(all.slice(0, kept.length + 1).map(shortest));
          holds(withNext > MAX, "left off only what can't fit", shown);
        }
        // A sentence is short only when its next longer form would not fit
        // with those after it at their shortest.
        kept.forEach((form, i) => {
          const at = all[i].indexOf(form);
          if (at === 0) return;
          seen.short++;
          const longer = [
            ...kept.slice(0, i),
            all[i][at - 1],
            ...all.slice(i + 1, kept.length).map(shortest),
          ];
          holds(length(longer) > MAX, "short only where the longer form can't fit", shown);
        });
        // The invitation whenever it fits behind them, and only then.
        const roomToInvite = body.length + TYPE_INVITATION.length <= MAX;
        holds(invited === roomToInvite, "invites whenever it fits", shown);
        if (invited) seen.invited++;
        // A short form gives no figure its own long sentence doesn't.
        kept.forEach((form, i) => {
          const given = figures(all[i][0]);
          for (const n of figures(form)) holds(given.has(n), `${n} is in the long form`, shown);
        });
      };

      for (const def of aircraftPagesFor("UA")) {
        for (const total of [9, 61, 123, 253]) {
          for (const listed of [0, 1, 2, 12]) {
            for (const unchecked of [0, 1, 6, total - listed]) {
              for (const starlink of new Set([
                0,
                1,
                Math.floor(total / 2),
                total - listed - unchecked,
              ])) {
                if (starlink < 0 || starlink + listed + unchecked > total) continue;
                for (const [in_mod, verification_needed, starlink_complete] of [
                  [0, 0, 0],
                  [1, 0, 0],
                  [3, 0, 0],
                  [10, 0, 2],
                  [5, 2, 0],
                  [25, 12, 0],
                  [0, 4, 1],
                ]) {
                  const sheet =
                    in_mod + verification_needed + starlink_complete > 0
                      ? pipeline({ in_mod, verification_needed, starlink_complete })
                      : null;
                  // Every tail in one bucket, as the page's data has them.
                  const knownOther = total - starlink - listed - unchecked;
                  const data = input({
                    family: def.family,
                    total,
                    starlink,
                    unchecked,
                    knownOther,
                    checked: starlink + knownOther,
                    listedAwaitingVerification: tails(listed),
                    pipeline: sheet,
                  });
                  const a = answerFor(data, def, null);
                  for (const day of days) check(data, def, a, day);
                }
              }
            }
          }
        }
      }
      for (const def of aircraftPagesFor("AS")) {
        for (const total of [6, 20, 80, 93, 180]) {
          for (const starlink of [0, 1, 7, total]) {
            if (starlink > total) continue;
            for (const count of [null, 0, 4, 24, total - 1, total, total + 3]) {
              for (const all of [false, true]) {
                if (count === null && all) continue;
                const data = input({
                  airline: "AS",
                  family: def.family,
                  total,
                  starlink,
                  checked: starlink,
                  unchecked: total - starlink,
                });
                // The airline's own date leads its figure: a short day and a long one.
                for (const asOf of count === null ? [null] : ["2026-12-01", "2026-10-26"]) {
                  const o = asOf === null ? null : official(count as number, asOf, all);
                  const a = answerFor(data, def, o);
                  for (const day of days) check(data, def, a, day);
                }
              }
            }
          }
        }
      }
      // The grid reaches every outcome, so none of the rules above is idle.
      for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(50);
    });

    test("with no short forms handed over, the cut is the one before them", () => {
      const [, data, def, o] = carriers[0];
      const { text, day } = worded(data, def, o);
      expect(datedSnippet(text, day, MAX, def.short)).toBe(
        `As of Dec 4, 2026, 19 of 123 United 737 MAX 8s have Starlink (15%). 17 of them are verified against united.com.${TYPE_INVITATION}`
      );
    });
  });

  test("a count short of our list still gets its share in the summary", () => {
    const data = input({ airline: "AS", total: 20, starlink: 7, checked: 7, unchecked: 13 });
    const a = answerFor(data, AS_MAX8, official(12));
    expect(a.rosterShort).toBe(false);
    expect(answerSummary(data, AS_MAX8, a)).toMatch(
      /^12 of 20 Alaska 737 MAX 8s have Starlink \(60%\), per Alaska\./
    );
  });

  test("a plane that joins our list never enters the airline's own figure", () => {
    const theirs = official(12, "2026-12-01", false, 20);
    const on = (total: number, starlink = 7) => {
      const data = input({ airline: "AS", total, starlink, checked: 7, unchecked: total - 7 });
      const a = answerFor(data, AS_MAX8, theirs);
      const faq = aircraftTypeFaq(data, AS_MAX8, [], theirs)[0].a;
      const texts = [answerSummary(data, AS_MAX8, a), aircraftTypeTitle(data, AS_MAX8, a), faq];
      return { a, texts: [...texts, a.headline, a.sentence, a.shareLine ?? ""] };
    };
    const before = on(20);
    const after = on(24);
    expect(after.a.headline).toBe("12 of 20 (60%), per Alaska.");
    expect(after.a.sentence).toContain("Alaska reports 12 of 20 Boeing 737 MAX 8s connected.");
    expect(after.a.shareLine).toBe(before.a.shareLine);
    expect(answerChipFigure(after.a)).toEqual({ figure: "60%", share: 0.6 });
    for (const text of after.texts) expect(text).not.toMatch(/of (its |Alaska's )?24\b|50%/);
    // Our own list is said as ours, and only where the two differ.
    expect(after.a.sentence).toContain("We list 24 Boeing 737 MAX 8s.");
    expect(before.texts.join(" ")).not.toContain("We list");
    // Once we name more than the airline counts, the figure and its base are ours.
    expect(on(24, 13).a.headline).toBe("13 of 24 (54%).");
  });

  test("a complete type: a new plane of ours leaves the airline's figure, a missing one changes nothing", () => {
    const theirs = official(20, "2026-12-01", true, 20);
    const on = (total: number) =>
      answerFor(input({ airline: "AS", total, starlink: 0, checked: 0 }), AS_MAX8, theirs);
    expect(on(21).headline).toBe("20 of 20 (100%), per Alaska.");
    expect(on(21).sentence).toContain("We list 21 Boeing 737 MAX 8s.");
    for (const total of [20, 19]) {
      expect(on(total)).toMatchObject({ kind: "all", effective: total, outOf: total });
    }
  });

  test("a typed count of the airline's carries the airline's own total", () => {
    for (const [code, defs] of Object.entries(AIRCRAFT_PAGES)) {
      for (const def of defs) {
        const typed = officialCountFor(code, def.slug);
        if (!typed || typed.count === 0) continue;
        expect(typed.total ?? 0, def.slug).toBeGreaterThanOrEqual(typed.count);
      }
    }
  });

  test("an official count without 'all' never becomes 'every one' on a short roster", () => {
    const a = answerFor(
      input({ airline: "AS", total: 12, starlink: 7, checked: 7, unchecked: 5 }),
      AS_MAX8,
      official(12)
    );
    expect(a.kind).not.toBe("all");
    expect(a.rosterShort).toBe(true);
    expect(`${a.headline} ${a.sentence} ${a.shareLine}`).not.toMatch(/every one|100%|of its 12/i);
    expect(aircraftTypeTitle({ airline: "AS", total: 12, starlink: 7 }, AS_MAX8, a)).not.toMatch(
      /All|of 12/
    );
    const stated = answerFor(
      input({ airline: "AS", total: 92, starlink: 90, checked: 90, unchecked: 2 }),
      AS_E175,
      official(93, "2026-08-28", true)
    );
    expect(stated.kind).toBe("all");
    expect(aircraftTypeTitle({ airline: "AS", total: 92, starlink: 90 }, AS_E175, stated)).toMatch(
      /Yes, Every One$/
    );
  });

  test("'every one we've checked' needs the checked tails to cover the type", () => {
    const a = answerFor(input({ total: 21, starlink: 1, checked: 1, unchecked: 20 }), UA_787, null);
    expect(a.kind).toBe("some");
    expect(a.headline).toMatch(/^1 of 21\b/);
    expect(a.sentence).toContain("20 tails not checked yet");
  });

  test("a lone equipped tail reads in the singular", () => {
    const data = input({
      total: 173,
      starlink: 1,
      checked: 172,
      knownOther: 171,
      unchecked: 1,
      providers: { starlink: 1, viasat: 171, unknown: 1 } as Record<WifiProvider, number>,
    });
    const a = answerFor(data, UA_787, null);
    expect(a.headline).toBe("1 of 173 (<1%).");
    expect(answerSummary(data, UA_787, a)).toMatch(/^1 of 173 United 787s has Starlink/);
    const faq = aircraftTypeFaq(data, UA_787, [], null, { freeAccess: "Yes, free for all." });
    const text = faq.map((f) => f.a).join(" ");
    expect(text).toContain("the one equipped United 787:");
    expect(text).toContain("1 has Starlink");
    expect(text).not.toMatch(/\b1 have\b|1 equipped/);
  });
});

describe("serve and render", () => {
  for (const [code, host] of TENANTS) {
    test(`${code}: every served page renders its counts, canonical, and structured data`, async () => {
      const served = await servedDefs(code, host);
      expect(served.length).toBeGreaterThan(0);
      const summary = (await (await get("/api/fleet-summary", host)).json()) as {
        airlines: Array<{
          code: string;
          families: Array<{ family: string; installed: number; total: number }>;
        }>;
      };
      const families = summary.airlines.find((a) => a.code === code)?.families ?? [];
      const sitemap = await sitemapPaths(host);

      for (const def of served) {
        const path = `/fleet/${def.slug}`;
        const html = await (await get(path, host)).text();
        const canonical = `https://${host}${path}`;
        expect(html).toContain(`<link rel="canonical" href="${canonical}"`);
        expect(html.match(/<h1[\s>]/g)?.length).toBe(1);
        expect(html).toContain('id="answer"');

        const fam = families.find((f) => f.family === def.family);
        expect(fam, def.slug).toBeDefined();
        expect(html).toContain(`data-equipped="${fam?.installed}"`);
        expect(html).toContain(`data-total="${fam?.total}"`);

        const blocks = jsonLd(html);
        const crumb = blocks.find((b) => b["@type"] === "BreadcrumbList") as {
          itemListElement: Array<{ item: string }>;
        };
        expect(crumb.itemListElement.at(-1)?.item).toBe(canonical);

        const indexed = sitemap.has(path);
        expect(html.includes('content="noindex, follow"'), def.slug).toBe(!indexed);
        const faqLd = blocks.find((b) => b["@type"] === "FAQPage") as
          | { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> }
          | undefined;
        expect(Boolean(faqLd), def.slug).toBe(indexed);
        const visibleQuestions = html.match(/<dt class="font-semibold text-primary">/g) ?? [];
        expect(visibleQuestions.length).toBeGreaterThanOrEqual(2);
        expect(visibleQuestions.length).toBeLessThanOrEqual(5);
        if (faqLd) {
          expect(faqLd.mainEntity.length).toBe(visibleQuestions.length);
          for (const q of faqLd.mainEntity) {
            expect(unescapeHtml(html)).toContain(q.name);
            expect(q.acceptedAnswer.text).toContain(def.short);
            expect(q.acceptedAnswer.text).toMatch(/\d/);
          }
        }

        // One freshness story per URL: the sitemap's lastmod is the page's own.
        if (indexed) {
          const webPage = blocks.find((b) => b["@type"] === "WebPage") as { dateModified?: string };
          expect(webPage.dateModified, def.slug).toBe(sitemap.get(path));
        }

        // Bun.serve drops HEAD bodies on the wire; the handler just must not 405.
        expect((await get(path, host, { method: "HEAD" })).status).toBe(200);
      }
      expect([...sitemap.keys()].some((p) => p.startsWith("/fleet/"))).toBe(true);
    });

    test(`${code}: every served page's FAQ answers carry the type and a number`, () => {
      for (const def of aircraftPagesFor(code)) {
        const d = getAircraftTypePageData(snap, code, def.slug);
        if (!d) continue;
        const faq = aircraftTypeFaq(
          d,
          def,
          typeFactsFor(code, def.slug),
          officialCountFor(code, def.slug),
          {
            freeAccess: "Yes — free for members.",
          }
        );
        expect(faq.length).toBeGreaterThanOrEqual(1);
        expect(faq.length).toBeLessThanOrEqual(5);
        for (const item of faq) {
          expect(item.a, `${def.slug}: ${item.q}`).toContain(def.short);
          expect(item.a, `${def.slug}: ${item.q}`).toMatch(/\d/);
        }
      }
    });
  }
});

// ── 7. redirects and 404s ───────────────────────────────────────────────────

describe("redirects and 404s", () => {
  test("case, trailing slash and a served alias 301 to the canonical", async () => {
    const [def] = await servedDefs("UA", UA);
    const canonical = `https://${UA}/fleet/${def.slug}`;
    for (const p of [
      `/fleet/${def.slug.toUpperCase()}`,
      `/fleet/${def.slug}/`,
      `/fleet/${def.aliases[0]}?utm=x`,
    ]) {
      const res = await get(p, UA);
      expect(res.status, p).toBe(301);
      expect(res.headers.get("Location"), p).toBe(canonical);
    }
    const bare = await get("/fleet/", UA);
    expect(bare.status).toBe(301);
    expect(bare.headers.get("Location")).toBe(`https://${UA}/fleet`);
  });

  test("ambiguous, unknown, nested and unserved segments 404 without a Location", async () => {
    for (const [p, host] of [
      ["/fleet/737-8", UA],
      ["/fleet/zzz", UA],
      ["/fleet/737-800/x", UA],
      ["/fleet/crj-700", UA],
      ["/fleet/a320", AS],
      ["/fleet/737-700", AS],
    ] as const) {
      const res = await get(p, host);
      expect(res.status, `${host}${p}`).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
    }
  });

  test("an alias of an unserved type 404s instead of redirecting", async () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < MIN_TYPE_TAILS - 1; i++) {
      addFleet(db, `N${i}Q`, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    }
    const small = createApp(db);
    const res = await small.dispatch(req("/fleet/erj-175", UA));
    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    db.close();
  });

  test("POST is 405", async () => {
    const [def] = await servedDefs("UA", UA);
    expect((await get(`/fleet/${def.slug}`, UA, { method: "POST" })).status).toBe(405);
  });
});

// ── 8. tenant isolation ────────────────────────────────────────────────────

describe("tenant isolation", () => {
  test("the hub serves, links and advertises no type pages", async () => {
    expect((await get("/fleet/737-800", HUB)).status).toBe(404);
    for (const p of ["/sitemap.xml", "/llms.txt", "/fleet"]) {
      // The registry's rows may link a tail to its page on the airline's own
      // site; no other path under /fleet/ belongs on the hub.
      const body = (await (await get(p, HUB)).text()).replace(
        new RegExp(`https://(${UA}|${AS})/fleet/N[A-Z0-9]+"`, "g"),
        ""
      );
      expect(body, p).not.toContain("/fleet/");
    }
  });

  test("Alaska pages never borrow United's evidence or the group-wide figure", async () => {
    for (const def of await servedDefs("AS", AS)) {
      const html = await (await get(`/fleet/${def.slug}`, AS)).text();
      for (const bad of ["united.com", "Unknown", "50 mainline"]) {
        expect(html, `${def.slug}: ${bad}`).not.toContain(bad);
      }
      if (def.family !== "E175") {
        expect(html, def.slug).toMatch(/updated [A-Z][a-z]{2} \d{1,2}, \d{4}/);
      }
    }
  });
});

// ── 9–15. synthetic data paths ─────────────────────────────────────────────

const NOW = Math.floor(Date.now() / 1000);

function vlog(
  db: Database,
  tail: string,
  fn: string,
  checkedAt: number,
  provider = "Starlink",
  airline = "UA"
) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error, airline)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    tail,
    airline === "AS" ? "alaska" : "united",
    checkedAt,
    provider === "Starlink" ? 1 : 0,
    provider,
    fn,
    airline
  );
}

function listing(
  db: Database,
  tail: string,
  day: string,
  gid: string | null = "4",
  airline = "UA"
) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, airline)
     VALUES ('ERJ-175', 'StrLnk', ?, ?, ?, 'SkyWest', 'express', ?)`
  ).run(gid, day, tail, airline);
}

/** Five E175s: two Starlink, one Viasat-verified negative, one unchecked, one None. */
function e175Fleet(db: Database) {
  addFleet(db, "N101SY", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
  addFleet(db, "N102SY", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
  addFleet(db, "N103SY", "negative", { aircraftType: "ERJ-175", verifiedWifi: "Viasat" });
  addFleet(db, "N104SY", "unknown", { aircraftType: "E175SC", verifiedWifi: null });
  addFleet(db, "N105SY", "negative", { aircraftType: "E175SC", verifiedWifi: "None" });
}

describe("listed-but-unconfirmed tails (synthetic)", () => {
  /** e175Fleet plus one tail the sheet lists and the verifier hasn't reached. */
  function withListedTail(): Database {
    const db = makeSyntheticDb();
    e175Fleet(db);
    listing(db, "N101SY", "2026-06-01");
    listing(db, "N102SY", "2026-06-01");
    addFleet(db, "N199SY", "unknown", { aircraftType: "ERJ-175", verifiedWifi: null });
    listing(db, "N199SY", "2026-06-02");
    return db;
  }

  test("it renders in its own Starlink bucket, inside the family's equipped count", () => {
    const db = withListedTail();
    const page = getFleetPageData(db, ["UA"]);
    const listed = page.allTails.find((t) => t.tail === "N199SY");
    expect(listed?.provider).toBe("starlink_listed");
    for (const fam of page.families) {
      const confirmed = fam.tails.filter((t) => t.provider === "starlink").length;
      const reported = fam.tails.filter((t) => t.provider === "starlink_listed").length;
      expect(confirmed + reported, fam.family).toBe(fam.starlink);
    }
    expect(page.families.reduce((s, f) => s + f.starlink, 0)).toBe(page.totalStarlink);
    db.close();
  });

  test("the type page leads with the roster count and says the tail is unconfirmed", () => {
    const db = withListedTail();
    const page = getFleetPageData(db, ["UA"]);
    const fam = page.families.find((f) => f.family === "E175");
    const d = getAircraftTypePageData(db, "UA", "e175");
    expect(d?.equipped).toBe(fam?.starlink);
    expect(d?.starlink).toBeLessThan(fam?.starlink as number);
    expect(d?.listedAwaitingVerification).toEqual(["N199SY"]);
    const def = aircraftPagesFor("UA").find((x) => x.slug === "e175") as AircraftPageDef;
    const answer = answerFor(d as AircraftTypePageData, def, null);
    expect(answer.effective).toBe(fam?.starlink);
    expect(answer.sentence).toContain("not yet verified on united.com");
    db.close();
  });
});

describe("pipeline rows versus the equipped flag (synthetic)", () => {
  const pipelineRow = (db: Database, tail: string, state: string) =>
    db
      .query(
        `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location, fetched_at)
         VALUES ('UA', 'express', 'E7W', ?, ?, 'MLB', 1)`
      )
      .run(tail, state);

  test("an equipped tail is never shown in a mod line; a pending one still is", () => {
    const db = makeSyntheticDb();
    e175Fleet(db);
    listing(db, "N101SY", "2026-06-01");
    pipelineRow(db, "N101SY", "in_mod");
    pipelineRow(db, "N104SY", "in_mod");
    const page = getFleetPageData(db, ["UA"]);
    const shown = page.progressTails.map((r) => r.tail);
    expect(shown).not.toContain("N101SY");
    expect(shown).toContain("N104SY");
    db.close();
  });

  test("every pipeline row the pages show is a tail we do not count as equipped", () => {
    const equipped = new Set(
      getFleetPageData(snap, ["UA"])
        .allTails.filter((t) => t.provider === "starlink" || t.provider === "starlink_listed")
        .map((t) => t.tail)
    );
    const shown = getFleetPageData(snap, ["UA"]).progressTails;
    for (const r of shown) expect(equipped.has(r.tail), r.tail).toBe(false);
  });
});

describe("routes and flight numbers (synthetic)", () => {
  test("only Starlink tails of the family fly the routes; hrefs all serve", () => {
    const db = makeSyntheticDb();
    e175Fleet(db);
    addFleet(db, "N200AS", "confirmed", {
      airline: "AS",
      aircraftType: "ERJ-175",
      verifiedWifi: "Starlink",
    });
    // Routes count equipped departures (starlink_planes + equippedFilter), the
    // same predicate as every other departure count.
    addPlane(db, "N101SY", "Starlink", { aircraft: "ERJ-175" });
    addPlane(db, "N103SY", "Viasat", { aircraft: "ERJ-175" });
    addPlane(db, "N200AS", "Starlink", { aircraft: "ERJ-175", airline: "AS" });
    addFlight(db, "N101SY", "UA5001", "DEN", NOW + 3600, { arrivalAirport: "ASE" });
    addFlight(db, "N101SY", "UA5002", "ASE", NOW + 7200, { arrivalAirport: "DEN" });
    addFlight(db, "N103SY", "UA5003", "ORD", NOW + 3600, { arrivalAirport: "MSN" });
    addFlight(db, "N200AS", "AS2001", "SEA", NOW + 3600, { arrivalAirport: "PDX", airline: "AS" });
    const d = getAircraftTypePageData(db, "UA", "e175");
    expect(d).not.toBeNull();
    const pairs = d?.routes.map((r) => `${r.origin}-${r.destination}`) ?? [];
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs).not.toContain("ORD-MSN");
    expect(pairs).not.toContain("SEA-PDX");
    const served = new Set(
      getSitemapRoutes(db, "UA").map((r) => `/route-planner/${r.origin}/${r.destination}`)
    );
    for (const r of d?.routes ?? []) if (r.href) expect(served.has(r.href)).toBe(true);
    db.close();
  });

  test("flight numbers are canonical, served, and mostly this type's", () => {
    const db = makeSyntheticDb();
    e175Fleet(db);
    addFlight(db, "N101SY", "UA5001", "DEN", NOW + 3600, { arrivalAirport: "ASE" });
    addFlight(db, "N101SY", "UA0061", "DEN", NOW + 3600, { arrivalAirport: "ASE" });
    addFleet(db, "N37500", "confirmed", {
      aircraftType: "Boeing 737-824",
      verifiedWifi: "Starlink",
    });
    for (let day = 0; day < 4; day++) {
      vlog(db, "N101SY", "UA5001", NOW - day * 86400);
      vlog(db, "N102SY", "UA0061", NOW - day * 86400);
      // UA9 flies mostly on a 737 — must not be listed as "usually an E175".
      vlog(db, "N37500", "UA9", NOW - day * 86400);
    }
    vlog(db, "N101SY", "UA9", NOW);
    const d = getAircraftTypePageData(db, "UA", "e175");
    const fns = d?.flightNumbers.map((f) => f.flightNumber) ?? [];
    expect(fns).toContain("UA5001");
    expect(fns).toContain("UA61");
    expect(fns).not.toContain("UA9");
    const served = new Set(
      getSitemapFlights(db, "UA").map((f) => `/check-flight/${f.flight_number}`)
    );
    for (const f of d?.flightNumbers ?? []) expect(served.has(f.href)).toBe(true);
    db.close();
  });

  test("an Alaska operating-carrier number is linked in its marketed form or not at all", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 5; i++) {
      addFleet(db, `N60${i}QX`, "confirmed", {
        airline: "AS",
        aircraftType: "Embraer E175LR",
        verifiedWifi: "Starlink",
      });
    }
    addFlight(db, "N600QX", "QX2117", "SEA", NOW + 3600, { arrivalAirport: "PDX", airline: "AS" });
    for (const [tail, fn] of [
      ["N600QX", "QX2117"],
      ["N601QX", "OO4123"],
      ["N602QX", "QX2200"],
    ]) {
      vlog(db, tail, fn, NOW, "Starlink", "AS");
    }
    const d = getAircraftTypePageData(db, "AS", "e175");
    expect(d?.flightNumbersScope).toBe("starlink_only");
    const fns = d?.flightNumbers.map((f) => f.flightNumber) ?? [];
    expect(fns).toContain("AS2117");
    for (const fn of fns) expect(fn).toMatch(/^AS\d+$/);
    db.close();
  });
});

describe("first-seen and lastmod (synthetic)", () => {
  test("a mass-write day is invisible to first-seen, recent installs and lastmod", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 100; i++) {
      const tail = `N${300 + i}YX`;
      addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
      listing(db, tail, "2025-12-03", "13");
    }
    // Organic rows on ordinary days, including one for a mass-imported tail.
    listing(db, "N300YX", "2026-03-01");
    listing(db, "N301YX", "2026-04-10");
    listing(db, "N302YX", "2026-05-20");
    for (let d = 1; d <= 20; d++) {
      const tail = `N${500 + d}YX`;
      addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
      listing(db, tail, `2026-02-${String(d).padStart(2, "0")}`);
    }
    const data = getAircraftTypePageData(db, "UA", "e175");
    expect(data?.recentInstalls.every((r) => r.date !== "2025-12-03")).toBe(true);
    expect(data?.firstSeen).not.toBe("2025-12-03");
    expect(data?.lastmodIso).toBe("2026-05-20T00:00:00.000Z");
    db.close();
  });

  test("a listing dated on a mass-write day still counts as awaiting verification", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 100; i++) {
      const tail = `N${300 + i}YX`;
      addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
      listing(db, tail, "2025-12-03", "13");
    }
    addFleet(db, "N499YX", "unknown", { aircraftType: "ERJ-175", verifiedWifi: null });
    listing(db, "N499YX", "2025-12-03", "13");
    const data = getAircraftTypePageData(db, "UA", "e175");
    expect(data?.listedAwaitingVerification).toContain("N499YX");
    expect(data?.firstSeen).toBeNull();
    db.close();
  });

  test("other families' pipeline events never move a family's lastmod", () => {
    const build = (events: number) => {
      const db = makeSyntheticDb();
      e175Fleet(db);
      listing(db, "N101SY", "2026-06-01");
      for (let i = 0; i < 6; i++) {
        addFleet(db, `N7${i}800`, "negative", {
          aircraftType: "Boeing 737-824",
          verifiedWifi: "Viasat",
        });
      }
      for (let i = 0; i < events; i++) {
        db.query(
          `INSERT INTO pipeline_events (airline, tail, type_code, segment, event, mod_location, observed_at)
           VALUES ('UA', ?, '738', 'mainline_nb', 'entered_mod', 'MLB', ?)`
        ).run(`N7${i % 6}800`, NOW - i * 60);
      }
      const e175 = getAircraftTypePageData(db, "UA", "e175")?.lastmodIso;
      const b738 = getAircraftTypePageData(db, "UA", "737-800")?.lastmodIso;
      db.close();
      return { e175, b738 };
    };
    const quiet = build(0);
    const busy = build(20);
    expect(busy.e175).toBe(quiet.e175);
    expect(quiet.b738).toBeUndefined();
    expect(busy.b738).toBeDefined();
  });

  test("a bulk-only family has no lastmod and publishes no dateModified", async () => {
    const db = makeSyntheticDb();
    e175Fleet(db);
    listing(db, "N101SY", "2026-06-01", "as_seed");
    listing(db, "N102SY", "2026-06-01", "flyertalk_ua");
    expect(getAircraftTypePageData(db, "UA", "e175")?.lastmodIso).toBeUndefined();
    const html = await (await createApp(db).dispatch(req("/fleet/e175", UA))).text();
    const webPage = jsonLd(html).find((b) => b["@type"] === "WebPage");
    expect(webPage && "dateModified" in webPage).toBe(false);
    db.close();
  });
});

describe("pipeline (synthetic)", () => {
  function withSheet(fetchedAt: number) {
    const db = makeSyntheticDb();
    for (let i = 0; i < 6; i++) {
      addFleet(db, `N2${i}954`, "negative", {
        aircraftType: "Boeing 787-9 Dreamliner",
        verifiedWifi: "Panasonic",
      });
    }
    vlog(db, "N20954", "UA1", NOW, "Panasonic");
    db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
         verification_needed, sheet_updated, fetched_at)
       VALUES ('UA', 'mainline_wb', '788', 12, 0, 1, 0, '8/29 1am', ?)`
    ).run(fetchedAt);
    return db;
  }

  test("a fresh in-mod install makes an all-checked zero-Starlink type 'installing'", () => {
    const db = withSheet(NOW - 86400);
    const d = getAircraftTypePageData(db, "UA", "787");
    expect(d?.pipeline?.in_mod).toBe(1);
    const a = answerFor(d as AircraftTypePageData, UA_787, null);
    expect(a.kind).toBe("installing");
    expect(a.indexable).toBe(true);
    db.close();
  });

  test("a sheet 14+ days older than the verifier's clock is dropped", () => {
    const db = withSheet(NOW - 15 * 86400);
    const d = getAircraftTypePageData(db, "UA", "787");
    expect(d?.pipeline).toBeNull();
    expect(answerFor(d as AircraftTypePageData, UA_787, null).kind).toBe("none");
    db.close();
  });

  test("variants that don't cover every tail are dropped, not shown partial", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 5; i++) {
      addFleet(db, `N7${i}UA`, "negative", {
        aircraftType: "Boeing 777-222",
        verifiedWifi: "Panasonic",
      });
    }
    addFleet(db, "N79UA", "negative", { aircraftType: "Boeing 777", verifiedWifi: "Panasonic" });
    expect(getAircraftTypePageData(db, "UA", "777")?.variants).toBeNull();
    db.close();
  });
});

describe("degradation and cache (snapshot)", () => {
  test("Alaska has no organic first-seen history and no pipeline", () => {
    for (const def of aircraftPagesFor("AS")) {
      const d = getAircraftTypePageData(snap, "AS", def.slug);
      if (!d) continue;
      expect(d.pipeline).toBeNull();
      expect(d.listedAwaitingVerification).toEqual([]);
    }
  });

  test("sections render iff their data is non-empty", async () => {
    for (const [code, host] of TENANTS) {
      for (const def of await servedDefs(code, host)) {
        const d = getAircraftTypePageData(snap, code, def.slug) as AircraftTypePageData;
        const html = await (await get(`/fleet/${def.slug}`, host)).text();
        expect(html.includes(">Recently added</h2>"), def.slug).toBe(d.recentInstalls.length > 0);
        expect(html.includes("install pipeline"), def.slug).toBe(d.pipeline !== null);
        expect(html.includes("fly in the next 48 hours"), def.slug).toBe(d.routes.length > 0);
      }
    }
  });

  test("a second read within the TTL is the same object", () => {
    const [def] = aircraftPagesFor("UA");
    const a = getAircraftTypePageData(snap, "UA", def.slug);
    expect(getAircraftTypePageData(snap, "UA", def.slug)).toBe(a);
  });
});

describe("registry features", () => {
  test("only United and Alaska serve type pages", () => {
    const on = Object.values(SITES)
      .filter((s) => s.features.aircraftPages)
      .map((s) => s.scope)
      .sort();
    expect(on).toEqual(["AS", "UA"]);
    for (const code of on) expect(AIRLINES[code]).toBeDefined();
  });
});
