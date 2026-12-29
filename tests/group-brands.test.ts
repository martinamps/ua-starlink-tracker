/**
 * The hub's group pages: "Each airline in the group", the brand anchors its
 * redirects carry, and the readability mends to the dated rows. Coverage
 * derives from the roster; shapes, not values.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { passedGoalSuffix } from "../src/airlines/fact-goal";
import {
  type BrandLine,
  brandAnchor,
  brandFactIds,
  brandGroups,
  brandLines,
} from "../src/airlines/group-brands";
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

/** The panel's rows as the stylesheet counts them: own lines and group rows,
 * in markup order. A receipt is a nested <li> with no attribute. */
const panelRows = (panel: string) =>
  [...panel.matchAll(/<li (id="([^"]+)" data-brand-own=""|data-brand-group="[^"]*")[^>]*>/g)].map(
    (m) => ({ own: m[2] as string | undefined, at: m.index as number, tag: m[0] })
  );
/** One group row's markup, from its opening tag to the next row or the end. */
function groupRowOf(panel: string, firstBrand: string): string {
  const rows = panelRows(panel);
  for (const [i, row] of rows.entries()) {
    if (row.own) continue;
    const markup = panel.slice(row.at, rows[i + 1]?.at ?? panel.length);
    if (words(markup).includes(firstBrand)) return markup;
  }
  throw new Error(`no group row holds ${firstBrand}`);
}
/** How many rows after a brand's own line its group's row is. */
const hopsOf = (brands: BrandLine[], b: BrandLine) =>
  1 + brands.slice(brands.indexOf(b) + 1).filter((x) => x.anchor).length;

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
        expect(words(panel), entry.slug).toContain(escaped(g.brands.map((b) => b.name).join(", ")));
        expect(panel, entry.slug).toContain(escaped(g.text));
      }
      // A reader's words: none of the team's shorthand, and no sentence that
      // points "below" at a date and a link.
      expect(words(panel), entry.slug).not.toMatch(
        /fact of (its|their) own|dated fact below|is below\./
      );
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

  test("each date in the panel links to its dated row, which is on the page, open, with the fact's words", async () => {
    let linked = 0;
    for (const entry of groupEntries()) {
      const body = await page(entry.slug);
      const panel = panelOf(body) as string;
      const ids = brandFactIds(entry);
      const rested = brandLines(entry).flatMap((b) =>
        b.groupPlan ? [b.fact, b.groupPlan] : [b.fact]
      );
      expect(new Set(ids.values()).size, entry.slug).toBe(ids.size);
      expect([...ids.keys()].sort(), entry.slug).toEqual([...new Set(rested)].sort());
      const list = body.slice(body.indexOf(`${escaped(entry.name)}: sources`));
      const fold = list.indexOf("<details");
      for (const [fact, id] of ids) {
        linked++;
        expect(id, entry.slug).toMatch(/^fact-\d{4}-\d{2}(-\d{2})?(-\d+)?$/);
        expect(panel, id).toContain(`<a href="#${id}"`);
        // One element with that id, and it is the row that holds the words.
        expect(body.split(` id="${id}"`).length, id).toBe(2);
        const row = list.match(new RegExp(`<li id="${id}"[^>]*>([\\s\\S]*?)</li>`));
        if (!row) throw new Error(`${entry.slug}: no row with id ${id}`);
        expect(row[1], id).toContain(escaped(fact.fact).replace(/"/g, "&quot;"));
        // A link into a closed fold would lead nowhere a reader can see.
        if (fold > -1) expect(list.indexOf(row[0]), id).toBeLessThan(fold);
      }
      // Every date the panel shows is such a link, with its arrow.
      const dates = [...panel.matchAll(/(as of|checked) <span class="text-primary">/g)].length;
      expect([...panel.matchAll(/<a href="#fact-[^"]+"[^>]*>(as of|checked) /g)].length).toBe(
        dates
      );
      expect(dates, entry.slug).toBeGreaterThan(0);
    }
    expect(linked).toBeGreaterThan(12);
    // No other page gives a row an id: two lists share /compare pages.
    for (const path of [
      "/airlines/air-france",
      "/airlines/emirates",
      "/compare/alaska-vs-united",
    ]) {
      expect(await (await get(path)).text(), path).not.toContain('id="fact-');
    }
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
          expect(line.own, name).toStartWith(
            `We hold no Starlink announcement from ${name} itself. `
          );
          // Then whose announcement names it, and that fact's own words.
          const speaker = Object.entries(entry.brandCodes ?? {}).find(([c]) =>
            line.fact.brands?.includes(c)
          )?.[1].name;
          expect(line.fact.brands?.length, name).toBe(1);
          expect(line.own, name).toContain(
            `${speaker ?? brandLines(entry)[0].name}'s announcement of ${formatFactDate(line.fact.asOf as string)} names it: `
          );
          expect(line.own, name).toEndWith(`${line.fact.fact}${passedGoalSuffix(line.fact)}`);
          continue;
        }
        checked++;
        expect(line.status, name).toBe(info.status);
        expect(line.fact.fact, name).toBe(info.fact);
        expect(line.kind === "flying", name).toBe(info.flying);
        if (line.kind === "flying") {
          // The answer first, then the lookup's own fact, whole. "Part of
          // its fleet" is said only of a standing that is still installing.
          const said = info.date_passed ? `${info.fact} ${info.date_passed}` : info.fact;
          expect(line.own, name).toEndWith(said);
          expect(info.status, name).toBe("installing");
          expect(line.own, name).toBe(`Yes, on part of its fleet. ${said}`);
        } else expect(line.own, name).toStartWith(`${info.lead.replace(info.airline, name)}.`);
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
          expect(g.text.includes("at either of them"), b.name).toBe(g.brands.length === 2);
          expect(g.text.includes("at any of them"), b.name).toBe(g.brands.length > 2);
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
      const rowIds = new Set(brandFactIds(entry).values());
      let rows = 0;
      for (const [, href] of panel.matchAll(/href="([^"]+)"/g)) {
        // A dated row of this same page, or a source.
        if (href.startsWith("#")) {
          rows++;
          expect(rowIds.has(href.slice(1)), `${entry.slug} ${href}`).toBe(true);
          continue;
        }
        expect(href, entry.slug).toMatch(/^https?:\/\//);
        expect(href, entry.slug).not.toContain(hub.canonicalHost);
      }
      expect(rows, entry.slug).toBeGreaterThan(0);
    }
  });
});

