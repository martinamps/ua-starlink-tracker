/**
 * The hub's group pages: "Each airline in the group", the brand anchors its
 * redirects carry, and the readability mends to the dated rows. Coverage
 * derives from the roster; shapes, not values.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { brandAnchor, brandGroups, brandLines } from "../src/airlines/group-brands";
import { SITES } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  contentOnlyFacts,
  factStamp,
  formatFactDate,
  latestFactDate,
} from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { currentFacts } from "../src/components/airlines-page";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

const hub = SITES.airline;
const get = (path: string, host = hub.canonicalHost) =>
  app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
const page = async (slug: string) =>
  (await (await get(`/airlines/${slug}`)).text()).replace(/<!-- -->/g, "");
const escaped = (s: string) => s.replace(/&/g, "&amp;").replace(/'/g, "&#x27;");
const words = (markup: string) => markup.replace(/<[^>]+>/g, "");
const panelOf = (body: string) =>
  body.match(/<section[^>]*data-group-brands=""[^>]*>([\s\S]*?)<\/section>/)?.[1];

const groupEntries = () =>
  contentOnlyFacts().filter(
    (e) => Object.keys(e.brandCodes ?? {}).length + (e.sharedCodeBrands ?? []).length > 0
  );

describe("each airline in the group", () => {
  test("a page that answers for several brands shows the panel, and one that answers for one shows none", async () => {
    expect(groupEntries().length).toBeGreaterThan(3);
    for (const entry of contentOnlyFacts()) {
      const panel = panelOf(await page(entry.slug));
      if (!groupEntries().includes(entry)) {
        expect(panel, entry.slug).toBeUndefined();
        expect(brandGroups(entry), entry.slug).toEqual([]);
        continue;
      }
      expect(panel, entry.slug).toBeDefined();
      expect(panel, entry.slug).toMatch(/<h2[^>]*>Each airline in the group<\/h2>/);
      const groups = brandGroups(entry);
      expect(groups.length, entry.slug).toBeGreaterThan(0);
      expect(groups.length, entry.slug).toBeLessThanOrEqual(3);
      for (const g of groups) {
        expect(panel, entry.slug).toContain(escaped(g.brands.map((b) => b.name).join(", ")));
        expect(panel, entry.slug).toContain(escaped(g.text));
      }
    }
  });

  test("the panel sits under the summary and above the rollout status", async () => {
    for (const entry of groupEntries()) {
      const body = await page(entry.slug);
      const at = body.indexOf('data-group-brands=""');
      expect(at, entry.slug).toBeGreaterThan(body.indexOf("</h1>"));
      expect(at, entry.slug).toBeGreaterThan(body.indexOf(escaped(entry.summary)));
      const status = body.search(/<h2[^>]*>Rollout status<\/h2>/);
      expect(status, entry.slug).toBeGreaterThan(-1);
      expect(at, entry.slug).toBeLessThan(status);
      const flyer = body.indexOf('data-flyer-check=""');
      if (flyer > -1) expect(at, entry.slug).toBeLessThan(flyer);
    }
  });

  test("every listed brand of a group entry has a line, its own brand first", () => {
    for (const entry of groupEntries()) {
      const lines = brandLines(entry);
      const listed = [
        ...Object.values(entry.brandCodes ?? {}).map((b) => b.name),
        ...(entry.sharedCodeBrands ?? []).map((b) => b.name),
      ];
      expect(
        lines.slice(1).map((b) => b.name),
        entry.slug
      ).toEqual(listed);
      expect(new Set(lines.map((b) => b.name)).size, entry.slug).toBe(lines.length);
    }
  });

  test("each line rests on a current dated fact of its own entry, shown with its source and date", async () => {
    let lines = 0;
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const line of brandLines(entry)) {
        lines++;
        expect(currentFacts(entry.facts), `${entry.slug}: ${line.name}`).toContain(line.fact);
        expect(panel, line.name).toContain(`href="${escaped(line.fact.source.url)}"`);
        const stamp = factStamp(line.fact);
        expect(words(panel), line.name).toContain(`${stamp.label} ${formatFactDate(stamp.date)}`);
      }
    }
    expect(lines).toBeGreaterThan(15);
  });

  test("a brand with a flight code stands where a lookup under that code puts it", () => {
    let checked = 0;
    for (const entry of groupEntries()) {
      const codes: Array<[string, string]> = [
        [entry.iata, brandLines(entry)[0].name],
        ...Object.entries(entry.brandCodes ?? {}).map(([c, b]): [string, string] => [c, b.name]),
      ];
      for (const [code, name] of codes) {
        const line = brandLines(entry).find((b) => b.name === name);
        if (!line) throw new Error(`${entry.slug}: no line for ${name}`);
        const info = untrackedAirlineInfo(`${code}100`);
        if (!info) {
          // No answer for the code: the line claims no standing, only that a
          // fact about a sister airline names the brand.
          expect(line.kind, name).toBe("named");
          expect(line.fact.fact, name).toContain(name);
          expect(line.fact.brands ?? [], name).not.toContain(code);
          expect(line.own, name).toContain("no dated fact of");
          continue;
        }
        checked++;
        expect(line.status, name).toBe(info.status);
        expect(line.fact.fact, name).toBe(info.fact);
        expect(line.kind === "flying", name).toBe(info.flying);
        if (line.kind === "flying") expect(line.own, name).toBe(info.fact);
        else expect(line.own, name).toStartWith(`${info.lead.replace(info.airline, name)}.`);
        // "Its group's plan" exactly where the lookup's caveat says so.
        expect(line.own.includes("The plan is its group's."), name).toBe(
          info.caveat.includes("its group's plan")
        );
      }
    }
    expect(checked).toBeGreaterThan(15);
  });

  test("a sentence shared by several brands is the one each of their own lines says", () => {
    let shared = 0;
    for (const entry of groupEntries()) {
      for (const g of brandGroups(entry)) {
        if (g.brands.length === 1 && g.kind !== "flying") expect(g.text).toBe(g.brands[0].own);
        if (g.brands.length < 2) continue;
        shared++;
        expect(new Set(g.brands.map((b) => `${b.kind}|${b.status}|${b.byGroup}`)).size).toBe(1);
        for (const b of g.brands) {
          if (g.kind !== "announced") continue;
          expect(b.own).toStartWith(
            `Not yet: Starlink is announced for ${b.name}, and we hold no report of an aircraft flying with it.`
          );
          expect(g.text.includes("their group's"), b.name).toBe(b.own.includes("its group's"));
        }
      }
    }
    expect(shared).toBeGreaterThan(3);
  });

  test("a brand with no code of its own carries a line held to a fact of its entry, and is never called a no", async () => {
    let seen = 0;
    for (const entry of AIRLINE_FACTS) {
      for (const brand of entry.sharedCodeBrands ?? []) {
        seen++;
        const fact = entry.facts.find((f) => f.source.url === brand.fact);
        if (!fact) throw new Error(`${brand.name}: no fact at ${brand.fact}`);
        expect(fact.superseded, brand.name).toBeUndefined();
        expect(fact.fact, brand.name).toContain(brand.name);
        expect(entry.aliases, brand.name).toContain(brand.alias);
        expect(brand.statusLabel, brand.name).not.toMatch(/^no$|not starlink/i);
        // A number or a capitalised name in the line is one the fact carries.
        for (const n of brand.line.match(/\d[\d,.]*/g) ?? []) expect(fact.fact).toContain(n);
        const panel = panelOf(await page(entry.slug)) as string;
        expect(panel).toContain(escaped(brand.line));
        expect(panel).toContain(brand.statusLabel);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("KLM Cityhopper stands under no Starlink announced, with the provider its fact names", async () => {
    const klm = AIRLINE_FACTS.find((e) => e.slug === "klm");
    if (!klm) throw new Error("no klm entry");
    const group = brandGroups(klm).find((g) => g.brands.some((b) => b.name === "KLM Cityhopper"));
    expect(group?.statusLabel).toBe("No Starlink announced");
    expect(group?.brands.length).toBe(1);
    expect(group?.sources[0].fact.fact).toMatch(/^Viasat announced/);
    expect(group?.text).toContain("Viasat");
    expect(group?.text).not.toMatch(/not yet|announced for KLM Cityhopper/i);
  });

  test("the panel links to no other airline page", async () => {
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const [, href] of panel.matchAll(/href="([^"]+)"/g)) {
        expect(href, entry.slug).toMatch(/^https?:\/\//);
        expect(href, entry.slug).not.toContain(hub.canonicalHost);
      }
    }
  });
});

