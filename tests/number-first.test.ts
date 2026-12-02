// A hub airline page gave the airline's own count inside a paragraph. It now
// sets it apart under the title, with what it counts, its date and whose
// figure it is; /airlines repeats it; and the page of an airline whose
// flights the hub answers carries the hub's flight form. These hold the
// rules: one figure, the airline's own or a named report of it, never a sum,
// a share or a bar, and nothing where the airline states none.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chartLedTypeSum } from "../src/airlines/chart-fact";
import {
  leadCountCredit,
  listedLead,
  ownCountAsOf,
  statedLead,
  statesCount,
} from "../src/airlines/published-count";
import { hubLookupAirlines, siteForAirline } from "../src/airlines/registry";
import type { MainlineEvidence } from "../src/airlines/rollout-evidence";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type AirlineOwnTypeSum,
  airlineOwnCount,
  airlineOwnTypeSum,
} from "../src/airlines/rollout-facts";
import { fmt } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const withCount = AIRLINE_FACTS.filter((e) => e.statedCount);
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;");
/** A fragment's words: no markup, one space between them. */
const readableText = (html: string) =>
  html
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
});
afterAll(() => db.close());

const page = async (path: string, host = HUB) => {
  const r = await bodyOf(app, path, host);
  expect(r.status, path).toBe(200);
  return r.text;
};
/** The page's header, the figure's block inside it, or "" where it has none. */
const headerOf = (html: string) => html.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
const leadBlock = (html: string) =>
  html.match(/<div data-lead-count="">[\s\S]*?<\/p><\/div>/)?.[0] ?? "";

