/**
 * The hub's /timeline: every hub airline's dated facts in one feed, newest
 * first, grouped by month, each naming its airline; superseded ones kept,
 * marked, and linked to the entry that replaced them. Shape only: the counts
 * and dates come from rollout-facts and move with every new fact.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  replacingFact,
  rolloutTally,
} from "../src/airlines/rollout-facts";
import {
  hubTimelineAirlines,
  hubTimelineOpening,
  hubTimelineRows,
} from "../src/components/hub-timeline-page";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

interface ShownRow {
  id: string;
  date: string;
  airline: string | null;
  replaced: boolean;
  replacedBy: string | null;
}

/** Each month section's id and its rows, in page order. */
function months(html: string) {
  const out = new Map<string, ShownRow[]>();
  for (const m of html.matchAll(/<section id="(m-[^"]+)"[^>]*>([\s\S]*?)<\/section>/g)) {
    const rows: ShownRow[] = [];
    for (const li of m[2].matchAll(/<li id="([^"]+)"([^>]*)>([\s\S]*?)<\/li>/g)) {
      rows.push({
        id: li[1],
        date: li[3].match(/<time dateTime="([^"]+)"/)?.[1] ?? "",
        airline: li[3].match(/href="\/airlines\/([^"]+)"/)?.[1] ?? null,
        replaced: li[2].includes('data-superseded="true"'),
        replacedBy: li[3].match(/data-replaced-by="([^"]+)"/)?.[1] ?? null,
      });
    }
    out.set(m[1], rows);
  }
  return out;
}

const allRows = (html: string) => [...months(html).values()].flat();