describe("a brand's redirect opens the panel on its own line", () => {
  test("a brand alias redirects to its group's page with the brand as the anchor; a plain alias carries none", async () => {
    let anchored = 0;
    for (const entry of AIRLINE_FACTS) {
      const brands = new Set(brandLines(entry).map((b) => b.anchor));
      for (const alias of entry.aliases ?? []) {
        const res = await get(`/airlines/${alias}`);
        expect(res.status, alias).toBe(301);
        const target = `https://${hub.canonicalHost}/airlines/${entry.slug}`;
        if (brands.has(alias)) {
          anchored++;
          expect(res.headers.get("Location"), alias).toBe(`${target}#${alias}`);
          expect(brandAnchor(alias, entry.slug)).toBe(alias);
        } else {
          expect(res.headers.get("Location"), alias).toBe(target);
          expect(brandAnchor(alias, entry.slug)).toBeNull();
        }
      }
    }
    expect(anchored).toBeGreaterThan(15);
  });

  test("every brand of a group entry that an alias redirects for is anchored", () => {
    let brands = 0;
    for (const entry of groupEntries()) {
      const anchors = brandLines(entry).map((b) => b.anchor);
      for (const b of brandLines(entry).slice(1)) {
        brands++;
        expect(b.anchor, `${entry.slug}: ${b.name}`).toBeDefined();
        expect(entry.aliases, b.name).toContain(b.anchor as string);
      }
      expect(new Set(anchors.filter(Boolean)).size).toBe(anchors.filter(Boolean).length);
    }
    expect(brands).toBeGreaterThan(15);
  });

  test("the anchored line is in the page, hidden until targeted, ahead of the grouped lines, with the brand's own words", async () => {
    for (const entry of groupEntries()) {
      const body = await page(entry.slug);
      const panel = panelOf(body) as string;
      const firstGroup = panel.indexOf("data-brand-group=");
      for (const line of brandLines(entry)) {
        if (!line.anchor) continue;
        const own = panel.match(
          new RegExp(`<li id="${line.anchor}" data-brand-own="" class="([^"]*)">([\\s\\S]*?)</li>`)
        );
        if (!own) throw new Error(`${entry.slug}: no own line for ${line.anchor}`);
        expect(own[1].split(" "), line.anchor).toEqual(
          expect.arrayContaining(["hidden", "target:block"])
        );
        expect(panel.indexOf(own[0]), line.anchor).toBeLessThan(firstGroup);
        expect(own[2], line.anchor).toContain(escaped(line.name));
        expect(own[2], line.anchor).toContain(escaped(line.own));
        expect(own[2], line.anchor).toContain(`href="${escaped(line.fact.source.url)}"`);
        // One element per anchor on the whole page.
        expect(body.split(`id="${line.anchor}"`).length, line.anchor).toBe(2);
      }
    }
  });

  test("the compiled stylesheet shows a targeted line and nothing else does", async () => {
    const body = await page("lufthansa");
    const href = body.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/)?.[1];
    if (!href) throw new Error("no stylesheet link");
    const css = await (await get(href)).text();
    expect(css).toContain(".target\\:block:target{display:block}");
    const panel = panelOf(body) as string;
    expect(panel).not.toMatch(/<script|onclick|onload/i);
  });

  test("a page with anchored lines keeps its one slug as its address for search engines", async () => {
    for (const entry of groupEntries()) {
      const body = await page(entry.slug);
      expect(body, entry.slug).toContain('data-brand-own=""');
      const canonical = `https://${hub.canonicalHost}/airlines/${entry.slug}`;
      expect(body, entry.slug).toContain(`<link rel="canonical" href="${canonical}"`);
      expect(body, entry.slug).not.toMatch(/rel="canonical" href="[^"]*#/);
    }
    const sitemap = await (await get("/sitemap.xml")).text();
    expect(sitemap).not.toContain("#");
  });

  test("the panel and the anchored redirect are the hub's alone: no single-airline site carries either", async () => {
    expect((await get("/airlines/eurowings")).headers.get("Location")).toEndWith("#eurowings");
    expect(await page("lufthansa")).toContain("data-group-brands");
    for (const site of Object.values(SITES).filter((s) => s.scope !== "ALL" && s.live)) {
      for (const path of ["/", "/airlines/lufthansa", "/airlines/eurowings", "/fleet"]) {
        const res = await get(path, site.canonicalHost);
        expect(res.headers.get("Location") ?? "", `${site.canonicalHost}${path}`).not.toContain(
          "#"
        );
        expect(await res.text(), `${site.canonicalHost}${path}`).not.toContain("data-group-brands");
      }
    }
  });
});