describe("an entry's stated count", () => {
  test("some entries hold one", () => {
    expect(withCount.length).toBeGreaterThan(0);
  });

  test("is the number one current dated fact of the entry states", () => {
    for (const entry of withCount) {
      const held = entry.statedCount;
      if (!held) continue;
      const named = entry.facts.filter(
        (f) => f.asOf === held.fact.asOf && f.fact.startsWith(held.fact.opens)
      );
      expect(named.length, entry.slug).toBe(1);
      const [fact] = named;
      expect(fact.superseded, entry.slug).toBeUndefined();
      expect(statesCount(fact.fact, held.count), entry.slug).toBe(true);
      expect(held.counts.length, entry.slug).toBeGreaterThan(0);
      const lead = statedLead(entry);
      expect(lead, entry.slug).not.toBeNull();
      expect(lead?.asOf, entry.slug).toMatch(/^\d{4}-\d{2}/);
      expect(lead?.source.url, entry.slug).toStartWith("https://");
    }
  });

  test("says whose page its fact cites, as the fact's own source does", () => {
    for (const entry of withCount) {
      const lead = statedLead(entry);
      const by = entry.statedCount?.by;
      if (!lead || !by) throw new Error(`${entry.slug}: no lead`);
      if (lead.source.by) expect(by, entry.slug).toBe(lead.source.by);
      if (lead.source.secondHand) expect(by, entry.slug).toBe("report");
      // A report's credit names its publisher; the airline's names the airline.
      const credit = leadCountCredit(entry, lead);
      expect(credit, entry.slug).toContain(ownCountAsOf(lead));
      if (by === "report") {
        expect(lead.reportedBy, entry.slug).toBe(lead.source.label);
        expect(credit, entry.slug).toEndWith("as reported by");
        expect(credit, entry.slug).not.toContain("per ");
      } else {
        expect(lead.reportedBy, entry.slug).toBeUndefined();
        expect(credit, entry.slug).toStartWith(`per ${entry.shortName} `);
      }
    }
  });

  test("agrees with the airline's own figure where the rankings already print one", () => {
    for (const entry of AIRLINE_FACTS) {
      const own = entry.trackedCode ? airlineOwnCount(entry.trackedCode) : null;
      const lead = statedLead(entry);
      if (!own || !lead) continue;
      expect(lead.count, entry.slug).toBe(own.count);
      expect(lead.asOf, entry.slug).toBe(own.asOf);
      expect(lead.source.url, entry.slug).toBe(own.url);
    }
  });

  test("is held only for an airline with Starlink flying, and never as a sum of types", () => {
    for (const entry of withCount) {
      expect(["installing", "complete"], entry.slug).toContain(entry.status);
      // A sum of whole types is this site's arithmetic (Hawaiian).
      if (entry.trackedCode) expect(airlineOwnTypeSum(entry.trackedCode), entry.slug).toBeNull();
    }
  });

  test("the entries with an open change of the owner's hold none", () => {
    for (const slug of ["iberia", "virgin-atlantic", "iag"]) {
      const entry = AIRLINE_FACTS.find((e) => e.slug === slug);
      if (!entry) throw new Error(`no ${slug} entry`);
      expect(entry.statedCount, slug).toBeUndefined();
      expect(statedLead(entry), slug).toBeNull();
    }
  });

  test("goes with its fact: replaced, reworded or renumbered, the entry gives none", () => {
    const entry = withCount[0];
    const held = entry.statedCount;
    if (!held) throw new Error("no stated count");
    const edit = (
      change: (f: AirlineFactsEntry["facts"][number]) => object
    ): AirlineFactsEntry => ({
      ...entry,
      facts: entry.facts.map((f) =>
        f.asOf === held.fact.asOf && f.fact.startsWith(held.fact.opens)
          ? ({ ...f, ...change(f) } as typeof f)
          : f
      ),
    });
    expect(statedLead(entry)).not.toBeNull();
    expect(statedLead(edit(() => ({ superseded: true })))).toBeNull();
    expect(statedLead(edit((f) => ({ fact: `Later, ${f.fact}` })))).toBeNull();
    expect(statedLead(edit(() => ({ asOf: "2020-01-01" })))).toBeNull();
    expect(statedLead({ ...entry, statedCount: { ...held, count: held.count + 1000 } })).toBeNull();
    expect(statedLead({ ...entry, statedCount: undefined })).toBeNull();
  });

  test("a number counts as stated in digits of its own or, under ten, as a word", () => {
    expect(statesCount("all 81 A320neo aircraft now equipped", 81)).toBe(true);
    expect(statesCount("its entire fleet of eight Boeing 787s", 8)).toBe(true);
    expect(statesCount("Gulf Air has six Starlink-equipped aircraft", 6)).toBe(true);
    expect(statesCount("some 1,234 aircraft", 1234)).toBe(true);
    expect(statesCount("181 aircraft", 81)).toBe(false);
    expect(statesCount("81% of the fleet", 81)).toBe(false);
    expect(statesCount("8.5 hours", 8)).toBe(false);
    expect(statesCount("on September 15, 2026", 2)).toBe(false);
    expect(statesCount("freight", 8)).toBe(false);
  });
});