describe("a brand's redirect opens the panel on its own line", () => {
  test("a brand alias redirects to its group's page with the brand as the anchor; a plain alias carries none", async () => {
    let anchored = 0;
    let byName = 0;
    const spelled = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    for (const entry of AIRLINE_FACTS) {
      const lines = brandLines(entry);
      for (const alias of entry.aliases ?? []) {
        const res = await get(`/airlines/${alias}`);
        expect(res.status, alias).toBe(301);
        const target = `https://${hub.canonicalHost}/airlines/${entry.slug}`;
        // The brand's own anchor, or the line whose full name the alias spells.
        const anchor =
          lines.find((b) => b.anchor === alias)?.anchor ??
          lines.find((b) => b.anchor && spelled(b.name) === alias)?.anchor;
        if (anchor) {
          anchored++;
          if (anchor !== alias) byName++;
          expect(res.headers.get("Location"), alias).toBe(`${target}#${anchor}`);
          expect(brandAnchor(alias, entry.slug)).toBe(anchor);
        } else {
          expect(res.headers.get("Location"), alias).toBe(target);
          expect(brandAnchor(alias, entry.slug)).toBeNull();
        }
      }
    }
    expect(anchored).toBeGreaterThan(15);
    expect(byName).toBeGreaterThan(0);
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

  test("the anchored line is in the page, hidden until targeted, drawn first, directly before its group's row, with the brand's own words", async () => {
    for (const entry of groupEntries()) {
      const body = await page(entry.slug);
      const panel = panelOf(body) as string;
      // In the markup each group's own lines stand directly before its row,
      // in the group's order: the stylesheet counts rows from one to the other.
      expect(
        panelRows(panel).map((r) => r.own ?? "group"),
        entry.slug
      ).toEqual(
        brandGroups(entry).flatMap((g) => [
          ...g.brands.flatMap((b) => (b.anchor ? [b.anchor] : [])),
          "group",
        ])
      );
      for (const line of brandLines(entry)) {
        if (!line.anchor) continue;
        const own = panel.match(
          new RegExp(`<li id="${line.anchor}" data-brand-own="" class="([^"]*)">([\\s\\S]*?)</li>`)
        );
        if (!own) throw new Error(`${entry.slug}: no own line for ${line.anchor}`);
        expect(own[1].split(" "), line.anchor).toEqual(
          expect.arrayContaining(["hidden", "target:block", "order-first"])
        );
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
    expect(css).toContain(".order-first{order:-");
    const panel = panelOf(body) as string;
    expect(panel).not.toMatch(/<script|onclick|onload/i);
  });

  test("a brand that arrives by its own name is not said a second time in its group's row", async () => {
    const css = await (async () => {
      const href = (await page("lufthansa")).match(
        /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/
      )?.[1];
      return (await get(href as string)).text();
    })();
    const hide = css.match(
      /\[data-brand-own\]:target\+\[data-brand-group\]\[data-solo\][^{]*\{display:none\}/
    )?.[0];
    if (!hide) throw new Error("no rule hides a targeted brand's second mention");
    const show = css.match(
      /\[data-brand-own\]:target\+li \[data-alone\][^{]*\{display:inline\}/
    )?.[0];
    if (!show) throw new Error("no rule shows the other brand's own sentence");
    const rule = (hops: number, attr: string) =>
      `[data-brand-own]:target${"+li".repeat(hops)} ${attr}`;
    let named = 0;
    let solo = 0;
    let pairs = 0;
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const g of brandGroups(entry)) {
        const row = groupRowOf(panel, g.brands[0].name);
        const anchored = g.brands.filter((b) => b.anchor);
        // A row that holds only that brand goes whole.
        expect(row.startsWith('<li data-brand-group="'), entry.slug).toBe(true);
        expect(/^<li[^>]* data-solo=""/.test(row), g.brands[0].name).toBe(
          g.brands.length === 1 && anchored.length === 1
        );
        if (g.brands.length === 1) {
          solo += anchored.length;
          continue;
        }
        for (const b of anchored) {
          named++;
          const hops = hopsOf(g.brands, b);
          // Its name, wherever the row says it, is marked with the count the
          // stylesheet holds a rule for.
          const marked = [
            ...row.matchAll(
              new RegExp(
                `<span data-hops="(\\d)">(?:<span[^>]*>, </span>)?${escaped(b.name)}</span>`,
                "g"
              )
            ),
          ];
          expect(marked.length, b.name).toBeGreaterThan(0);
          // Outside those marks, the hidden sentences and the source links'
          // own labels, the row does not say it.
          const rest = row
            .replace(/<a [\s\S]*?<\/a>/g, "")
            .replace(/<span class="hidden"[\s\S]*?<\/span>/g, "")
            .replace(/<span data-hops="\d">(?:<span[^>]*>, <\/span>)?[^<]*<\/span>/g, "");
          expect(words(rest), b.name).not.toContain(escaped(b.name));
          for (const m of marked) expect(Number(m[1]), b.name).toBe(hops);
          expect(hide, b.name).toContain(rule(hops, `[data-hops="${hops}"]`));
        }
        // The first name's comma goes with it.
        if (anchored.includes(g.brands[0])) {
          expect(row, g.brands[0].name).toContain(
            `<span data-hops="${hopsOf(g.brands, g.brands[0])}">, </span>`
          );
        }
        // Two brands less one is one brand: the sentence said of both gives
        // way to the other's own sentence.
        const alone = [
          ...row.matchAll(/<span class="hidden" data-alone="" data-hops="(\d)">([^<]*)<\/span>/g),
        ];
        if (g.brands.length !== 2) {
          expect(alone.length, entry.slug).toBe(0);
          expect(row, entry.slug).not.toContain("data-plural");
          continue;
        }
        pairs++;
        expect(row).toContain(`<span data-plural="">${escaped(g.text)}</span>`);
        expect(alone.map((m) => [Number(m[1]), m[2]])).toEqual(
          anchored.map((b) => [
            hopsOf(g.brands, b),
            escaped((g.brands.find((x) => x !== b) as BrandLine).own),
          ])
        );
        for (const m of alone) {
          expect(show).toContain(rule(Number(m[1]), `[data-alone][data-hops="${m[1]}"]`));
          expect(hide).toContain(rule(Number(m[1]), "[data-plural]"));
        }
      }
    }
    expect(named).toBeGreaterThan(10);
    expect(solo).toBeGreaterThan(1);
    expect(pairs).toBeGreaterThan(2);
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
  const rows = (markup: string) =>
    markup.split(/<li (?:id="[^"]*" )?class="py-3 border-b/).length - 1;

  test("a long list keeps its newest three open, and the rows the group panel links to, and folds the rest under one line that says how many and back to when", async () => {
    let folded = 0;
    let kept = 0;
    for (const entry of contentOnlyFacts()) {
      const facts = currentFacts(entry.facts);
      const body = await page(entry.slug);
      const list = body.slice(body.indexOf(`${escaped(entry.name)}: sources`));
      const fold = list.match(/<details[^>]*data-earlier-facts=""[^>]*>([\s\S]*?)<\/details>/);
      if (facts.length <= 4) {
        expect(fold, entry.slug).toBeNull();
        continue;
      }
      // A row the group panel links to stays open with the newest three.
      const linked = brandFactIds(entry);
      const open = facts.filter((f, i) => i < 3 || linked.has(f));
      if (linked.size > 0) kept += open.length - 3;
      // The panel can link to every older row: then there is nothing to fold.
      if (open.length === facts.length) {
        expect(fold, entry.slug).toBeNull();
        continue;
      }
      folded++;
      if (!fold) throw new Error(`${entry.slug}: ${facts.length} rows and no fold`);
      expect(fold[0], entry.slug).not.toMatch(/<details[^>]* open/);
      const summary = words(fold[1].match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? "");
      const hidden = facts.filter((f) => !open.includes(f));
      const oldest = formatFactDate(factStamp(hidden[hidden.length - 1]).date);
      expect(summary, entry.slug).toBe(`Earlier: ${hidden.length} more, back to ${oldest}`);
      expect(rows(fold[1]), entry.slug).toBe(hidden.length);
      expect(rows(list.slice(0, list.indexOf("<details"))), entry.slug).toBe(open.length);
      // Nothing is dropped, and the open rows keep the list's order.
      const places = facts.map((f) => list.indexOf(escaped(f.fact).replace(/"/g, "&quot;")));
      for (const [i, f] of facts.entries()) {
        expect(places[i], `${entry.slug} row ${i}`).toBeGreaterThan(-1);
        expect(places[i] < list.indexOf("<details"), `${entry.slug} row ${i}`).toBe(
          open.includes(f)
        );
      }
      const openPlaces = open.map((f) => places[facts.indexOf(f)]);
      expect(openPlaces, entry.slug).toEqual([...openPlaces].sort((a, b) => a - b));
    }
    expect(folded).toBeGreaterThan(0);
    // Somewhere the panel does hold a row out of the fold.
    expect(kept).toBeGreaterThan(0);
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
    expect(emirates).toContain("Earlier target · Emirates said on January 28, 2026, through its");
  });
});

describe("Air Busan and Air Seoul", () => {
  test("their plan is called their group's, on the page and in a lookup; Jin Air, flying, answers as itself", () => {
    for (const code of ["BX", "RS"]) {
      expect(untrackedAirlineInfo(`${code}100`)?.caveat, code).toBe(
        "This is its group's plan, not a check of this flight."
      );
    }
    expect(untrackedAirlineInfo("LJ100")?.caveat).toBe(
      "This is the airline-wide picture, not an answer for this flight: nothing we hold names the aircraft on it."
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

  test('"the plan is their group\'s" is cited to the fact in which the group speaks, beside the report that names them', async () => {
    let cited = 0;
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
        const line = brandLines(entry).find((b) => b.name === brand.name);
        if (!brand.groupFact) {
          expect(line?.groupPlan, brand.name).toBeUndefined();
          continue;
        }
        cited++;
        expect(brand.namedByGroup, brand.name).toBe(true);
        const plan = line?.groupPlan;
        if (!plan) throw new Error(`${brand.name}: no group plan fact`);
        // A current fact of this entry, the group's own words (not a report),
        // which names the brand; and not the fact the lookup answers with.
        expect(currentFacts(entry.facts), brand.name).toContain(plan);
        expect(plan.source.url, brand.name).toBe(brand.groupFact);
        expect(plan.source.secondHand, brand.name).toBeUndefined();
        expect(plan.fact, brand.name).toContain(brand.name);
        expect(plan, brand.name).not.toBe(line?.fact);
        expect(untrackedAirlineInfo(`${code}100`)?.fact, brand.name).toBe(line?.fact.fact);
        // Shown under the brand's own line and once in its group's row.
        const own = panel.match(new RegExp(`<li id="${brand.alias}"[\\s\\S]*?</li>`))?.[0] ?? "";
        const row = groupRowOf(panel, brand.name);
        for (const markup of [own, row]) {
          expect(words(markup), brand.name).toContain(escaped("The group's plan: "));
          expect(markup.split(`href="${escaped(plan.source.url)}"`).length, brand.name).toBe(2);
        }
        const group = brandGroups(entry).find((g) => g.brands.some((b) => b.name === brand.name));
        expect(group?.sources.filter((s) => s.groupPlan).map((s) => s.fact)).toEqual([plan]);
      }
    }
    expect(cited).toBeGreaterThan(1);
  });
});

describe("the panel says one state for one airline, in a reader's words", () => {
  test("a flying group's pill and sentence agree, and neither is the stage word of the page", async () => {
    let flying = 0;
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const g of brandGroups(entry).filter((x) => x.kind === "flying")) {
        flying++;
        expect(g.statusLabel).toBe("Part of the fleet");
        expect(g.text).toStartWith(
          g.brands.length > 1
            ? "Yes, on part of each airline's fleet, "
            : "Yes, on part of its fleet, "
        );
        const row = groupRowOf(panel, g.brands[0].name);
        expect(words(row)).toContain("Part of the fleet");
        expect(words(row)).not.toMatch(/Installing|Flying with Starlink/);
      }
    }
    expect(flying).toBeGreaterThan(2);
  });

  test("where a group rests on several facts, each receipt is one run of text: the brands, the date, the source", async () => {
    let lists = 0;
    for (const entry of groupEntries()) {
      const panel = panelOf(await page(entry.slug)) as string;
      for (const g of brandGroups(entry)) {
        const row = groupRowOf(panel, g.brands[0].name);
        const receipts = row.match(/<ul[^>]*data-brand-receipts=""[^>]*>([\s\S]*?)<\/ul>/)?.[1];
        if (!receipts) throw new Error(`${entry.slug}: no receipts`);
        const items = receipts.split(/<li[^>]*>/).slice(1);
        expect(items.length, entry.slug).toBe(g.sources.length);
        for (const [i, s] of g.sources.entries()) {
          const stamp = factStamp(s.fact);
          const label = s.groupPlan
            ? "The group's plan: "
            : g.sources.length > 1
              ? `${s.names.join(", ")}: `
              : "";
          // No block inside: name, date and link wrap as one line of text.
          expect(items[i], entry.slug).not.toMatch(/<(div|p|li)\b/);
          expect(words(items[i]), entry.slug).toStartWith(
            escaped(`${label}${stamp.label} ${formatFactDate(stamp.date)} ↓ · `)
          );
          expect(items[i], entry.slug).toContain(`href="${escaped(s.fact.source.url)}"`);
        }
        if (g.sources.length > 1) lists++;
      }
    }
    expect(lists).toBeGreaterThan(3);
  });

  test("the Indigo panel gives a year only to the airlines whose own fact gives it, and says in plain words that two have announced nothing themselves", async () => {
    const indigo = AIRLINE_FACTS.find((e) => e.slug === "cebu-pacific-indigo");
    if (!indigo) throw new Error("no cebu-pacific-indigo entry");
    // Every held fact that names 2027 speaks for one airline alone, Frontier,
    // Wizz Air or Cebu Pacific, so only their row of the panel may give the year.
    const dated = currentFacts(indigo.facts).filter((f) => /2027/.test(f.fact));
    expect(dated.length).toBeGreaterThan(1);
    for (const f of dated) expect([["F9"], ["W6"], ["5J"]]).toContainEqual(f.brands as string[]);
    expect(new Set(dated.flatMap((f) => f.brands))).toEqual(new Set(["F9", "W6", "5J"]));
    const body = await page(indigo.slug);
    const panel = (panelOf(body) as string).replace(
      /<li id="[^"]*" data-brand-own=""[\s\S]*?<\/li>/g,
      ""
    );
    const announced = words(groupRowOf(panel, "Frontier"));
    expect(announced).toContain("Announced for 2027");
    expect(announced).toContain("Cebu Pacific, Frontier, Wizz Air");
    // A data-alone sentence shows only while one brand's own line is open,
    // and quotes Cebu Pacific's fact, with its year, as Cebu Pacific's.
    const named = words(
      groupRowOf(panel, "Volaris").replace(/<span[^>]*data-alone=""[^>]*>[^<]*<\/span>/g, "")
    );
    expect(named).not.toMatch(/\b20(2[7-9]|3\d)\b/);
    expect(named).toContain("Named only");
    expect(named).toContain(
      "We hold no Starlink announcement from any of these airlines themselves. Cebu Pacific&#x27;s announcement of Jul 14, 2026 names each of them, and is linked below."
    );
    const group = brandGroups(indigo).find((g) => g.kind === "named");
    expect(group?.brands.map((b) => b.name)).toEqual(["Volaris", "JetSMART"]);
    for (const code of ["Y4", "JA"]) expect(untrackedAirlineInfo(`${code}100`)).toBeNull();
  });

  // The page's headline and pill name a year. They may, only for the brands
  // whose own dated fact names it, and the panel says which those are.
  test("a brand's start is a year its own fact gives, and the headline names only those brands beside it", () => {
    let held = 0;
    for (const entry of AIRLINE_FACTS) {
      const brands = [
        ...(entry.ownBrand?.starts ? [[entry.iata, entry.ownBrand] as const] : []),
        ...Object.entries(entry.brandCodes ?? {}).filter(([, b]) => b.starts),
      ];
      for (const [code, brand] of brands) {
        held++;
        const year = brand.starts?.match(/\b20\d\d\b/)?.[0];
        expect(year, `${entry.slug} ${code}: a start names a year`).toBeDefined();
        const own = currentFacts(entry.facts).filter(
          (f) => f.asOf && f.brands?.length === 1 && f.brands[0] === code
        );
        expect(
          own.some((f) => f.fact.includes(year as string)),
          `${entry.slug} ${code}: no fact of its own names ${year}`
        ).toBe(true);
        const line = brandLines(entry).find((b) => b.name === brand.name);
        expect(line?.kind, `${entry.slug} ${code}`).toBe("announced");
        expect(line?.statusLabel, `${entry.slug} ${code}`).toBe(brand.starts);
      }
    }
    expect(held).toBeGreaterThan(0);

    const indigo = AIRLINE_FACTS.find((e) => e.slug === "cebu-pacific-indigo");
    if (!indigo) throw new Error("no cebu-pacific-indigo entry");
    const [, tail] = (indigo.headline as string).split(" — ");
    expect(tail).toBe("Frontier, Wizz Air & Cebu Pacific Announced for 2027");
    for (const name of ["Volaris", "JetSMART"]) expect(tail).not.toContain(name);
    // The entry's own code answers under its one airline's name, not the page's.
    expect(untrackedAirlineInfo("5J100")?.airline).toBe("Cebu Pacific");
    expect(untrackedAirlineInfo("5J100")?.lead).not.toContain("Frontier");
    expect(untrackedAirlineInfo("5J100")?.fact).toContain("expects its rollout to begin in 2027");
    expect(untrackedAirlineInfo("F9100")?.airline).toBe("Frontier");
  });
});
