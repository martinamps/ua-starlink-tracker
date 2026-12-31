/**
 * Hub /airlines surfaces + cross-site footer links. Coverage derives from the
 * registry and the rollout-facts roster (every airline, every live site) —
 * shapes only, no value pins.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { freeLineLimit, freeTermsFor } from "../src/airlines/free-terms";
import { READ_FACT_ENTERED } from "../src/airlines/read-fact-entries";
import {
  AIRLINES,
  type AirlineConfig,
  SITES,
  airlineSlug,
  hubContentAirlines,
  isHubContent,
  siteForAirline,
} from "../src/airlines/registry";
import { withMainlineEvidence } from "../src/airlines/rollout-evidence";
import {
  AIRLINE_FACTS,
  contentOnlyFacts,
  factHash,
  factStamp,
  factsBySlug,
  factsForCode,
  factsStamp,
  formatFactDate,
} from "../src/airlines/rollout-facts";
import { factsHeadline, trackedHeadline } from "../src/components/airlines-page";
import { factsPageStage } from "../src/components/atoms";
import { dateRuns } from "../src/components/ui/format";
import { storedMainlineEvidence } from "../src/database/airline-count";
import { createReaderFactory } from "../src/database/reader";
import { createApp, hubAirlinePageIndexable, hubUrlFamilies } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;
let getReader: ReturnType<typeof createReaderFactory>;
let db: ReturnType<typeof openSnapshot>;

beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
  getReader = createReaderFactory(db);
});

const hub = SITES.airline;
const get = (path: string, host: string) =>
  app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));

// Brand names carry ampersands ("British Airways, Iberia ... & LEVEL"); React
// escapes them on the way out, so assert against the escaped form rather than
// forbidding the character in content.
const html = (s: string) => s.replace(/&/g, "&amp;");
// Prose also carries apostrophes and quotation marks, which React writes as
// entities.
const prose = (s: string) => html(s).replace(/'/g, "&#x27;").replace(/"/g, "&quot;");

// The tracked roster on /airlines — the registry's declared hub CONTENT
// population (publicInHub, plus hubContentOnly airlines like QR).
const trackedRoster = () => hubContentAirlines();
// Anything the registry does not publish on the hub stays invisible there —
// except as its own content-only facts entry (AF before it is published).
const invisibleAirlines = () =>
  Object.values(AIRLINES).filter(
    (a) => !trackedRoster().includes(a) && !contentOnlyFacts().some((e) => e.iata === a.iata)
  );

describe("hub /airlines index", () => {
  test("the hub homepage title counts the same airlines its roster link does", async () => {
    const body = (await (await get("/", hub.canonicalHost)).text()).replace(/<!-- -->/g, "");
    const titled = body.match(/<title>[^<]*?(\d+) Airlines Compared<\/title>/)?.[1];
    expect(titled).toBeDefined();
    expect(body).toContain(`All ${titled} airlines`);
  });

  test("serves on the hub and lists the tracked roster plus every facts entry", async () => {
    const res = await get("/airlines", hub.canonicalHost);
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const cfg of trackedRoster()) {
      expect(body, `index missing ${cfg.name}`).toContain(cfg.name);
      expect(body, `index missing link to ${airlineSlug(cfg)}`).toContain(
        `/airlines/${airlineSlug(cfg)}`
      );
    }
    for (const entry of contentOnlyFacts()) {
      expect(body, `index missing ${entry.name}`).toContain(html(entry.name));
      expect(body, `index missing link to ${entry.slug}`).toContain(`/airlines/${entry.slug}`);
    }
    for (const cfg of invisibleAirlines()) {
      expect(body, `index leaks ${cfg.name}`).not.toContain(cfg.name);
    }
  });

  // The loop above is empty whenever every registry airline is published, so
  // it cannot be the guard on its own. This pins the rule itself against flag
  // combinations no live airline currently has — including the one that
  // matters: publicInHub false without hubContentOnly must stay off the hub,
  // and `enabled: false` must never be published whatever the other flags say.
  test("the hub-content rule keeps unpublished airlines out, whatever the flags", () => {
    const flags = (
      enabled: boolean,
      publicInHub: boolean,
      hubContentOnly?: boolean
    ): Pick<AirlineConfig, "enabled" | "publicInHub" | "hubContentOnly"> => ({
      enabled,
      publicInHub,
      hubContentOnly,
    });
    expect(isHubContent(flags(true, true))).toBe(true);
    expect(isHubContent(flags(true, false, true))).toBe(true);
    expect(isHubContent(flags(true, false)), "hidden airline leaked onto the hub").toBe(false);
    expect(isHubContent(flags(true, false, false)), "hidden airline leaked onto the hub").toBe(
      false
    );
    for (const hidden of [flags(false, true), flags(false, false, true), flags(false, false)]) {
      expect(isHubContent(hidden), "disabled airline published").toBe(false);
    }
    // And the registry actually routes through that rule.
    expect(hubContentAirlines().every(isHubContent)).toBe(true);
    expect(Object.values(AIRLINES).filter(isHubContent)).toEqual(hubContentAirlines());
  });

  test("the tracked table's figure cells can wrap: a source line alone is wider than a phone", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    const table = body.slice(body.indexOf("<table"), body.indexOf("</table>"));
    const figureCells = table.match(/<td class="[^"]*text-right[^"]*text-primary[^"]*"/g) ?? [];
    expect(figureCells.length).toBeGreaterThan(0);
    for (const cell of figureCells) expect(cell).not.toContain("whitespace-nowrap");
  });

  // The airline lists: every table but the stated counts' own, whose rows are
  // dated counts and carry no stage.
  const listTables = (body: string) =>
    (body.match(/<table[\s\S]*?<\/table>/g) ?? []).filter((t) => !t.includes("data-count-rows="));

  // The status column shows from sm, and only in a table frame as wide as that
  // table's columns need: at a reader's larger text a tablet's frame is
  // narrower, and the columns pushed the table past its panel. Elsewhere the
  // pill is under the name.
  const BESIDE_NAME = /hidden sm:@min-\[[\d.]+rem\]:table-cell/;
  // Beside the name a pill's words are held together by no-break spaces, so
  // it breaks only before its scope; the text is the same.
  const words = (html: string | undefined) => html?.replace(/\u00a0/g, " ");

  test("on a phone the stage sits under the airline's name, in every table: a third column cut the figures off at 360px", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    const tables = listTables(body);
    expect(tables.length).toBeGreaterThanOrEqual(2);
    for (const table of tables) {
      const status = table.match(/<th[^>]*>Status<\/th>/)?.[0] ?? "";
      expect(status).toMatch(BESIDE_NAME);
      const rows = table.match(/<tr>[\s\S]*?<\/tr>/g)?.slice(1) ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const cells = row.match(/<td[\s\S]*?<\/td>/g) ?? [];
        // The same pill twice: under the name where the column is hidden, in
        // its own column where it shows.
        const underName = cells[0].match(
          /<span class="[^"]*sm:@min-\[[\d.]+rem\]:hidden[^"]*">(<span[\s\S]*?<\/span>)<\/span>/
        );
        expect(underName).not.toBeNull();
        expect(cells[1]).toMatch(BESIDE_NAME);
        const inColumn = cells[1].match(/<span class="[^"]*" style="[^"]*">[^<]+<\/span>/);
        expect(inColumn).not.toBeNull();
        expect(words(underName?.[1])).toBe(words(inColumn?.[0]));
      }
    }
  });

  // Fault 12 of the 30 Nov phone read: the home page and /airlines listed the
  // tracked airlines in two orders.
  test("the hub home and /airlines list the tracked airlines in one order", async () => {
    const names = hubContentAirlines().map((c) => c.name);
    // Each row's first airline name: a row's note may name a partner airline.
    const order = (rows: string[]) =>
      rows
        .map(
          (row) =>
            names
              .map((n) => ({ n, at: row.indexOf(n) }))
              .filter((x) => x.at >= 0)
              .sort((a, b) => a.at - b.at)[0]?.n
        )
        .filter(Boolean);
    const home = await (await get("/", hub.canonicalHost)).text();
    const list = home.slice(home.indexOf("Where each tracked rollout stands"));
    const homeOrder = order(list.slice(0, list.indexOf("</ul>")).split("<li").slice(1));
    const index = await (await get("/airlines", hub.canonicalHost)).text();
    const table = index.slice(index.indexOf("<tbody"), index.indexOf("</tbody>"));
    expect(homeOrder).toHaveLength(names.length);
    expect(order(table.split("<tr").slice(1))).toEqual(homeOrder);

    // The home's airline chip groups keep that order too, within each group.
    const nav = home.slice(home.indexOf('aria-label="Airlines"'));
    const groups = nav.slice(0, nav.indexOf("</nav>")).split("<h2").slice(1);
    const chipped = groups.flatMap((g) => {
      const inGroup = order(g.split("<a").slice(1));
      expect(inGroup).toEqual(homeOrder.filter((n) => inGroup.includes(n)));
      return inGroup;
    });
    expect(chipped.sort()).toEqual([...homeOrder].sort());

    // And every facts page's "Airlines we track" chips, which name each
    // airline by its short name.
    const short = (name: string) => hubContentAirlines().find((c) => c.name === name)?.shortName;
    const shortOrder = homeOrder.map((n) => short(n as string));
    const shorts = hubContentAirlines().map((c) => c.shortName);
    for (const entry of contentOnlyFacts()) {
      const page = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      const panel = page.slice(page.indexOf("Airlines we track"));
      const chips = panel
        .slice(0, panel.indexOf("</section>"))
        .split("<a")
        .slice(1)
        .map((chip) => shorts.find((n) => new RegExp(`\\b${n}\\b`).test(chip)));
      expect(chips, entry.slug).toEqual(shortOrder);
    }
  });

  // Fault 13 of the 30 Nov phone read: drawn by the stylesheet (content:), the
  // phone copy's words were invisible to find-in-page. Both copies are real
  // text, and display:none keeps one of them out of each width's reading.
  test("a row's stage is real text in both layouts, each hidden at the other's widths", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    // The stylesheet draws only a stacked count's and date's heading words.
    const drawn = new Set([...body.matchAll(/data-label="([^"]*)"/g)].map((m) => m[1]));
    expect([...drawn].sort()).toEqual(["As of", "With Starlink"]);
    const tables = listTables(body);
    expect(tables.length).toBeGreaterThanOrEqual(2);
    let rowsRead = 0;
    for (const table of tables) {
      for (const row of table.match(/<tr>[\s\S]*?<\/tr>/g)?.slice(1) ?? []) {
        const [name, status] = row.match(/<td[\s\S]*?<\/td>/g) ?? [];
        const phone = name.match(
          /<span class="mt-1\.5 block [^"]*sm:@min-\[[\d.]+rem\]:hidden"><span[^>]*>([^<]+)<\/span>/
        )?.[1];
        const wide = status.match(/<span[^>]*>([^<]+)<\/span>/)?.[1];
        expect(phone).toBeDefined();
        expect(phone).toBe(words(wide));
        expect(status).toMatch(BESIDE_NAME);
        rowsRead++;
      }
    }
    expect(rowsRead).toBeGreaterThan(2);
  });

  test("a figure's source line never breaks inside its date, and keeps its words", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    const table = body.slice(body.indexOf("<table"), body.indexOf("</table>"));
    const lines =
      table.match(/<span class="block text-xs text-muted[^"]*">[\s\S]*?<\/span>(?=<|$)/g) ?? [];
    const dated = lines.filter((l) => /\b[A-Z][a-z]{2} \d{1,2}, \d{4}/.test(l));
    expect(dated.length).toBeGreaterThan(0);
    for (const line of dated) {
      expect(line).toMatch(/<span class="whitespace-nowrap">[A-Z][a-z]{2} \d{1,2}, \d{4}<\/span>/);
    }
    const text = "18 A321neos, per Alaska's tracker as of Oct 26, 2026 and Nov 3";
    expect(
      dateRuns(text)
        .map((r) => r.text)
        .join("")
    ).toBe(text);
    expect(
      dateRuns(text)
        .filter((r) => r.date)
        .map((r) => r.text)
    ).toEqual(["Oct 26, 2026", "Nov 3"]);
    expect(dateRuns("no date here")).toEqual([{ text: "no date here", date: false }]);
  });

  test("negative entries are grouped under an explicit not-Starlink section", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    expect(body).toContain("Not Starlink");
    for (const entry of contentOnlyFacts().filter((e) => e.status === "not_starlink")) {
      expect(body, `negatives section missing ${entry.name}`).toContain(html(entry.name));
    }
  });

  // An airline with no Starlink deal announced has not chosen anything we
  // know of: the list's description counts the two kinds of no apart.
  test("the list's description counts a choice of another system apart from no deal announced", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    const described = body.match(/"@type":"WebPage"[^}]*?"description":"([^"]*)"/)?.[1] ?? "";
    const noes = contentOnlyFacts().filter((e) => e.status === "not_starlink");
    const unannounced = noes.filter((e) => e.negative === "unannounced").length;
    expect(unannounced).toBeGreaterThan(0);
    expect(noes.length - unannounced).toBeGreaterThan(0);
    expect(described).toContain(`${noes.length - unannounced} airlines that chose another system`);
    expect(described).toContain(`${unannounced} airlines with no Starlink deal announced`);
    expect(described).not.toContain("something else");
  });

  test("each roster row's summary sits in the name cell, which phones show", async () => {
    const body = await (await get("/airlines", hub.canonicalHost)).text();
    const firstCells = body
      .split("<tr")
      .slice(1)
      .map((row) => row.split("</td>")[0]);
    for (const entry of contentOnlyFacts()) {
      const cell = firstCells.find((c) => c.includes(`href="/airlines/${entry.slug}"`));
      expect(cell, `${entry.slug} row`).toBeDefined();
      expect(cell, `${entry.slug} summary under its name`).toContain(
        html(entry.summary).replace(/'/g, "&#x27;").replace(/"/g, "&quot;")
      );
    }
  });

  test("404s on every airline-scoped site", async () => {
    for (const site of Object.values(SITES).filter((s) => s.scope !== "ALL")) {
      const res = await get("/airlines", site.canonicalHost);
      expect(res.status, site.key).toBe(404);
    }
  });
});

describe("hub /airlines/{slug} detail pages (tracked airlines)", () => {
  test("every tracked airline serves, funneling to its live tracker where one exists", async () => {
    for (const cfg of trackedRoster()) {
      const res = await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost);
      expect(res.status, cfg.code).toBe(200);
      const body = await res.text();
      expect(body, cfg.code).toContain(cfg.name);
      expect(body, cfg.code).toContain(cfg.rollout.statusLabel);
      const liveHost = siteForAirline(cfg.code, true)?.canonicalHost;
      if (liveHost) {
        expect(body, `${cfg.code} page missing tracker CTA`).toContain(liveHost);
      }
    }
  });

  test("tracked pages render their dated facts with source links", async () => {
    for (const cfg of trackedRoster()) {
      const entry = factsForCode(cfg.code);
      if (!entry) continue;
      const body = await (await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost)).text();
      // Superseded facts stay on /timeline, not here.
      for (const fact of entry.facts.filter((f) => !f.superseded)) {
        const { date } = factStamp(fact);
        expect(body, `${cfg.code} missing stamp ${date}`).toContain(formatFactDate(date));
        expect(body, `${cfg.code} missing source ${fact.source.url}`).toContain(fact.source.url);
      }
    }
  });

  // The first line under the heading is the dated summary, and the line after
  // it names the newest dated source: both before the by-type panel, whose
  // phase note used to be the page's opening and carries no date.
  test("a tracked page opens with its dated summary and its newest source, ahead of the phase note", async () => {
    for (const cfg of trackedRoster()) {
      const entry = factsForCode(cfg.code);
      if (!entry) continue;
      const body = await (await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost)).text();
      const header = body.slice(body.indexOf("<header"), body.indexOf("</header>"));
      expect(header, `${cfg.code} summary`).toContain(prose(entry.summary));
      const newest = entry.facts
        .filter((f) => !f.superseded)
        .sort((a, b) => factStamp(b).date.localeCompare(factStamp(a).date))[0];
      expect(header, `${cfg.code} newest source`).toContain(`href="${html(newest.source.url)}"`);
      expect(header, `${cfg.code} newest date`).toContain(formatFactDate(factStamp(newest).date));
      const after = body.slice(body.indexOf("</header>"));
      // Read as the request reads it: Alaska's note follows the stored chart.
      const note = withMainlineEvidence(
        () => storedMainlineEvidence(db, "AS"),
        () => cfg.rollout.phaseNote
      );
      expect(after, `${cfg.code} phase note`).toContain(prose(note));
    }
  });

  // Qatar's page once led to the hub home's form with a button. It carries
  // the form itself now (tests/number-first.test.ts holds which pages do), so
  // no page's header sends the reader away for it, and Qatar's keeps the
  // sentence on what its answer rests on beside the form: under it, so a
  // phone's reader reaches the field first.
  test("no header links to the hub home's form, and Qatar's sentence stands beside its own", async () => {
    for (const cfg of trackedRoster()) {
      const body = await (await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost)).text();
      const header = body.slice(body.indexOf("<header"), body.indexOf("</header>"));
      expect(header, cfg.code).not.toContain('href="/#check"');
      if (cfg.code === "QR") {
        const box = body.slice(body.indexOf('data-flight-box=""'));
        const panel = box.slice(0, box.indexOf("</section>"));
        expect(panel.slice(0, panel.indexOf("<form"))).not.toMatch(/never by single aircraft/);
        expect(panel.slice(panel.indexOf("</form>"))).toMatch(/never by single aircraft/);
      } else {
        expect(body, cfg.code).not.toMatch(/never by single aircraft/);
      }
    }
    for (const e of contentOnlyFacts()) {
      const body = await (await get(`/airlines/${e.slug}`, hub.canonicalHost)).text();
      const header = body.slice(body.indexOf("<header"), body.indexOf("</header>"));
      expect(header, e.slug).not.toContain('href="/#check"');
    }
    const home = await (await get("/", hub.canonicalHost)).text();
    expect(home).toContain('id="check"');
  });

  // Publishing an airline whose facts entry lacks trackedCode would list its
  // slug twice (tracked + content-only) and drop its facts from the page.
  test("a hub-content airline's facts entry is tracked, never content-only", () => {
    for (const cfg of trackedRoster()) {
      const dup = contentOnlyFacts().find(
        (e) => e.slug === airlineSlug(cfg) || e.iata === cfg.iata
      );
      expect(dup?.slug, `${cfg.code}: set trackedCode on its rollout-facts entry`).toBeUndefined();
    }
  });

  test("IATA and case variants 301 to the canonical slug", async () => {
    for (const cfg of trackedRoster()) {
      for (const variant of [cfg.iata.toLowerCase(), airlineSlug(cfg).toUpperCase()]) {
        const res = await get(`/airlines/${variant}`, hub.canonicalHost);
        expect(res.status, variant).toBe(301);
        expect(res.headers.get("Location"), variant).toBe(
          `https://${hub.canonicalHost}/airlines/${airlineSlug(cfg)}`
        );
      }
    }
  });

  test("unknown airline 404s — no invented content", async () => {
    for (const slug of ["ryanair", "jet2", "not-an-airline"]) {
      expect(factsBySlug(slug)).toBeNull();
      const res = await get(`/airlines/${slug}`, hub.canonicalHost);
      expect(res.status, slug).toBe(404);
    }
  });
});

describe("hub airline pages answer first", () => {
  const h1Of = (body: string) =>
    body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1].replace(/<!-- -->/g, "") ?? "";
  const titleOf = (body: string) => body.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";

  test("a tracked page's H1 answers yes where its facts say Starlink is flying; its title is unchanged", async () => {
    for (const cfg of trackedRoster()) {
      if (cfg.communitySource) continue;
      const entry = factsForCode(cfg.code);
      const body = await (await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost)).text();
      const flying = entry?.status === "installing" || entry?.status === "complete";
      if (flying) {
        expect(h1Of(body), cfg.code).toStartWith(
          html(`Does ${entry?.titleName ?? entry?.shortName} Have Starlink? Yes — `)
        );
      } else {
        expect(h1Of(body), cfg.code).not.toContain("Yes");
      }
      expect(titleOf(body), cfg.code).toBeOneOf([
        `Does ${cfg.shortName} Have Starlink? By Aircraft Type`,
        `${cfg.name} Starlink Rollout`,
      ]);
    }
  });

  test("the headline's answer is the stage the lists show", () => {
    const stat = (starlink: number, total: number) => ({ starlink, total }) as never;
    const cfg = AIRLINES.UA as AirlineConfig;
    const entry = factsForCode("UA");
    expect(trackedHeadline(cfg, stat(10, 100), entry)).toEndWith("Yes — Rollout Under Way");
    expect(trackedHeadline(cfg, stat(70, 100), entry)).toEndWith("Yes — Mostly Done");
    expect(trackedHeadline(cfg, stat(100, 100), entry)).toEndWith("Yes — Rollout Complete");
    expect(trackedHeadline(cfg, stat(10, 100), null)).toBeNull();
    expect(
      trackedHeadline(cfg, stat(10, 100), entry && { ...entry, status: "announced" })
    ).toBeNull();
  });

  test("a tracked page says who the Wi-Fi is free for near the top, where its summary doesn't", async () => {
    for (const cfg of trackedRoster()) {
      const entry = factsForCode(cfg.code);
      if (cfg.communitySource || !entry) continue;
      const body = await (await get(`/airlines/${airlineSlug(cfg)}`, hub.canonicalHost)).text();
      const held = body
        .slice(body.indexOf("<h1"), body.indexOf("</header>"))
        .replace(/<!-- -->/g, "");
      // A hyphenated word is held on one line (at 360px Qatar's broke after "Gate-").
      for (const word of freeLineLimit(entry.slug)?.match(/\S+-\S+/g) ?? []) {
        expect(held, cfg.code).toContain(`<span class="whitespace-nowrap">${word}</span>`);
      }
      const header = held.replace(/<span class="whitespace-nowrap">([^<]*)<\/span>/g, "$1");
      const terms = freeTermsFor(entry.slug);
      const saysFree = /\bfree\b|complimentary|no cost/i.test(entry.summary);
      expect(header, cfg.code).not.toMatch(/<p[^>]*>\s*<\/p>/);
      if (terms && !saysFree) {
        expect(header, cfg.code).toContain(prose(`Starlink Wi-Fi is free for ${terms.freeFor}.`));
        const where = freeLineLimit(entry.slug);
        if (where) expect(header, cfg.code).toContain(prose(`${where}.`));
      } else {
        expect(header, cfg.code).not.toContain("Starlink Wi-Fi is free for");
      }
    }
  });

  test("an airline's own figure in a summary is joined to our count: its words, source and date", async () => {
    const joined = AIRLINE_FACTS.filter((e) => e.ownFigure);
    expect(joined.length).toBeGreaterThan(0);
    for (const entry of joined) {
      const own = entry.ownFigure!;
      expect(entry.summary.toLowerCase(), entry.slug).toContain(own.words.toLowerCase());
      const fact = entry.facts.find((f) => f.source.url === own.source);
      expect(fact, `${entry.slug}: ownFigure.source is not one of its facts`).toBeDefined();
      expect(fact?.superseded, entry.slug).toBeUndefined();
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      const note = body.match(/<p[^>]*data-own-figure=""[^>]*>([\s\S]*?)<\/p>/)?.[1];
      if (!note) continue; // no count card without fleet data
      const text = note.replace(/<[^>]+>/g, "").replace(/<!-- -->/g, "");
      expect(text, entry.slug).toContain(prose(own.words));
      expect(text, entry.slug).toContain(formatFactDate(factStamp(fact!).date));
    }
  });

  test("a page says how to tell on your own flight only where its entry holds the airline's way, with its source and date", async () => {
    let shown = 0;
    for (const entry of contentOnlyFacts()) {
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      const panel = body.match(/<section[^>]*data-flyer-check=""[^>]*>([\s\S]*?)<\/section>/)?.[1];
      if (!entry.flyerCheck) {
        expect(panel, entry.slug).toBeUndefined();
        continue;
      }
      shown++;
      const check = entry.flyerCheck;
      expect(panel, entry.slug).toBeDefined();
      expect(panel, entry.slug).toMatch(/<h2[^>]*>On your own flight<\/h2>/);
      const text = (panel as string).replace(/<!-- -->/g, "");
      expect(text, entry.slug).toContain(prose(check.text).replace(/"/g, "&quot;"));
      expect(text, entry.slug).toContain(`href="${html(check.source.url)}"`);
      const stamp = factStamp(check);
      expect(text.replace(/<[^>]+>/g, ""), entry.slug).toContain(
        `${stamp.label} ${formatFactDate(stamp.date)}`
      );
    }
    expect(shown).toBeGreaterThan(0);
  });

  test("every airline page's sections are headings, so a screen reader can jump between them", async () => {
    const pages = [
      ...trackedRoster()
        .filter((c) => !c.communitySource)
        .map((c) => airlineSlug(c)),
      ...contentOnlyFacts().map((e) => e.slug),
    ];
    for (const slug of pages) {
      const body = (await (await get(`/airlines/${slug}`, hub.canonicalHost)).text()).replace(
        /<!-- -->/g,
        ""
      );
      const h2s = [...body.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]);
      expect(
        h2s.some((h) => h.endsWith(": sources")),
        `${slug} sources heading`
      ).toBe(true);
      const entry = factsBySlug(slug);
      if (entry?.status !== "not_starlink")
        expect(h2s, `${slug} status heading`).toContain("Rollout status");
    }
  });

  test("a fact about another service is labelled with it", async () => {
    const withTopic = AIRLINE_FACTS.flatMap((e) =>
      e.facts.filter((f) => f.topic && !f.superseded).map((f) => ({ e, f }))
    );
    expect(withTopic.length).toBeGreaterThan(0);
    for (const { e, f } of withTopic) {
      const body = await (await get(`/airlines/${e.slug}`, hub.canonicalHost)).text();
      expect(body, e.slug).toContain(`${f.topic}</span> · <!-- -->${prose(f.fact)}`);
    }
  });

  test("a pill never says no twice", async () => {
    for (const entry of contentOnlyFacts()) {
      const label = factsPageStage(entry).label;
      expect(label, entry.slug).not.toMatch(/^No .*· No /);
    }
  });
});

describe("hub /airlines/{slug} facts pages (content-level roster)", () => {
  test("every entry serves with an as-of stamp and a source link per fact", async () => {
    for (const entry of contentOnlyFacts()) {
      const res = await get(`/airlines/${entry.slug}`, hub.canonicalHost);
      expect(res.status, entry.slug).toBe(200);
      const body = await res.text();
      expect(body, entry.slug).toContain(html(entry.name));
      for (const fact of entry.facts) {
        // Superseded facts leave the airline page by design (/timeline keeps them).
        if (fact.superseded) continue;
        const { label, date } = factStamp(fact);
        // Dated claims read "as of"; claims resting on an undated evergreen
        // source read "checked" — the reader must be able to tell them apart.
        expect(body, `${entry.slug} missing "${label}" stamp`).toContain(label);
        expect(body, `${entry.slug} missing stamp ${date}`).toContain(formatFactDate(date));
        expect(body, `${entry.slug} missing source ${fact.source.url}`).toContain(fact.source.url);
      }
    }
  });

  test("negative pages answer the question without overstating the negative", async () => {
    for (const entry of contentOnlyFacts().filter((e) => e.status === "not_starlink")) {
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      // Question form always — but only an airline that announced an
      // alternative gets the flat "No". Where we have merely found no
      // announcement, the headline says so, because a page whose own body
      // reads "treat this as unconfirmed" must not headline a verified No.
      expect(body, entry.slug).toContain("Have Starlink?");
      expect(body, entry.slug).toContain(html(factsHeadline(entry)));
      if (entry.negative === "unannounced") {
        expect(factsHeadline(entry), entry.slug).toContain("No Deal Announced");
      } else {
        expect(factsHeadline(entry), entry.slug).toContain("Have Starlink? No");
      }
      expect(body, `${entry.slug} missing insteadOf`).toContain(entry.insteadOf as string);
    }
  });

  // The honest statusLabel ("First aircraft flying") must survive onto the page
  // next to the headline: a one-aircraft rollout and a finished one both derive
  // "Yes" from `status` alone, and only the label separates them.
  test("every facts page shows its status label beside the headline", async () => {
    for (const entry of contentOnlyFacts()) {
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      expect(body, `${entry.slug} missing its status`).toContain(
        prose(factsPageStage(entry).label)
      );
    }
  });

  test("every facts title fits a SERP and says what the H1 says, without claiming a tracker", async () => {
    const decode = (s: string) =>
      s
        .replace(/&#x27;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
    for (const entry of contentOnlyFacts()) {
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      const title = decode(body.match(/<title>([^<]*)<\/title>/)?.[1] ?? "");
      expect(title.length, entry.slug).toBeLessThanOrEqual(60);
      expect(title, entry.slug).not.toContain("Tracker");
      if (!entry.title) expect(factsHeadline(entry).startsWith(title), entry.slug).toBe(true);
    }
  });

  test("the Delta explainer names what Delta chose instead", async () => {
    const body = await (await get("/airlines/delta", hub.canonicalHost)).text();
    expect(body).toContain("Does Delta Have Starlink? No");
    expect(body).toContain("Amazon Leo");
  });

  test("headlines name the airline the way searchers do", async () => {
    for (const entry of AIRLINE_FACTS.filter((e) => !e.headline)) {
      const name = entry.titleName ?? entry.shortName;
      expect(factsHeadline(entry).startsWith(`Does ${name} Have Starlink?`), entry.slug).toBe(true);
    }
    const body = await (await get("/airlines/turkish", hub.canonicalHost)).text();
    expect(body).toContain("<title>Does Turkish Airlines Have Starlink?");
  });

  // Fault 9 of the 30 Nov phone read: the Indigo Partners page asked about
  // three of the five airlines it answers for, as if the group were those three.
  test("a headline that asks about several airlines asks about every one its page answers for", () => {
    const listing = AIRLINE_FACTS.filter((e) => e.brandCodes && factsHeadline(e).startsWith("Do "));
    expect(listing.length).toBeGreaterThan(0);
    for (const entry of listing) {
      const names = [
        entry.ownBrand?.name,
        ...Object.values(entry.brandCodes ?? {}).map((b) => b.name),
      ];
      for (const name of names.filter(Boolean)) {
        expect(factsHeadline(entry), entry.slug).toContain(name as string);
      }
    }
  });

  test("the American page states the mainline scope and 2027 start", async () => {
    const body = await (await get("/airlines/american", hub.canonicalHost)).text();
    expect(body).toContain("Airbus");
    expect(body).toContain("2027");
    expect(body).toContain("Not Yet");
  });

  // Large airlines travellers ask about, each answered from its own dated
  // words. Only Jetstar announced another system; the rest are silence.
  test("the asked-about airlines serve wherever hub airline pages do, worded from their own pages", async () => {
    const asked = {
      "cathay-pacific": "unannounced",
      qantas: "unannounced",
      jetstar: "chose",
      "china-airlines": "unannounced",
      "malaysia-airlines": "unannounced",
    } as const;
    const index = await (await get("/airlines", hub.canonicalHost)).text();
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const llms = await (await app.dispatch(req("/llms.txt", hub.canonicalHost))).text();
    for (const [slug, negative] of Object.entries(asked)) {
      const entry = factsBySlug(slug);
      if (!entry) throw new Error(`no entry ${slug}`);
      expect(entry.status, slug).toBe("not_starlink");
      expect(entry.negative, slug).toBe(negative);
      for (const fact of entry.facts) expect(fact.source.by, slug).toBe("airline");
      const res = await get(`/airlines/${slug}`, hub.canonicalHost);
      expect(res.status, slug).toBe(200);
      expect(await res.text(), slug).toContain(html(factsHeadline(entry)));
      expect(index, slug).toContain(`/airlines/${slug}"`);
      expect(xml, slug).toContain(`<loc>https://${hub.canonicalHost}/airlines/${slug}</loc>`);
      expect(llms, slug).toContain(`https://${hub.canonicalHost}/airlines/${slug}`);
      const iata = await get(`/airlines/${entry.iata.toLowerCase()}`, hub.canonicalHost);
      expect(iata.status, slug).toBe(301);
    }
  });

  // The second batch: what each airline's own page or release says today.
  // Only LOT announced another system; the rest are silence.
  test("the second batch of asked-about airlines serves, worded from their own pages", async () => {
    const asked = {
      finnair: "unannounced",
      "tap-air-portugal": "unannounced",
      "lot-polish-airlines": "chose",
      "ethiopian-airlines": "unannounced",
      "vietnam-airlines": "unannounced",
    } as const;
    const index = await (await get("/airlines", hub.canonicalHost)).text();
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const llms = await (await app.dispatch(req("/llms.txt", hub.canonicalHost))).text();
    for (const [slug, negative] of Object.entries(asked)) {
      const entry = factsBySlug(slug);
      if (!entry) throw new Error(`no entry ${slug}`);
      expect(entry.status, slug).toBe("not_starlink");
      expect(entry.negative, slug).toBe(negative);
      for (const fact of entry.facts) expect(fact.source.by, slug).toBe("airline");
      const res = await get(`/airlines/${slug}`, hub.canonicalHost);
      expect(res.status, slug).toBe(200);
      expect(await res.text(), slug).toContain(html(factsHeadline(entry)));
      expect(index, slug).toContain(`/airlines/${slug}"`);
      expect(xml, slug).toContain(`<loc>https://${hub.canonicalHost}/airlines/${slug}</loc>`);
      expect(llms, slug).toContain(`https://${hub.canonicalHost}/airlines/${slug}`);
      const iata = await get(`/airlines/${entry.iata.toLowerCase()}`, hub.canonicalHost);
      expect(iata.status, slug).toBe(301);
    }
  });

  // The page's meta description is the summary cut to whole sentences, so the
  // 717s' no has to sit inside that cut to reach a search result.
  test("Hawaiian's description keeps the 717 interisland no", async () => {
    const body = await (await get("/airlines/hawaiian", hub.canonicalHost)).text();
    const meta = body.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(meta).toContain("717 interisland jets");
    expect(meta).not.toContain("…");
  });

  test("aliases 301 to their canonical entry", async () => {
    for (const entry of AIRLINE_FACTS) {
      for (const alias of entry.aliases ?? []) {
        const res = await get(`/airlines/${alias}`, hub.canonicalHost);
        expect(res.status, alias).toBe(301);
        // A brand's alias carries the brand as the page anchor, and nothing
        // else after the slug (tests/group-brands.test.ts says which do).
        expect(res.headers.get("Location")?.split("#")[0], alias).toBe(
          `https://${hub.canonicalHost}/airlines/${entry.slug}`
        );
      }
    }
  });

  // A reader or an assistant that guesses an airline's address writes its
  // full name; each of these answered 404 before it was an alias.
  test("an airline's full name leads to its page", async () => {
    const fullNames: Array<[string, string]> = [
      ["united-airlines", "united"],
      ["alaska-airlines", "alaska"],
      ["hawaiian-airlines", "hawaiian"],
      ["qatar-airways", "qatar"],
      ["turkish-airlines", "turkish"],
      ["delta-air-lines", "delta"],
      ["asiana-airlines", "korean-air"],
      ["american-airlines", "american"],
    ];
    for (const [path, slug] of fullNames) {
      const res = await get(`/airlines/${path}`, hub.canonicalHost);
      expect(res.status, path).toBe(301);
      const to = res.headers.get("Location") ?? "";
      expect(to.split("#")[0], path).toBe(`https://${hub.canonicalHost}/airlines/${slug}`);
      expect((await get(new URL(to).pathname, hub.canonicalHost)).status, path).toBe(200);
      const upper = await get(`/airlines/${path.toUpperCase()}/`, hub.canonicalHost);
      expect(upper.headers.get("Location"), `${path} in capitals`).toBe(to);
    }
  });

  test("facts pages 404 on every airline-scoped site", async () => {
    for (const site of Object.values(SITES).filter((s) => s.scope !== "ALL")) {
      const res = await get("/airlines/delta", site.canonicalHost);
      expect(res.status, site.key).toBe(404);
    }
  });
});

describe("sitemaps", () => {
  test("hub sitemap advertises the index, indexable tracked airlines, and every facts page", async () => {
    const res = await get("/sitemap.xml", hub.canonicalHost);
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain(`<loc>https://${hub.canonicalHost}/airlines</loc>`);
    for (const cfg of trackedRoster()) {
      const loc = `<loc>https://${hub.canonicalHost}/airlines/${airlineSlug(cfg)}</loc>`;
      if (hubAirlinePageIndexable(cfg)) {
        expect(xml, cfg.code).toContain(loc);
      } else {
        // Live brand trackers own those SERPs — hub page stays reachable but unadvertised.
        expect(xml, cfg.code).not.toContain(loc);
      }
    }
    for (const entry of contentOnlyFacts()) {
      expect(xml, entry.slug).toContain(
        `<loc>https://${hub.canonicalHost}/airlines/${entry.slug}</loc>`
      );
    }
  });

  test("facts pages carry a lastmod derived from their newest fact", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    // Shape, not values: each facts <url> block has exactly one lastmod and it
    // parses to a past instant (fact dates are by construction not in the future).
    const blocks = xml.split("<url>").filter((b) => b.includes("/airlines/delta</loc>"));
    expect(blocks.length).toBe(1);
    const stamps = [...blocks[0].matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
    expect(stamps.length).toBe(1);
    expect(Date.parse(stamps[0])).toBeLessThanOrEqual(Date.now());
  });

  // The entry's one date, on every surface that tells a reader, a search
  // engine or an assistant when the page changed. An entry whose newest fact
  // was read from an undated page is the case the old rule got wrong: it
  // published an older source's date beside a newer fact.
  test("sitemap, page and llms.txt give each facts entry the date of its newest fact", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const llms = await (await get("/llms.txt", hub.canonicalHost)).text();
    let readLed = 0;
    for (const entry of contentOnlyFacts()) {
      const stamp = factsStamp(entry);
      const newest = entry.facts
        .map((f) => f.asOf ?? READ_FACT_ENTERED[entry.slug]?.[factHash(f)] ?? "")
        .sort()
        .at(-1) as string;
      expect(stamp.date, entry.slug).toBe(newest);
      const block = xml
        .split("<url>")
        .find((b) => b.includes(`<loc>https://${hub.canonicalHost}/airlines/${entry.slug}</loc>`));
      const lastmod = block?.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
      expect(lastmod, entry.slug).toBe(new Date(Date.parse(newest)).toISOString());
      const line = llms.split("\n").find((l) => l.endsWith(`/airlines/${entry.slug}`));
      expect(line, entry.slug).toContain(`(${stamp.label} ${formatFactDate(newest)})`);
      if (stamp.label !== "checked") continue;
      readLed++;
      const body = await (await get(`/airlines/${entry.slug}`, hub.canonicalHost)).text();
      const header = body
        .replace(/<!-- -->/g, "")
        .match(/text-muted">(updated|checked) <span class="whitespace-nowrap">([^<]+)</);
      expect(header?.slice(1), entry.slug).toEqual(["checked", formatFactDate(newest)]);
    }
    expect(readLed, "no entry led by a read fact was exercised").toBeGreaterThan(0);
  });

  // One URL must not tell crawlers two different stories about when it
  // changed. The sitemap publishes the content's own date while the WebPage
  // JSON-LD used to publish the request clock, so every static facts page
  // claimed "modified right now" on every fetch.
  test("WebPage dateModified matches the URL's own sitemap lastmod", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const lastmodFor = (path: string) => {
      const block = xml
        .split("<url>")
        .find((b) => b.includes(`<loc>https://${hub.canonicalHost}${path}</loc>`));
      return block?.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
    };
    // Only sitemap-advertised roster URLs — noindex hub airline pages (live
    // brand trackers) are deliberately absent from the sitemap.
    const paths = [
      ...contentOnlyFacts().map((e) => `/airlines/${e.slug}`),
      ...trackedRoster()
        .filter(hubAirlinePageIndexable)
        .map((cfg) => `/airlines/${airlineSlug(cfg)}`),
    ];
    let checked = 0;
    let unstamped = 0;
    for (const path of paths) {
      const lastmod = lastmodFor(path);
      const body = await (await get(path, hub.canonicalHost)).text();
      const modified = body.match(/"dateModified":"([^"]+)"/)?.[1];
      // Absence has to survive as absence. A page with no stamp omits
      // <lastmod>; the WebPage must omit dateModified too rather than fall
      // through to the request clock, which is how two unstamped roster pages
      // once came to assert they changed this second.
      expect(modified, `${path} publishes a dateModified the sitemap does not`).toBe(lastmod);
      if (lastmod) checked++;
      else unstamped++;
    }
    expect(checked, "no page exercised the freshness invariant").toBeGreaterThan(0);
    expect(unstamped + checked, "roster shrank to nothing").toBe(paths.length);
  });

  // The whole point of the hub freshness model: a live page's dateModified is
  // its DATA's stamp, the same one the sitemap gives that URL — never the
  // clock, which would make every fetch look like a change.
  test("SITE_PAGES publish the data stamp, not the request clock", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const block = xml
      .split("<url>")
      .find((b) => b.includes(`<loc>https://${hub.canonicalHost}/</loc>`));
    const lastmod = block?.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
    const body = await (await get("/", hub.canonicalHost)).text();
    const modified = body.match(/"@type":"WebPage".*?"dateModified":"([^"]+)"/)?.[1];
    expect(modified).toBe(lastmod);
    expect(Date.parse(modified as string)).toBeLessThan(Date.now() - 1000);
  });

  // An /airlines/{slug} that serves 200 while nothing advertises it is an
  // orphan — unless it is a deliberate noindex handoff to a live brand tracker
  // (United/Alaska today). Unpublishing an airline still has to take its page.
  test("no /airlines page serves outside the sitemap's population", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    for (const entry of AIRLINE_FACTS) {
      const advertised = xml.includes(
        `<loc>https://${hub.canonicalHost}/airlines/${entry.slug}</loc>`
      );
      const res = await get(`/airlines/${entry.slug}`, hub.canonicalHost);
      const liveHandoff =
        entry.trackedCode != null &&
        !hubAirlinePageIndexable(AIRLINES[entry.trackedCode] as AirlineConfig);
      if (liveHandoff) {
        expect(res.status, entry.slug).toBe(200);
        expect(advertised, `${entry.slug} should not be sitemap-advertised`).toBe(false);
        const body = await res.text();
        expect(body, entry.slug).toContain("noindex");
        const byIata = await get(`/airlines/${entry.iata.toLowerCase()}`, hub.canonicalHost);
        expect(byIata.status, entry.iata).toBe(301);
        continue;
      }
      expect(
        res.status === 200,
        `${entry.slug}: served=${res.status} advertised=${advertised}`
      ).toBe(advertised);
      // The IATA alias must answer the same way — the two halves of the lookup
      // diverging is exactly how the orphan survived.
      const byIata = await get(`/airlines/${entry.iata.toLowerCase()}`, hub.canonicalHost);
      expect([advertised ? 301 : 404], entry.iata).toContain(byIata.status);
    }
  });

  test("hub llms.txt never advertises a URL the sitemap withholds", async () => {
    const xml = await (await get("/sitemap.xml", hub.canonicalHost)).text();
    const llms = await (await app.dispatch(req("/llms.txt", hub.canonicalHost))).text();
    const linked = new Set(
      [
        ...llms.matchAll(
          new RegExp(`https://${hub.canonicalHost}(/(?:airlines|compare)[a-z0-9/-]*)`, "g")
        ),
      ].map((m) => m[1])
    );
    expect(linked.size, "llms.txt links no hub pages at all").toBeGreaterThan(0);
    for (const path of linked) {
      expect(xml, `llms.txt links ${path}, sitemap does not`).toContain(
        `<loc>https://${hub.canonicalHost}${path}</loc>`
      );
    }
  });

  test("airline-site sitemaps do not advertise /airlines", async () => {
    for (const site of Object.values(SITES).filter((s) => s.scope !== "ALL")) {
      const res = await get("/sitemap.xml", site.canonicalHost);
      expect(res.status, site.key).toBe(200);
      expect(await res.text(), site.key).not.toContain("/airlines");
    }
  });
});

// Every live SITES entry is all-on (hub) or all-off (tenant), so the flag
// combinations that broke llms.txt cannot be reached through a real host.
// Exercise the shared gate directly instead — it is the single place both the
// sitemap and llms.txt read their URL families from.
describe("hub URL families are gated once, for every surface", () => {
  const withFeatures = (over: Partial<typeof hub.features>) => ({
    ...hub,
    features: { ...hub.features, ...over },
  });

  test("both flags on: all three families populated", () => {
    const f = hubUrlFamilies(hub, getReader);
    expect(f.trackedAirlines.length).toBeGreaterThan(0);
    expect(f.factsRoster.length).toBeGreaterThan(0);
    expect(f.comparePairs.length).toBeGreaterThan(0);
  });

  test("airlinesPages off drops both /airlines families, comparePages off drops /compare", () => {
    const noAirlines = hubUrlFamilies(withFeatures({ airlinesPages: false }), getReader);
    expect(noAirlines.trackedAirlines).toEqual([]);
    expect(noAirlines.factsRoster).toEqual([]);
    const noCompare = hubUrlFamilies(withFeatures({ comparePages: false }), getReader);
    expect(noCompare.comparePairs).toEqual([]);
    const neither = hubUrlFamilies(
      withFeatures({ airlinesPages: false, comparePages: false }),
      getReader
    );
    expect([neither.trackedAirlines, neither.factsRoster, neither.comparePairs]).toEqual([
      [],
      [],
      [],
    ]);
  });
});

describe("cross-site footer links", () => {
  test("every live site's homepage links its live sisters and the hub /airlines page", async () => {
    for (const site of Object.values(SITES).filter((s) => s.live)) {
      const res = await get("/", site.canonicalHost);
      expect(res.status, site.key).toBe(200);
      const body = await res.text();
      expect(body, `${site.key} missing cross-site block`).toContain("data-cross-site-links");
      for (const other of Object.values(SITES).filter(
        (s) => s.live && s.scope !== "ALL" && s.key !== site.key
      )) {
        expect(body, `${site.key} missing link to ${other.key}`).toContain(
          `https://${other.canonicalHost}/`
        );
      }
      const airlinesHref =
        site.scope === "ALL" ? "/airlines" : `https://${SITES.airline.canonicalHost}/airlines`;
      expect(body, `${site.key} missing all-airlines link`).toContain(airlinesHref);
    }
  });
});
