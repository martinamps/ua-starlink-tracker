/**
 * /fleet?q=: one box for a tail, a type or a flight number.
 *
 * The resolver is pinned on synthetic deps (every United type page served, a
 * made-up tail list), so each rule holds whatever the snapshot carries; the
 * routing is pinned on the snapshot, with tails and types read from the page
 * itself rather than named here.
 */
import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { aircraftPagesFor } from "../src/airlines/aircraft-pages";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { conversionsFor } from "../src/airlines/type-conversions";
import { createApp } from "../src/server/app";
import {
  FLEET_QUERY_MAX,
  type FleetSearchDeps,
  TAIL_PREFIX_LIMIT,
  resolveFleetQuery,
} from "../src/server/fleet-search";
import { openSnapshot, req } from "./helpers";

const TAILS = ["N101UA", "N102UA", "N37252", "N37253", "N130SY", "A7-BEA"];
const deps = (over: Partial<FleetSearchDeps> = {}): FleetSearchDeps => ({
  pinned: AIRLINES.UA,
  types: aircraftPagesFor("UA"),
  tailUrl: (typed) => {
    const t = typed.startsWith("N") ? typed : `N${typed}`;
    return TAILS.includes(t) ? `https://unitedstarlinktracker.com/fleet/${t}` : null;
  },
  tails: TAILS,
  listedTailHref: (t) => `/fleet/${t}`,
  ...over,
});
/** ASCII as a CJK keyboard's fullwidth forms ("UA 123" → "ＵＡ　１２３"). */
const fullwidth = (s: string) =>
  s.replace(/[!-~ ]/g, (c) =>
    c === " " ? "\u3000" : String.fromCharCode(c.charCodeAt(0) + 0xfee0)
  );
const go = (q: string, d = deps()) => {
  const r = resolveFleetQuery(q, d);
  return r.kind === "go" ? r.href : r;
};

describe("resolveFleetQuery: tails", () => {
  test("a tail, any case, with or without the N, lands on its page", () => {
    for (const q of ["N130SY", "n130sy", "130SY", " 130-sy "]) {
      expect(go(q)).toBe("https://unitedstarlinktracker.com/fleet/N130SY");
    }
  });

  test("a listed tail spelled without its hyphen goes to its row", () => {
    expect(go("a7bea")).toBe("/fleet/A7-BEA");
  });

  test("the start of a tail lists the tails it starts, bounded", () => {
    const r = resolveFleetQuery("N372", deps());
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.partial).toBe(true);
    expect(r.hits.map((h) => h.label)).toEqual(["N37252", "N37253"]);
    const many = Array.from({ length: 60 }, (_, i) => `N70${String(i).padStart(3, "0")}`);
    const big = resolveFleetQuery("N7", deps({ tails: many, tailUrl: () => null }));
    // Two characters list nothing; three list at most the cap.
    expect(big.kind).toBe("none");
    const capped = resolveFleetQuery("N70", deps({ tails: many, tailUrl: () => null }));
    expect(capped).toMatchObject({ kind: "list", partial: true, total: 60 });
    expect(capped.kind === "list" && capped.hits.length).toBe(TAIL_PREFIX_LIMIT);
  });

  test("N and digits stay a tail, never flight N1", () => {
    const r = resolveFleetQuery("N12345", deps({ pinned: null, types: [] }));
    expect(r.kind).toBe("none");
  });
});