describe("the hub's airline pages", () => {
  test("set the stated count apart under the title, before the summary", async () => {
    for (const entry of withCount) {
      const lead = statedLead(entry);
      if (!lead) throw new Error(`${entry.slug}: no lead`);
      const html = await page(`/airlines/${entry.slug}`);
      const header = headerOf(html);
      const block = leadBlock(header);
      expect(block, entry.slug).not.toBe("");
      expect(html.split('data-lead-count=""').length - 1, entry.slug).toBe(1);
      // One figure, after the title and before the summary.
      expect(header.indexOf("</h1>"), entry.slug).toBeLessThan(header.indexOf(block));
      const summaryAt = readableText(header.replace(/&#x27;/g, "'")).indexOf(entry.summary);
      expect(summaryAt, entry.slug).toBeGreaterThan(-1);
      expect(readableText(header).indexOf(readableText(block)), entry.slug).toBeLessThan(summaryAt);
      // The count, what it counts, its date, whose figure it is, and the source.
      const text = readableText(block);
      expect(text, entry.slug).toStartWith(`${fmt(lead.count)} ${lead.counts} with Starlink`);
      expect(text, entry.slug).toContain(ownCountAsOf(lead));
      expect(text, entry.slug).toContain(
        lead.reportedBy ? "as reported by" : `per ${entry.shortName}`
      );
      expect(block, entry.slug).toContain(`href="${escapeHtml(lead.source.url)}"`);
      // No share and no bar: the statement behind it gives no fleet total.
      expect(text, entry.slug).not.toContain("%");
      expect(text, entry.slug).not.toMatch(/\d of \d/);
      expect(block, entry.slug).not.toContain("<meter");
      expect(block, entry.slug).not.toContain('role="meter"');
    }
  });

  test("show no figure there where the entry holds no stated count", async () => {
    const without = AIRLINE_FACTS.filter((e) => !e.statedCount);
    expect(without.length).toBeGreaterThan(0);
    for (const entry of without) {
      const r = await bodyOf(app, `/airlines/${entry.slug}`, HUB);
      if (r.status !== 200) continue;
      expect(r.text, entry.slug).not.toContain("data-lead-count");
    }
  });

  test("carry the flight form where the hub answers the airline and no site of its own does", async () => {
    const answered = hubLookupAirlines().filter(
      (a) => !siteForAirline(a.code, true)?.features.checkFlightPage
    );
    expect(answered.length).toBeGreaterThan(0);
    for (const cfg of answered) {
      const entry = AIRLINE_FACTS.find((e) => e.iata === cfg.iata);
      if (!entry) throw new Error(`no entry for ${cfg.code}`);
      const html = await page(`/airlines/${entry.slug}`);
      expect(html.split("data-flight-box").length - 1, entry.slug).toBe(1);
      expect(html.split('data-flight-search="check-any"').length - 1, entry.slug).toBe(1);
      const box = html.slice(html.indexOf("data-flight-box"));
      expect(box, entry.slug).toContain(`${cfg.shortName} flight`);
      expect(box, entry.slug).toContain('name="flight_number"');
      expect(box, entry.slug).toContain('name="date"');
      // The form sits straight under the header and has the script that runs it.
      expect(html.indexOf("</header>"), entry.slug).toBeLessThan(html.indexOf("data-flight-box"));
      expect(html, entry.slug).toMatch(/<script src="\/static\/hub\.[^"]+\.js" defer/);
    }
  });

  test("carry no form for an airline the hub doesn't answer, or one with its own check page", async () => {
    const answered = new Set(
      hubLookupAirlines()
        .filter((a) => !siteForAirline(a.code, true)?.features.checkFlightPage)
        .map((a) => a.iata)
    );
    for (const entry of AIRLINE_FACTS.filter((e) => !answered.has(e.iata))) {
      const r = await bodyOf(app, `/airlines/${entry.slug}`, HUB);
      if (r.status !== 200) continue;
      // Air France's page has had its own form since before this one.
      if (entry.trackedCode === "AF") continue;
      expect(r.text, entry.slug).not.toContain("data-flight-search");
      expect(r.text, entry.slug).not.toContain("data-flight-box");
    }
  });
});

describe("the hub's /airlines list", () => {
  test("gives each stated count, with what it counts and its date, in a With Starlink column", async () => {
    const html = await page("/airlines");
    const from = html.indexOf("Other Starlink airlines");
    expect(from).toBeGreaterThan(-1);
    const until = html.indexOf("Airlines without Starlink");
    const table = html.slice(from, until === -1 ? undefined : until);
    expect(table).toMatch(/<th[^>]*>With Starlink<\/th>/);
    const listed = withCount.filter((e) => !e.trackedCode && listedLead(e));
    expect(listed.length).toBeGreaterThan(0);
    for (const entry of listed) {
      const lead = listedLead(entry);
      if (!lead) throw new Error(`${entry.slug}: no lead`);
      const row = table.split("<tr").find((r) => r.includes(`href="/airlines/${entry.slug}"`));
      if (!row) throw new Error(`${entry.slug}: no row`);
      const text = readableText(row);
      // Once in the column, once under the name for a phone.
      expect(row.split('data-roster-count=""').length - 1, entry.slug).toBe(1);
      expect(text, entry.slug).toContain(`${fmt(lead.count)} ${lead.counts}`);
      expect(text, entry.slug).toContain(ownCountAsOf(lead));
      if (lead.reportedBy) expect(text, entry.slug).toContain(`as reported by ${lead.reportedBy}`);
    }
  });

  test("leaves the column empty for an airline with no stated count, and off the negatives", async () => {
    const html = await page("/airlines");
    const table = html.slice(html.indexOf("Other Starlink airlines"));
    for (const slug of ["iberia", "virgin-atlantic", "iag"]) {
      const row = table.split("<tr").find((r) => r.includes(`href="/airlines/${slug}"`));
      if (!row) throw new Error(`${slug}: no row`);
      expect(row, slug).not.toContain("data-roster-count");
    }
    const negatives = html.slice(html.indexOf("Airlines without Starlink"));
    expect(negatives).not.toContain("With Starlink");
    expect(negatives).not.toContain("data-roster-count");
  });
});

// The list's row carries the entry's whole name. Under "Korean Air & Asiana
// Airlines" a bare 15 read as the two airlines' count, beside a summary that
// says 42 for the two.
describe("a count under a name of several airlines", () => {
  const several = (e: AirlineFactsEntry) => Boolean(e.brandCodes || e.sharedCodeBrands?.length);
  const group = AIRLINE_FACTS.find((e) => several(e) && e.statedCount && statedLead(e));
  if (!group?.statedCount) throw new Error("no entry named for several airlines holds a count");
  const held = group.statedCount;
  const [otherCode, other] = Object.entries(group.brandCodes ?? {})[0] ?? [];
  const lead = statedLead(group);
  if (!lead) throw new Error(`${group.slug}: no lead`);
  const withOf = (of?: string): AirlineFactsEntry => ({
    ...group,
    statedCount: { ...held, of },
  });

  test("an entry named for one airline lists its count as it stands", () => {
    for (const entry of withCount.filter((e) => !several(e))) {
      expect(listedLead(entry), entry.slug).toEqual(statedLead(entry));
    }
  });

  test("prints nothing in the list unless it says whose aircraft it counts", () => {
    expect(listedLead(withOf(undefined))).toBeNull();
    expect(listedLead(withOf("ZZ"))).toBeNull();
  });

  test("names the one airline it counts, or stands as the group's whole", () => {
    expect(listedLead(withOf(group.iata))?.counts).toBe(`${lead.counts} at ${group.shortName}`);
    if (otherCode && other) {
      expect(listedLead(withOf(otherCode))?.counts).toBe(`${lead.counts} at ${other.name}`);
    }
    expect(listedLead(withOf("group"))).toEqual(lead);
  });

  test("no row of the list gives several airlines a count that does not say whose it is", async () => {
    const html = await page("/airlines");
    for (const entry of AIRLINE_FACTS.filter((e) => several(e) && !e.trackedCode)) {
      const row = html.split("<tr").find((r) => r.includes(`href="/airlines/${entry.slug}"`));
      if (!row) throw new Error(`${entry.slug}: no row`);
      const shown = listedLead(entry);
      if (!shown) {
        expect(row, entry.slug).not.toContain("data-roster-count");
        expect(row, entry.slug).toContain(">–</span>");
      } else {
        expect(entry.statedCount?.of, entry.slug).toBeDefined();
        expect(readableText(row), entry.slug).toContain(`${fmt(shown.count)} ${shown.counts}`);
      }
    }
  });

  test("the entry's own page keeps the figure, credited to the one who gave it", async () => {
    const block = readableText(leadBlock(await page(`/airlines/${group.slug}`)));
    expect(block).toContain(fmt(lead.count));
    expect(block).toContain(leadCountCredit(group, lead));
  });
});

describe("the note under the tracked table", () => {
  test("names the publisher where a tracked airline's figure came through one", async () => {
    const html = (await page("/airlines")).replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");
    const reported = hubLookupAirlines().flatMap((cfg) => {
      const own = airlineOwnCount(cfg.code);
      return own?.reportedBy ? [{ name: cfg.shortName, by: own.reportedBy }] : [];
    });
    expect(reported.length).toBeGreaterThan(0);
    for (const { name, by } of reported) {
      expect(html, name).toContain(
        `${name}'s figure is the airline's own as reported by ${escapeHtml(by)}, with its date.`
      );
      expect(html, name).not.toContain(`${name}'s figure is the airline's own, with its date.`);
    }
  });
});

describe("Hawaiian's sum in the list follows the stored chart", () => {
  const typed = airlineOwnTypeSum("HA");
  const chart = (asOf: string, rows: Array<[string, number, number]>): MainlineEvidence => ({
    chart: new Map(rows.map(([family, connected]) => [family, connected])),
    named: new Map(),
    charted: {
      asOf,
      types: rows.map(([family, connected, total]) => ({
        family,
        segment: "hawaiian",
        connected,
        total,
      })),
    },
  });
  const later = (sum: AirlineOwnTypeSum) => `${Number(sum.asOf.slice(0, 4)) + 1}-01-15`;

  test("a typed sum is on file", () => {
    expect(typed).not.toBeNull();
    expect(typed?.parts.length).toBeGreaterThan(0);
  });

  test("a newer chart with every type still whole gives its date and its counts", () => {
    if (!typed) throw new Error("no typed sum");
    const rows: Array<[string, number, number]> = [
      ["A321", 19, 19],
      ["A330", 25, 25],
      ["B737-MAX9", 24, 80],
    ];
    const led = chartLedTypeSum(typed, chart(later(typed), rows));
    expect(led.asOf).toBe(later(typed));
    expect(led.parts.map((p) => p.name)).toEqual(typed.parts.map((p) => p.name));
    expect(led.count).toBe(led.parts.reduce((s, p) => s + p.count, 0));
    expect(led.count).toBe(44);
    expect(led.by).toBe(typed.by);
    expect(led.url).toBe(typed.url);
  });

  test("the typed sum stands with no chart, an older one, or one that no longer calls a type whole", () => {
    if (!typed) throw new Error("no typed sum");
    const whole: Array<[string, number, number]> = [
      ["A321", 18, 18],
      ["A330", 24, 24],
    ];
    expect(chartLedTypeSum(typed, null)).toBe(typed);
    expect(chartLedTypeSum(typed, { chart: "none", named: new Map() })).toBe(typed);
    expect(chartLedTypeSum(typed, chart(typed.asOf, whole))).toBe(typed);
    expect(chartLedTypeSum(typed, chart("2020-01-01", whole))).toBe(typed);
    expect(
      chartLedTypeSum(
        typed,
        chart(later(typed), [
          ["A321", 18, 18],
          ["A330", 23, 24],
        ])
      )
    ).toBe(typed);
    expect(chartLedTypeSum(typed, chart(later(typed), [["A321", 18, 18]]))).toBe(typed);
    expect(
      chartLedTypeSum(
        typed,
        chart(later(typed), [
          ["A321", 0, 0],
          ["A330", 24, 24],
        ])
      )
    ).toBe(typed);
  });
});

describe("an airline's own site", () => {
  test("shows neither the figure nor the hub's form on its pages", async () => {
    for (const host of ["unitedstarlinktracker.com", "alaskastarlinktracker.com"]) {
      for (const path of ["/", "/fleet", "/check-flight", "/timeline"]) {
        const r = await bodyOf(app, path, host);
        if (r.status !== 200) continue;
        expect(r.text, host + path).not.toContain("data-lead-count");
        expect(r.text, host + path).not.toContain("data-flight-box");
      }
    }
  });
});
