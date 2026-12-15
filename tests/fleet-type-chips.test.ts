/**
 * The fleet list's types in a phone's first screen: under the count, before
 * the search box, a chip per type with its Starlink share. Where the site has
 * type pages, a chip links its page and says what that page says; where it
 * has none, it jumps to the type's squares on the same page. Shapes, not
 * counts: every figure drifts with the data.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  type AircraftPageDef,
  NOT_IN_ROLLOUT_CHIP,
  aircraftPagesFor,
  answerChipFigure,
  answerFor,
} from "../src/airlines/aircraft-pages";
import { trackingMethod } from "../src/airlines/published-count";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { FLEET_TYPES_ID, fleetTypeChips } from "../src/components/fleet/type-chips";
import { pct } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import type { FleetFamily } from "../src/types";
import { bodyOf, openSnapshot } from "./helpers";

const FLEET_SITES = Object.values(SITES).filter((s) => s.features.fleetPage);

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const decode = (s: string) =>
  s
    .replace(/<!-- -->/g, "")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
const plain = (html: string) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
const mainOf = (text: string) => text.slice(text.indexOf("<main"), text.indexOf("</main>"));
const headerOf = (text: string) =>
  mainOf(text).match(/<header class="[^"]*">([\s\S]*?)<\/header>/)?.[1] ?? "";

interface Chip {
  href: string;
  label: string;
  figure: string;
}
function chipsOf(html: string): Chip[] {
  const list = html.match(new RegExp(`<ul id="${FLEET_TYPES_ID}"[^>]*>([\\s\\S]*?)</ul>`))?.[1];
  if (!list) return [];
  return [...list.matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => {
    const [label, figure] = plain(m[2].replace(/<div[\s\S]*<\/div>/, ""))
      .split(":")
      .map((x) => x.trim());
    return { href: decode(m[1]), label, figure };
  });
}

describe("every fleet list's first screen", () => {
  for (const site of FLEET_SITES) {
    test(`${site.key}: types with their share, under the count, before the search box`, async () => {
      const { status, text } = await bodyOf(app, "/fleet", site.canonicalHost);
      expect(status).toBe(200);
      const header = headerOf(text);
      const chips = chipsOf(header);
      expect(chips.length).toBeGreaterThan(0);
      // Inside the header, after its count, and the search box after the header.
      // After the count: the first paragraph under the heading.
      const count = header.indexOf("</p>", header.indexOf("</h1>"));
      expect(count).toBeGreaterThan(0);
      expect(header.indexOf(FLEET_TYPES_ID)).toBeGreaterThan(count);
      const main = mainOf(text);
      expect(main.indexOf(FLEET_TYPES_ID)).toBeLessThan(main.indexOf('id="find"'));
      expect(main.indexOf('id="find"')).toBeLessThan(
        main.indexOf("Starlink by aircraft type</h2>")
      );
      expect(text.split(`id="${FLEET_TYPES_ID}"`).length).toBe(2);
      // The free-for-members line and the flight check stay above the chips,
      // so a 320 px phone's first screen keeps them.
      for (const id of ["fleet-free-link", "fleet-check-link"]) {
        const at = header.indexOf(`id="${id}"`);
        if (at >= 0) expect(at).toBeLessThan(header.indexOf(FLEET_TYPES_ID));
      }
      for (const c of chips) {
        expect(c.label.length).toBeGreaterThan(0);
        expect(c.figure).toMatch(
          /^(?:[<>]?\d{1,3}%|\d[\d,]* of \d[\d,]*|[a-z][a-z ,]+|\d+ do, per \w+)$/
        );
      }
      expect(new Set(chips.map((c) => c.href)).size).toBe(chips.length);
    });
  }
});

describe("a site with type pages", () => {
  const withPages = FLEET_SITES.filter((s) => s.features.aircraftPages && s.scope !== "ALL");
  for (const site of withPages) {
    test(`${site.key}: each chip opens a type page that says the same`, async () => {
      const { text } = await bodyOf(app, "/fleet", site.canonicalHost);
      const chips = chipsOf(headerOf(text));
      const slugs = new Set(aircraftPagesFor(site.scope).map((d) => d.slug));
      expect(chips.length).toBeGreaterThan(0);
      for (const c of chips) {
        const slug = c.href.match(/^\/fleet\/([a-z0-9-]+)$/)?.[1];
        expect(slug && slugs.has(slug)).toBe(true);
        const page = await bodyOf(app, c.href, site.canonicalHost);
        expect(page.status).toBe(200);
        // The page's answer, before its squares and form.
        const answer = plain(mainOf(page.text)).slice(0, 1000);
        const pairs = [...answer.matchAll(/(\d[\d,]*) of (?:its )?(\d[\d,]*)/g)].map((m) =>
          pct(Number(m[1].replace(/,/g, "")), Number(m[2].replace(/,/g, "")))
        );
        if (c.figure === "100%") expect(answer).toMatch(/every one|All \d/i);
        else if (c.figure === "0%") expect(answer).toMatch(/Not yet|\b0 of\b|no .* connected/);
        else if (c.figure === NOT_IN_ROLLOUT_CHIP)
          expect(answer).toContain("Not in the Starlink rollout");
        else if (c.figure.endsWith("%")) expect(pairs).toContain(c.figure);
        else expect(answer.toLowerCase()).toContain(c.figure.toLowerCase());
      }
    });
  }

  test("types with no page stay out of the chips and in the bars below", async () => {
    const { text } = await bodyOf(app, "/fleet", SITES.united.canonicalHost);
    expect(chipsOf(headerOf(text)).every((c) => c.href.startsWith("/fleet/"))).toBe(true);
  });
});

describe("a site with no type pages", () => {
  const without = FLEET_SITES.filter((s) => !s.features.aircraftPages || s.scope === "ALL");
  test("the list covers the hub and the sites built for one airline", () => {
    expect(without.map((s) => s.key)).toContain("airline");
    expect(without.length).toBeGreaterThan(1);
  });
  for (const site of without) {
    test(`${site.key}: each chip jumps to its type's squares on the page`, async () => {
      const { text } = await bodyOf(app, "/fleet", site.canonicalHost);
      const chips = chipsOf(headerOf(text));
      expect(chips.length).toBeGreaterThan(0);
      for (const c of chips) {
        expect(c.href).toMatch(/^#fam-[a-z0-9-]+$/);
        expect(text.split(`id="${c.href.slice(1)}"`).length).toBe(2);
      }
    });
  }
});

test("an airline counted by aircraft type gets counts in its chips, never a share", async () => {
  const byType = FLEET_SITES.filter(
    (s) => s.scope !== "ALL" && trackingMethod(AIRLINES[s.scope]) === "type"
  );
  expect(byType.length).toBeGreaterThan(0);
  for (const site of byType) {
    const { text } = await bodyOf(app, "/fleet", site.canonicalHost);
    const chips = chipsOf(headerOf(text));
    expect(chips.length).toBeGreaterThan(0);
    for (const c of chips) expect(c.figure).toMatch(/^\d[\d,]* of \d[\d,]*$|^[a-z][a-z ]+$/);
  }
});

test("a search's answer keeps its place: no chips above it", async () => {
  const { status, text } = await bodyOf(app, "/fleet?q=zzzz", SITES.united.canonicalHost);
  expect(status).toBe(200);
  expect(text).toContain('id="fleet-search-result"');
  expect(text).not.toContain(`id="${FLEET_TYPES_ID}"`);
});

describe("fleetTypeChips", () => {
  const fam = (
    family: string,
    body: FleetFamily["body"],
    starlink: number,
    total: number,
    extra: Partial<FleetFamily> = {}
  ): FleetFamily => ({ family, body, starlink, total, tails: [], ...extra });
  const families = [
    fam("E175", "regional", 90, 100),
    fam("ERJ-145", "regional", 0, 50, { outsideProgramme: { label: "Not in the programme" } }),
    fam("B737-900", "narrowbody", 20, 150),
    fam("B737-MAX9", "narrowbody", 10, 190),
    fam("B777", "widebody", 3, 90),
    fam("B787", "widebody", 2, 95),
    fam("unknown", "narrowbody", 1, 4),
  ];

  test("widebodies first, then narrowbodies, then regional, most aircraft first", () => {
    const chips = fleetTypeChips(families, new Map());
    expect(chips.map((c) => c.family)).toEqual(["B787", "B777", "B737-MAX9", "B737-900", "E175"]);
  });

  test("with no pages: every type in the programme jumps to its squares", () => {
    const chips = fleetTypeChips(families, new Map());
    expect(chips.every((c) => c.href.startsWith("#fam-"))).toBe(true);
    expect(chips.find((c) => c.family === "E175")).toMatchObject({ figure: "90%", share: 0.9 });
  });

  test("with pages: only the page types, each with its page's figure", () => {
    const links = new Map([
      ["B777", { family: "B777", slug: "777", short: "777" }],
      ["ERJ-145", { family: "ERJ-145", slug: "erj-145", short: "ERJ-145" }],
      ["E175", { family: "E175", slug: "e175", short: "E175" }],
    ]);
    const figures = new Map([
      ["B777", { figure: "not checked yet", share: null }],
      ["E175", { figure: "90%", share: 0.9 }],
      ["ERJ-145", { figure: NOT_IN_ROLLOUT_CHIP, share: null }],
    ]);
    const chips = fleetTypeChips(families, links, { pageFigures: figures });
    expect(chips.map((c) => [c.href, c.figure])).toEqual([
      ["/fleet/777", "not checked yet"],
      ["/fleet/e175", "90%"],
      ["/fleet/erj-145", NOT_IN_ROLLOUT_CHIP],
    ]);
    // A page with no answer to vouch for it gets no chip.
    figures.delete("E175");
    expect(fleetTypeChips(families, links, { pageFigures: figures }).map((c) => c.family)).toEqual([
      "B777",
      "ERJ-145",
    ]);
  });

  test("a type with a by-type airline's aircraft in it gets counts, not a share", () => {
    const mixed = [
      fam("A330", "widebody", 24, 24, {
        tails: [
          {
            tail: "N1",
            type: "A330",
            family: "A330",
            provider: "starlink_listed",
            fleet: "mainline",
            verified_at: null,
            airline: "HA",
          },
        ],
      }),
      fam("B787", "widebody", 3, 98, {
        tails: [
          {
            tail: "N2",
            type: "787",
            family: "B787",
            provider: "starlink",
            fleet: "mainline",
            verified_at: null,
            airline: "UA",
          },
        ],
      }),
    ];
    const chips = fleetTypeChips(mixed, new Map(), { byTypeAirlines: new Set(["HA"]) });
    expect(chips.map((c) => [c.family, c.figure])).toEqual([
      ["B787", "3%"],
      ["A330", "24 of 24"],
    ]);
    expect(fleetTypeChips(mixed, new Map(), { byType: true }).map((c) => c.figure)).toEqual([
      "3 of 98",
      "24 of 24",
    ]);
  });

  test("a type with no page takes the airline's own count where it is higher", () => {
    const gaps = {
      asOf: "2026-12-01",
      types: [{ family: "B737-MAX9", connected: 38, total: 190, named: 10 }],
      mainline: null,
    };
    const chip = fleetTypeChips(families, new Map(), { chartGaps: gaps }).find(
      (c) => c.family === "B737-MAX9"
    );
    expect(chip).toMatchObject({ figure: "20%", share: 0.2 });
  });
});

describe("answerChipFigure", () => {
  const def = (code: string, slug: string): AircraftPageDef => {
    const d = aircraftPagesFor(code).find((x) => x.slug === slug);
    if (!d) throw new Error(`no ${code} ${slug}`);
    return d;
  };
  const data = (airline: string, total: number, starlink: number, more = {}) => ({
    airline,
    total,
    starlink,
    equipped: starlink,
    knownOther: total - starlink,
    unchecked: 0,
    unsettled: 0,
    listedAwaitingVerification: [],
    pipeline: null,
    logClock: null,
    outsideProgramme: null,
    ...more,
  });
  const official = (count: number, all = false) => ({
    count,
    all,
    asOf: "2026-12-01",
    sourceLabel: "chart",
    url: "",
  });

  test("a share where the page gives one", () => {
    const answer = answerFor(data("UA", 193, 77), def("UA", "737-max-9"), null);
    expect(answerChipFigure(answer, 193)).toEqual({ figure: "39%", share: 77 / 193 });
  });

  test("the airline's own count where it is higher, as the page quotes it", () => {
    const answer = answerFor(
      data("AS", 80, 0, { knownOther: 0, unchecked: 80 }),
      def("AS", "737-max-9"),
      official(24)
    );
    expect(answer.headline).toContain("(30%)");
    expect(answerChipFigure(answer, 80).figure).toBe("30%");
  });

  test("0% where the page says none has it", () => {
    const none = answerFor(data("UA", 76, 0), def("UA", "a319"), null);
    expect(none.kind).toBe("none");
    expect(answerChipFigure(none, 76)).toEqual({ figure: "0%", share: 0 });
    const airlineNone = answerFor(
      data("AS", 59, 0, { knownOther: 0, unchecked: 59 }),
      def("AS", "737-800"),
      official(0)
    );
    expect(airlineNone.kind).toBe("official_none");
    expect(answerChipFigure(airlineNone, 59).figure).toBe("0%");
  });

  test("the page's own words where it gives no share", () => {
    const unchecked = answerFor(
      data("UA", 40, 0, { knownOther: 0, unchecked: 40 }),
      def("UA", "737-700"),
      null
    );
    expect(unchecked.kind).toBe("unknown");
    expect(answerChipFigure(unchecked, 40)).toEqual({ figure: "not checked yet", share: null });
    const outside = answerFor(
      data("UA", 55, 0, { outsideProgramme: { label: "Not in the programme" } }),
      def("UA", "erj-145"),
      null
    );
    expect(answerChipFigure(outside, 55)).toEqual({ figure: NOT_IN_ROLLOUT_CHIP, share: null });
  });
});