describe("resolveFleetQuery: types", () => {
  test("a type by slug, name, short name or alias lands on its page", () => {
    const max8 = aircraftPagesFor("UA").find((d) => d.family === "B737-MAX8");
    expect(max8).toBeDefined();
    for (const q of ["737 MAX 8", "Boeing 737 MAX 8", "737max8", max8?.slug ?? ""]) {
      expect(go(q)).toBe(`/fleet/${max8?.slug}`);
    }
  });

  test("a two-way name offers both pages", () => {
    const r = resolveFleetQuery("737-8", deps());
    expect(r.kind).toBe("list");
    expect(r.kind === "list" && r.hits.every((h) => h.kind === "type")).toBe(true);
    expect(r.kind === "list" && r.hits.length).toBe(2);
  });

  test("a word out of a type's name lists the types it names, any case or spacing", () => {
    const maxes = aircraftPagesFor("UA").filter((d) => /MAX/.test(d.family));
    expect(maxes.length).toBeGreaterThan(1);
    for (const q of ["max", "MAX", "  Max ", "737 max", "max 737", "boeing max"]) {
      const r = resolveFleetQuery(q, deps());
      expect(r.kind, q).toBe("list");
      if (r.kind !== "list") continue;
      expect(r.partial, q).toBe(false);
      expect(r.hits.map((h) => h.href).sort(), q).toEqual(
        maxes.map((d) => `/fleet/${d.slug}`).sort()
      );
      expect(r.hits.every((h) => h.kind === "type")).toBe(true);
    }
  });

  test("a name word that fits one type is still a list, never a silent hop", () => {
    const neo = aircraftPagesFor("UA").filter((d) => /neo/i.test(d.name));
    expect(neo.length).toBe(1);
    const r = resolveFleetQuery("neo", deps());
    expect(r).toMatchObject({ kind: "list", partial: false, total: 1 });
    expect(r.kind === "list" && r.hits[0].href).toBe(`/fleet/${neo[0].slug}`);
    // Only one MAX page served: "max" offers it, and does not pick it.
    const one = aircraftPagesFor("UA").filter((d) => d.family === "B737-MAX9");
    expect(resolveFleetQuery("max", deps({ types: one }))).toMatchObject({
      kind: "list",
      total: 1,
    });
  });

  test("a maker or a family word lists every type that carries it", () => {
    for (const [q, re] of [
      ["airbus", /^Airbus /],
      ["crj", /CRJ/],
      ["boeing", /^Boeing /],
    ] as const) {
      const want = aircraftPagesFor("UA").filter((d) => re.test(d.name));
      const r = resolveFleetQuery(q, deps());
      expect(r.kind === "list" && r.hits.map((h) => h.label).sort(), q).toEqual(
        want.map((d) => d.name).sort()
      );
    }
  });

  test("a model number offers its types beside the flight of that number", () => {
    const r = resolveFleetQuery("787", deps());
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.hits.filter((h) => h.kind === "type").map((h) => h.href)).toEqual(["/fleet/787"]);
    expect(r.hits.find((h) => h.kind === "flight")?.href).toBe("/check-flight/UA787");
    const family = resolveFleetQuery("737", deps());
    expect(family.kind === "list" && family.hits.filter((h) => h.kind === "type").length).toBe(
      aircraftPagesFor("UA").filter((d) => d.name.includes("737")).length
    );
  });

  test("a whole name still goes straight there, and a stray word matches nothing", () => {
    expect(go("dreamliner")).toBe("/fleet/787");
    expect(go("max 8")).toBe("/fleet/737-max-8");
    // Too short to mean a type, a word no name has, and a name plus a stranger.
    for (const q of ["er", "m", "maximum", "ma", "max zzzz", "express"]) {
      expect(resolveFleetQuery(q, deps()).kind, q).toBe("none");
    }
    // A lone digit, or a number that is only part of a model's name, stays
    // the flight of that number.
    expect(go("8")).toBe("/check-flight/UA8");
    expect(go("800")).toBe("/check-flight/UA800");
    expect(go("300")).toBe("/check-flight/UA300");
    // No type pages (the hub, or none served): a name word finds nothing.
    expect(resolveFleetQuery("max", deps({ types: [] })).kind).toBe("none");
    expect(resolveFleetQuery("max", deps({ pinned: null })).kind).toBe("none");
  });

  test("a type no page here serves is not offered", () => {
    expect(resolveFleetQuery("dreamliner", deps({ types: [] })).kind).toBe("none");
  });

  test("a type the by-type list shows with no page is named, never called unknown", () => {
    const noMax = aircraftPagesFor("UA").filter((d) => !/MAX/.test(d.family));
    const listed = [
      { label: "737 MAX 8", names: ["737 MAX 8", "737-max-8", "b38m"] },
      { label: "737 MAX 9", names: ["737 MAX 9", "737-max-9", "b39m"] },
    ];
    const r = resolveFleetQuery("max", deps({ types: noMax, listed }));
    expect(r).toEqual({
      kind: "none",
      query: "max",
      reason: "listed_only",
      listed: ["737 MAX 8", "737 MAX 9"],
    });
    const alias = resolveFleetQuery("B39M", deps({ types: noMax, listed }));
    expect(alias.kind === "none" && alias.reason === "listed_only" && alias.listed).toEqual([
      "737 MAX 9",
    ]);
    expect(resolveFleetQuery("zzzz", deps({ types: noMax, listed })).kind).toBe("none");
    // The hub serves no type pages but draws the same bars, so it names them too.
    expect(resolveFleetQuery("max", deps({ pinned: null, types: [], listed }))).toMatchObject({
      reason: "listed_only",
      listed: ["737 MAX 8", "737 MAX 9"],
    });
  });

  // The bars group planes by the type normalizer, so "A320neo" planes sit in
  // the A320 row; a name the normalizer puts in a row finds that row, though
  // no page or alias spells it. The hub answered "nothing matches" for it.
  test("a variant the by-type list groups under a row names that row", () => {
    const listed = [
      { label: "A320", family: "A320", names: ["A320", "a320"] },
      { label: "A321", family: "A321", names: ["A321", "A321"] },
      { label: "737 MAX 8", family: "B737-MAX8", names: ["737 MAX 8", "b38m"] },
      { label: "737-800", family: "B737-800", names: ["737-800", "b738"] },
    ];
    const hub = deps({ pinned: null, types: [], listed });
    for (const [q, rows] of [
      ["a320neo", ["A320"]],
      ["Airbus A320neo", ["A320"]],
      ["A320-251N", ["A320"]],
      ["a20n", ["A320"]],
      ["a321neo", ["A321"]],
      ["A21N", ["A321"]],
    ] as const) {
      expect(resolveFleetQuery(q, hub), q).toEqual({
        kind: "none",
        query: q,
        reason: "listed_only",
        listed: [...rows],
      });
    }
    // A two-way name is both rows, never the normalizer's one guess (737-800).
    const twoRows = [
      { label: "737-800", family: "B737-800", names: ["737-800"] },
      { label: "MAX", family: "B737-MAX8", names: ["MAX"] },
    ];
    expect(
      resolveFleetQuery("737-8", deps({ pinned: null, types: [], listed: twoRows }))
    ).toMatchObject({ reason: "listed_only", listed: ["737-800", "MAX"] });
    // Bare digits stay a flight or nothing; a row's name it doesn't hold is no match.
    // A flight, a registration or a phrase with a type's digits in it is not
    // a variant of that type: it keeps its "nothing matches".
    const wide = deps({
      pinned: null,
      types: [],
      listed: [
        ...listed,
        { label: "717", family: "B717", names: ["717"] },
        { label: "757", family: "B757", names: ["757"] },
        { label: "777", family: "B777", names: ["777"] },
        { label: "787", family: "B787", names: ["787"] },
      ],
    });
    for (const q of [
      "7378",
      "B6 1717",
      "B6717",
      "N717JL",
      "N787AL",
      "N757AT",
      "N7378A",
      "gate A320",
      "a320 gate",
      "A320 to Denver",
      "my a320neo",
      "xa320x",
    ]) {
      expect(resolveFleetQuery(q, wide), q).toMatchObject({ kind: "none", reason: "no_match" });
    }
    // On the hub any airline's flight is a flight (its own check answers
    // every airline's), never the type its digits spell.
    for (const [q, fn] of [
      ["AA777", "AA777"],
      ["AA 777", "AA777"],
      ["DL787", "DL787"],
    ]) {
      expect(resolveFleetQuery(q, wide), q).toEqual({ kind: "go", href: `/check-flight/${fn}` });
    }
    // A type the hub's list holds no row of is said to be that, by family.
    expect(resolveFleetQuery("a350", wide)).toMatchObject({
      kind: "none",
      reason: "unlisted_type",
      family: "A350",
    });
    // While a variant's own marks still find its row, with or without a
    // hyphen before the series.
    for (const [q, row] of [
      ["777-300er", "777"],
      ["777300er", "777"],
      ["a320200", "A320"],
      ["a321211", "A321"],
      ["717-200", "717"],
      ["Boeing 787-10", "787"],
    ]) {
      expect(resolveFleetQuery(q, wide), q).toMatchObject({ reason: "listed_only", listed: [row] });
    }
  });

  test("a variant of a served type lists its page, never a silent hop", () => {
    const r = resolveFleetQuery("a320neo", deps());
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.hits.map((h) => h.href)).toEqual(["/fleet/a320"]);
    // A registration with a type's digits is not offered that type's page.
    for (const q of ["N7378A", "N787AL", "N757AT"]) {
      expect(resolveFleetQuery(q, deps({ tails: [], tailUrl: () => null })), q).toMatchObject({
        kind: "none",
        reason: "no_match",
      });
    }
  });

  // Aegean's code is A3, so its flights 180-219 are spelled like an Airbus
  // model with a digit after it ("A3201", "A3 210"). Real variants put a
  // hyphen, a space or a mark there ("A320-251N", "A320 251N", "A320neo").
  test("an Aegean flight number is not an Airbus type", () => {
    const listed = [
      { label: "A319", family: "A319", names: ["A319"] },
      { label: "A320", family: "A320", names: ["A320"] },
      { label: "A321", family: "A321", names: ["A321"] },
      { label: "717", family: "B717", names: ["717"] },
      { label: "E175", family: "E175", names: ["E175"] },
    ];
    const sites = {
      hub: deps({ pinned: null, types: [], listed }),
      united: deps({ tails: [], tailUrl: () => null }),
    };
    for (const [site, d] of Object.entries(sites)) {
      for (const q of [
        "A3201",
        "A3190",
        "A3 210",
        "a3201",
        "A3 201",
        "A3 190",
        "A3200",
        "A3 200",
        "A3219",
        "A3201neo",
        "B7 17",
      ]) {
        expect(resolveFleetQuery(q, d), `${site} ${q}`).toMatchObject({
          kind: "none",
          reason: "no_match",
        });
      }
    }
    for (const [q, row] of [
      ["a320", "A320"],
      ["A320", "A320"],
      ["a320neo", "A320"],
      ["A 320neo", "A320"],
      ["Airbus A320neo", "A320"],
      ["A320-251N", "A320"],
      ["A320 251N", "A320"],
      ["a19n", "A319"],
      ["A321neo", "A321"],
      ["A321-253NX", "A321"],
      ["e175", "E175"],
      ["E-175", "E175"],
      ["717-200", "717"],
    ]) {
      const r = resolveFleetQuery(q, sites.hub);
      expect(r.kind === "none" ? r.reason : r.kind, q).not.toBe("no_match");
      expect(JSON.stringify(r), q).toContain(row);
    }
    for (const [q, slug] of [
      ["a320neo", "a320"],
      ["A321neo", "a321neo"],
      ["737 MAX 8", "737-max-8"],
      ["crj200", "crj-200"],
      ["erj145", "erj-145"],
    ]) {
      const r = resolveFleetQuery(q, sites.united);
      const hrefs = r.kind === "go" ? [r.href] : r.kind === "list" ? r.hits.map((h) => h.href) : [];
      expect(hrefs, q).toContain(`/fleet/${slug}`);
    }
  });

  test("one type with a page and one without: the page is offered, the other named", () => {
    const onlyMax8 = aircraftPagesFor("UA").filter((d) => d.family !== "B737-MAX9");
    const r = resolveFleetQuery(
      "max",
      deps({ types: onlyMax8, listed: [{ label: "737 MAX 9", names: ["737 MAX 9"] }] })
    );
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.hits.map((h) => h.href)).toEqual(["/fleet/737-max-8"]);
    expect(r.listed).toEqual(["737 MAX 9"]);
  });

  // "787" with no 787 page used to hop straight to flight UA787: a visitor who
  // typed a model the list below shows is offered the flight, and told the
  // type is in the list, as they are when the type has a page.
  test("a model number with no page is never a silent hop to the flight", () => {
    const no787 = aircraftPagesFor("UA").filter((d) => d.family !== "B787");
    const r = resolveFleetQuery(
      "787",
      deps({ types: no787, listed: [{ label: "787", names: ["787", "B787"] }] })
    );
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.hits.map((h) => h.href)).toEqual(["/check-flight/UA787"]);
    expect(r.listed).toEqual(["787"]);
    // A number that names no listed type is still the flight.
    expect(go("800", deps({ types: no787, listed: [{ label: "787", names: ["787"] }] }))).toBe(
      "/check-flight/UA800"
    );
  });

  test("a number that is a type and a flight offers both", () => {
    const r = resolveFleetQuery("738", deps());
    expect(r.kind).toBe("list");
    if (r.kind !== "list") return;
    expect(r.hits.map((h) => h.kind).sort()).toEqual(["flight", "type"]);
    expect(r.hits.find((h) => h.kind === "flight")?.href).toBe("/check-flight/UA738");
  });
});