describe("hub /timeline", () => {
  test("one feed, newest first, grouped by month; every row names and links its airline", async () => {
    const { status, text } = await bodyOf(app, "/timeline", HUB);
    expect(status).toBe(200);
    const page = months(text);
    expect(page.size).toBeGreaterThan(0);
    const dates: string[] = [];
    for (const [id, rows] of page) {
      expect(rows.length, id).toBeGreaterThan(0);
      // The jump list points at the month.
      expect(text).toContain(`href="#${id}"`);
      for (const r of rows) {
        expect(`m-${r.date.slice(0, 7)}`, r.id).toBe(id);
        expect(r.airline, r.id).not.toBeNull();
        dates.push(r.date);
      }
    }
    expect(dates).toEqual([...dates].sort().reverse());
  });

  test("every dated fact is on the page once, superseded ones marked, each with its source link", async () => {
    const { text } = await bodyOf(app, "/timeline", HUB);
    const shown = allRows(text);
    const airlines = hubTimelineAirlines(AIRLINE_FACTS);
    const facts = airlines.flatMap((a) => a.facts.map((f) => ({ slug: a.entry.slug, f })));
    expect(shown.length).toBe(facts.length);
    expect(new Set(shown.map((r) => r.id)).size).toBe(shown.length);
    for (const { entry, facts: fs } of airlines) {
      const mine = shown.filter((r) => r.airline === entry.slug);
      expect(mine.length, entry.slug).toBe(fs.length);
      expect(mine.filter((r) => r.replaced).length, entry.slug).toBe(
        fs.filter((f) => f.superseded).length
      );
      for (const f of fs) expect(text, f.source.label).toContain(`href="${f.source.url}"`);
    }
  });

  test("each replaced row links to a later row of the same airline that is on the page", async () => {
    const shown = allRows((await bodyOf(app, "/timeline", HUB)).text);
    const byId = new Map(shown.map((r) => [r.id, r]));
    const replaced = shown.filter((r) => r.replaced);
    expect(replaced.length).toBeGreaterThan(0);
    for (const r of replaced) {
      expect(r.replacedBy, r.id).not.toBeNull();
      const by = byId.get(r.replacedBy as string);
      expect(by, r.id).toBeDefined();
      expect(by?.airline, r.id).toBe(r.airline);
      expect((by?.date ?? "") > r.date, r.id).toBe(true);
    }
  });

  test("every superseded fact names exactly one later fact of its airline; no other fact names one", () => {
    for (const entry of AIRLINE_FACTS) {
      for (const f of entry.facts) {
        if (!f.superseded) {
          expect(f.replacedBy, `${entry.slug} ${f.asOf}`).toBeUndefined();
          continue;
        }
        const r = f.replacedBy;
        expect(r, `${entry.slug} ${f.asOf}`).toBeDefined();
        const matches = entry.facts.filter(
          (g) => g.asOf === r?.asOf && g.fact.startsWith(r?.opens ?? "\u0000")
        );
        expect(matches.length, `${entry.slug} ${f.asOf}`).toBe(1);
        expect(replacingFact(entry, f)).toBe(matches[0]);
        expect((matches[0].asOf ?? "") > (f.asOf ?? ""), `${entry.slug} ${f.asOf}`).toBe(true);
      }
    }
  });

  test("the opening line counts the airlines shown the way the hub home does, and both agree", async () => {
    const airlines = hubTimelineAirlines(AIRLINE_FACTS);
    expect(hubTimelineOpening(AIRLINE_FACTS, airlines)).not.toBeNull();
    const t = rolloutTally(AIRLINE_FACTS);
    expect(t.flying + t.announced + t.trial + t.notStarlink).toBe(t.total);

    const page = (await bodyOf(app, "/timeline", HUB)).text;
    const home = (await bodyOf(app, "/", HUB)).text;
    const pick = (html: string) =>
      html.match(/As of ([^,]+, \d{4}),[^.]*?(\d+) of the (\d+) airlines/);
    const p = pick(page);
    const h = pick(home);
    expect(p).not.toBeNull();
    expect(h).not.toBeNull();
    expect(p?.slice(1)).toEqual(h?.slice(1) as string[]);
    // The roster it counts is the airlines with rows plus those it names as having none.
    const withRows = new Set(allRows(page).map((r) => r.airline));
    const named = [...page.matchAll(/data-undated="([^"]+)"/g)].map((m) => m[1]);
    for (const slug of named) expect(withRows.has(slug), slug).toBe(false);
    expect(Number(p?.[3])).toBe(withRows.size + named.length);
    expect(named.sort()).toEqual(
      AIRLINE_FACTS.filter((e) => !e.facts.some((f) => f.asOf))
        .map((e) => e.slug)
        .sort()
    );
  });

  test("undated facts stay off; airlines without a dated fact get no rows", () => {
    const undatedOnly: AirlineFactsEntry = {
      ...AIRLINE_FACTS[0],
      slug: "undated-only",
      facts: [{ ...AIRLINE_FACTS[0].facts[0], asOf: undefined, accessed: "2026-01-01" }],
    };
    const dated = AIRLINE_FACTS[0];
    const result = hubTimelineAirlines([undatedOnly, dated]);
    expect(result.map((a) => a.entry.slug)).toEqual([dated.slug]);
    expect(hubTimelineRows(result).every((r) => r.entry.slug === dated.slug)).toBe(true);
  });

  test("advertised in the hub sitemap with the newest fact's date, and in llms.txt", async () => {
    const { text } = await bodyOf(app, "/sitemap.xml", HUB);
    const newest = hubTimelineAirlines(AIRLINE_FACTS)[0].facts[0].asOf;
    const entry = text.match(/<loc>[^<]*\/timeline<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/);
    expect(entry?.[1].startsWith(newest)).toBe(true);
    expect(text).not.toContain("/timeline?airline=");
    const llms = (await bodyOf(app, "/llms.txt", HUB)).text;
    expect(llms).toContain(`https://${HUB}/timeline`);
  });

  test("hub airline pages link to their own slice, which shows only that airline and isn't indexed", async () => {
    const slugs = hubTimelineAirlines(AIRLINE_FACTS).map((a) => a.entry.slug);
    for (const slug of slugs.slice(0, 5)) {
      const airlinePage = await bodyOf(app, `/airlines/${slug}`, HUB);
      expect(airlinePage.status, slug).toBe(200);
      expect(airlinePage.text, slug).toContain(`href="/timeline?airline=${slug}"`);

      const { status, text } = await bodyOf(app, `/timeline?airline=${slug}`, HUB);
      expect(status, slug).toBe(200);
      expect(text, slug).toContain('content="noindex, follow"');
      expect(text, slug).toMatch(/<link rel="canonical" href="[^"]*\/timeline"/);
      const rows = allRows(text);
      const entry = AIRLINE_FACTS.find((e) => e.slug === slug) as AirlineFactsEntry;
      expect(rows.length, slug).toBe(entry.facts.filter((f) => f.asOf).length);
      expect(
        rows.every((r) => r.id.startsWith(`${slug}-`)),
        slug
      ).toBe(true);
    }
  });

  test("an unknown airline slice answers the whole feed", async () => {
    const whole = allRows((await bodyOf(app, "/timeline", HUB)).text).length;
    const { status, text } = await bodyOf(app, "/timeline?airline=no-such-airline", HUB);
    expect(status).toBe(200);
    expect(allRows(text).length).toBe(whole);
  });

  test("the United site keeps its own timeline and no hub-timeline link", async () => {
    const { status, text } = await bodyOf(app, "/timeline", UA);
    expect(status).toBe(200);
    expect(text).toContain("Milestones");
    expect(text).not.toContain("Starlink timeline by airline");
  });
});