describe("the dated rows read on a phone", () => {
  const rows = (markup: string) => markup.split('<li class="py-3 border-b').length - 1;

  test("a long list keeps its newest three open and folds the rest under one line that says how many and back to when", async () => {
    let folded = 0;
    for (const entry of contentOnlyFacts()) {
      const facts = currentFacts(entry.facts);
      const body = await page(entry.slug);
      const list = body.slice(body.indexOf(`${escaped(entry.name)}: sources`));
      const fold = list.match(/<details[^>]*data-earlier-facts=""[^>]*>([\s\S]*?)<\/details>/);
      if (facts.length <= 4) {
        expect(fold, entry.slug).toBeNull();
        continue;
      }
      folded++;
      if (!fold) throw new Error(`${entry.slug}: ${facts.length} rows and no fold`);
      expect(fold[0], entry.slug).not.toMatch(/<details[^>]* open/);
      const summary = words(fold[1].match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? "");
      const oldest = formatFactDate(factStamp(facts[facts.length - 1]).date);
      expect(summary, entry.slug).toBe(`Earlier: ${facts.length - 3} more, back to ${oldest}`);
      expect(rows(fold[1]), entry.slug).toBe(facts.length - 3);
      expect(rows(list.slice(0, list.indexOf("<details"))), entry.slug).toBe(3);
      // The newest three are the open ones; nothing is dropped.
      for (const [i, f] of facts.entries()) {
        const at = list.indexOf(escaped(f.fact).replace(/"/g, "&quot;"));
        expect(at, `${entry.slug} row ${i}`).toBeGreaterThan(-1);
        expect(at < list.indexOf("<details"), `${entry.slug} row ${i}`).toBe(i < 3);
      }
    }
    expect(folded).toBeGreaterThan(0);
  });

  test("a source link's arrow is held to the label's last word", async () => {
    for (const slug of ["southwest", "korean-air", "emirates"]) {
      const body = await page(slug);
      const links = [
        ...body.matchAll(
          /<a[^>]*class="text-accent hover:underline"[^>]*>([^<]*(?:<span[^>]*>[^<]*<\/span>)?)<\/a>/g
        ),
      ]
        .map((m) => m[1])
        .filter((inner) => inner.includes("→"));
      expect(links.length, slug).toBeGreaterThan(2);
      for (const inner of links) {
        if (/on the Starlink timeline/.test(inner)) continue;
        expect(inner, slug).toMatch(/<span class="whitespace-nowrap">\S+ →<\/span>$/);
      }
    }
  });

  test("a goal given before the newest count is labelled an earlier target, and nothing says it was replaced", async () => {
    let seen = 0;
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts.filter((f) => f.earlierTarget)) {
        seen++;
        expect(fact.superseded, entry.slug).toBeUndefined();
        expect(fact.asOf, entry.slug).toBeDefined();
        expect((fact.asOf as string) < latestFactDate(entry), entry.slug).toBe(true);
        const body = await page(entry.slug);
        const row = body
          .split('<li class="py-3 border-b')
          .find((r) => r.includes(escaped(fact.fact)));
        if (!row) throw new Error(`${entry.slug}: earlier target not on its page`);
        expect(words(row), entry.slug).toContain(`Earlier target · ${fact.fact}`);
        expect(words(row), entry.slug).not.toMatch(/replaced|superseded|revised|dropped/i);
      }
    }
    expect(seen).toBeGreaterThan(0);
    const emirates = words(await page("emirates"));
    expect(emirates).toContain("Earlier target · Emirates expects about 150 aircraft");
  });
});

describe("Air Busan and Air Seoul", () => {
  test("their plan is called their group's, on the page and in a lookup; Jin Air's stays its own", () => {
    for (const code of ["BX", "RS"]) {
      expect(untrackedAirlineInfo(`${code}100`)?.caveat, code).toBe(
        "This is its group's plan, not a check of this flight."
      );
    }
    expect(untrackedAirlineInfo("LJ100")?.caveat).toBe(
      "This is the airline's plan, not a check of this flight."
    );
    const jin = AIRLINE_FACTS.find((e) => e.slug === "jin-air");
    if (!jin) throw new Error("no jin-air entry");
    const groups = brandGroups(jin);
    expect(groups.map((g) => g.brands.map((b) => b.name))).toEqual([
      ["Jin Air"],
      ["Air Busan", "Air Seoul"],
    ]);
    expect(groups[0].text).not.toContain("group's");
    expect(groups[1].text).toContain("The plan is their group's.");
  });
});