describe("resolveFleetQuery: flights", () => {
  test("a flight number, as people type it, lands on its answer", () => {
    for (const q of ["UA123", "ua 123", "UA0123", "UAL123", "123"]) {
      expect(go(q)).toBe("/check-flight/UA123");
    }
  });

  test("another airline's two-letter flight goes to /check-flight, which says where", () => {
    expect(go("DL55")).toBe("/check-flight/DL55");
  });

  test("flight zero and type-shaped codes are no flight", () => {
    expect(resolveFleetQuery("UA0", deps()).kind).toBe("none");
    expect(resolveFleetQuery("E175", deps({ types: [] })).kind).toBe("none");
  });

  test("the hub takes a tracked airline's flight and no bare digits", () => {
    const hub = deps({ pinned: null, types: [] });
    expect(go("UA123", hub)).toBe("/check-flight/UA123");
    expect(resolveFleetQuery("123", hub).kind).toBe("none");
  });
});

describe("resolveFleetQuery: fullwidth input", () => {
  test("a tail, type or flight typed fullwidth lands like its ASCII spelling", () => {
    for (const q of ["N130SY", "130-sy", "a7bea", "UA123", "ua 0123", "123", "E175", "737 800"]) {
      expect(go(fullwidth(q)), q).toEqual(go(q));
    }
    expect(go("Ｎ１３０ＳＹ")).toBe("https://unitedstarlinktracker.com/fleet/N130SY");
    expect(go("ＵＡ１２３")).toBe("/check-flight/UA123");
    expect(go("ｕａ　１２３")).toBe("/check-flight/UA123");
  });

  test("a fullwidth start of a tail lists the same tails", () => {
    expect(resolveFleetQuery("Ｎ３７２", deps())).toEqual(resolveFleetQuery("N372", deps()));
  });

  test("a form that grows under NFKC is still bounded", () => {
    // U+FDFA is one character that NFKC spells as eighteen.
    const r = resolveFleetQuery("\ufdfa".repeat(FLEET_QUERY_MAX), deps());
    expect(r).toMatchObject({ kind: "none", reason: "too_long" });
    expect(r.kind === "none" && r.query.length).toBeLessThanOrEqual(25);
  });
});

describe("resolveFleetQuery: no match and hostile input", () => {
  test("nothing, blank and too long each say so", () => {
    expect(resolveFleetQuery("zzzz", deps())).toMatchObject({ kind: "none", reason: "no_match" });
    expect(resolveFleetQuery("   ", deps())).toMatchObject({ kind: "none", reason: "empty" });
    const long = resolveFleetQuery("N".repeat(FLEET_QUERY_MAX + 1), deps());
    expect(long).toMatchObject({ kind: "none", reason: "too_long" });
    const essay = resolveFleetQuery("x".repeat(100_000), deps());
    expect(essay.kind === "none" && essay.query.length).toBeLessThanOrEqual(25);
  });

  test("only our own paths come out, whatever is typed", () => {
    const hostile = [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "javascript:alert(1)",
      "<script>alert(1)</script>",
      "N130SY\r\nLocation: https://evil.example",
      "%2F%2Fevil.example",
      "../../etc/passwd",
      "UA123/../../x",
      "\u0000N130SY",
      // Fullwidth spellings that NFKC turns into the attacks above.
      "／／evil.example",
      "ｈｔｔｐｓ：／／evil.example",
      "／＼evil.example",
      "ｊａｖａｓｃｒｉｐｔ：alert(1)",
      "＜script＞alert(1)＜／script＞",
      "Ｎ１３０ＳＹ／．．／．．／x",
      "ＵＡ１２３％２Ｆ％２Ｆevil",
      "N130SY\u2028Location: x",
    ];
    for (const q of hostile) {
      const r = resolveFleetQuery(q, deps());
      const hrefs = r.kind === "go" ? [r.href] : r.kind === "list" ? r.hits.map((h) => h.href) : [];
      for (const href of hrefs) {
        expect(href, q).toMatch(
          /^(\/(fleet|check-flight)\/[A-Za-z0-9-]+|https:\/\/unitedstarlinktracker\.com\/fleet\/N[A-Z0-9]+)$/
        );
      }
    }
  });
});

describe("/fleet?q= on the live router", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const UA = SITES.united.canonicalHost;
  const HUB = SITES.airline.canonicalHost;
  let registryTail: string;
  let typeSlug: string | undefined;

  beforeAll(async () => {
    db = openSnapshot();
    app = createApp(db);
    const html = await (await app.dispatch(req("/fleet", UA))).text();
    registryTail = html.match(/id="t-(N[A-Z0-9]+)"/)?.[1] ?? "";
    typeSlug = html.match(/href="\/fleet\/([a-z0-9-]+)"/)?.[1];
  });

  const get = (q: string, host = UA) =>
    app.dispatch(req(`/fleet?q=${encodeURIComponent(q)}`, host));

  test("/fleet has a plain GET search form and the registry still in the HTML", async () => {
    const html = await (await app.dispatch(req("/fleet", UA))).text();
    expect(html).toMatch(/<form method="GET" action="\/fleet"/);
    expect(html).toContain('name="q"');
    expect(html).toMatch(new RegExp(`maxlength="${FLEET_QUERY_MAX}"`, "i"));
    expect(html).toMatch(/<details id="tail-registry" open=""/);
    expect(html).toContain('href="#tail-registry"');
    expect(html).toMatch(/<div class="tail-registry [^"]*" style="--tail-rows:\d+"/);
    expect(html).not.toContain("noindex");
  });

  test("a tail from the registry, typed without its N, lands on its page", async () => {
    expect(registryTail).toMatch(/^N/);
    const res = await get(registryTail.slice(1).toLowerCase());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${UA}/fleet/${registryTail}`);
  });

  test("a type the page links lands on its type page", async () => {
    if (!typeSlug) return;
    const res = await get(typeSlug.toUpperCase());
    expect([200, 302]).toContain(res.status);
    if (res.status === 302)
      expect(res.headers.get("location")).toBe(`https://${UA}/fleet/${typeSlug}`);
    else expect(await res.text()).toContain(`href="/fleet/${typeSlug}"`);
  });

  test("a word out of a served type's name lists it, with a link to its page", async () => {
    if (!typeSlug) return;
    const def = aircraftPagesFor("UA").find((d) => d.slug === typeSlug);
    const word = def?.name.toLowerCase().match(/[a-z]{3,}/)?.[0];
    if (!word) return;
    const res = await get(` ${word.toUpperCase()} `);
    expect(res.status).toBe(200);
    const html = await res.text();
    const answer = html.match(/id="fleet-search-result".*?<\/ul>/s)?.[0] ?? "";
    expect(answer).toContain(`href="/fleet/${typeSlug}"`);
    expect(html).toContain('content="noindex, follow"');
  });

  test("a flight lands on its answer, on the site's own host", async () => {
    const res = await get("ua 0123");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${UA}/check-flight/UA123`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("the hub hands a tail to its airline's site", async () => {
    const res = await get(registryTail, HUB);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(new RegExp(`/fleet(/|#t-)${registryTail}$`));
  });

  // The answer sits right above the by-type bars: whatever the snapshot
  // serves, it never says a type the bars show is unknown.
  // The hub's bars carry every tracked airline's types, so it is held to this too.
  test("a word naming a type in the bars is never answered 'nothing matches'", async () => {
    for (const site of Object.values(SITES).filter((s) => s.features.fleetPage)) {
      const host = site.canonicalHost;
      const plain = await (await app.dispatch(req("/fleet", host))).text();
      const bars = [...plain.matchAll(/class="truncate text-secondary[^"]*">([^<]+)</g)].map(
        (m) => m[1]
      );
      for (const q of ["max", "787", "Embraer"]) {
        const named = bars.filter((l) => l.toLowerCase().split(/\s+/).includes(q.toLowerCase()));
        if (named.length === 0) continue;
        const res = await get(q, host);
        if (res.status === 302) continue;
        const html = await res.text();
        const answer = html.match(/id="fleet-search-result".*?<\/section>/s)?.[0] ?? "";
        expect(answer, `${host} ${q}`).not.toContain("Nothing on this site matches");
        for (const label of named) expect(answer, `${host} ${q}`).toContain(label);
      }
    }
  });

  // An airline's announced type (United's CRJ450) has a page before its tails
  // reach us, and keeps that address once they do: the box sends it there
  // whichever page it is today, on every site whose airline announced one.
  test("an announced type's page is reached from the box, however it is spelled", async () => {
    let checked = 0;
    for (const site of Object.values(SITES).filter((s) => s.features.fleetPage)) {
      const host = site.canonicalHost;
      for (const conv of conversionsFor(site.scope)) {
        const page = await app.dispatch(req(`/fleet/${conv.slug}`, host));
        if (page.status !== 200) continue;
        const spaced = conv.short.replace(/^([A-Za-z]+)(\d)/, "$1 $2");
        for (const q of [conv.short, conv.short.toLowerCase(), conv.slug, spaced]) {
          const res = await get(q, host);
          expect(res.status, `${host} ${q}`).toBe(302);
          expect(res.headers.get("location"), `${host} ${q}`).toBe(
            `https://${host}/fleet/${conv.slug}`
          );
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  test("a variant spelling of a bar's type finds the bar on every site", async () => {
    for (const site of Object.values(SITES).filter((s) => s.features.fleetPage)) {
      const host = site.canonicalHost;
      const plain = await (await app.dispatch(req("/fleet", host))).text();
      const bars = new Set(
        [...plain.matchAll(/class="truncate text-secondary[^"]*">([^<]+)</g)].map((m) => m[1])
      );
      for (const [q, bar] of [
        ["a320neo", "A320"],
        ["a20n", "A320"],
        ["a321neo", "A321"],
      ]) {
        if (!bars.has(bar)) continue;
        const res = await get(q, host);
        if (res.status === 302) continue;
        const answer =
          (await res.text()).match(/id="fleet-search-result".*?<\/section>/s)?.[0] ?? "";
        expect(answer, `${host} ${q}`).not.toContain("Nothing on this site matches");
        expect(answer, `${host} ${q}`).toContain(bar);
      }
    }
  });

  test("a site with no type pages at all names the bars without promising a page", async () => {
    const html = await (await get("max", HUB)).text();
    const answer = html.match(/id="fleet-search-result".*?<\/(p|div)>/s)?.[0] ?? "";
    if (!answer.includes("Starlink by aircraft type")) return;
    expect(answer).not.toContain("no page of");
  });

  test("no match says so, keeps the page, and stays out of the index", async () => {
    const res = await get("zzzz");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Nothing on this site matches");
    expect(html).toContain('content="noindex, follow"');
    expect(html).toContain('id="tail-registry"');
  });

  test("hostile input is escaped, bounded, and never redirects off-site", async () => {
    for (const q of [
      "<script>alert(1)</script>",
      '"><img src=x onerror=alert(1)>',
      "https://evil.example",
      "//evil.example",
      "x".repeat(5000),
      "＜script＞alert(1)＜／script＞",
      "＂＞＜img src=x onerror=alert(1)＞",
      "／／evil.example",
      "ｈｔｔｐｓ：／／evil.example",
    ]) {
      const res = await get(q);
      const loc = res.headers.get("location");
      if (loc) expect(loc.startsWith(`https://${UA}/`), q).toBe(true);
      const html = await res.text();
      expect(html).not.toContain("<script>alert(1)");
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("x".repeat(FLEET_QUERY_MAX + 1));
    }
  });

  test("a registry tail typed fullwidth lands on its page", async () => {
    const res = await get(fullwidth(registryTail));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${UA}/fleet/${registryTail}`);
  });

  test("the search adds no route tag", () => {
    // /opensearch.xml is the address-bar search's description (opensearch.test.ts), not this search.
    expect(app.routeTags.filter((t) => t !== "/opensearch.xml" && /search|\?q/.test(t))).toEqual(
      []
    );
  });
});
