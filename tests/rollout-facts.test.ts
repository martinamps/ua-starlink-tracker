/**
 * Structural invariants for the rollout-facts roster. Accuracy-with-receipts
 * is enforceable shape: every claim must carry a parseable, non-future date
 * and an https source; the URL space (slugs + aliases) must stay collision-
 * free; tracked entries must share the registry's canonical slug so each
 * airline keeps exactly one indexable URL.
 */

import { describe, expect, test } from "bun:test";
import { AIRLINES, airlineSlug } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  contentOnlyFacts,
  factStamp,
  factsAliasTarget,
  factsBySlug,
  factsStamp,
  formatFactDate,
  latestFactDate,
} from "../src/airlines/rollout-facts";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// YYYY-MM-DD, or YYYY-MM when the source only supports month precision.
const AS_OF_RE = /^\d{4}-\d{2}(-\d{2})?$/;

describe("rollout-facts structure", () => {
  test("slugs are kebab-case and unique; aliases collide with nothing", () => {
    const slugs = AIRLINE_FACTS.map((e) => e.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    const aliases = AIRLINE_FACTS.flatMap((e) => e.aliases ?? []);
    expect(new Set(aliases).size).toBe(aliases.length);
    for (const s of [...slugs, ...aliases]) {
      expect(SLUG_RE.test(s), `bad slug: ${s}`).toBe(true);
    }
    for (const alias of aliases) {
      expect(factsBySlug(alias), `alias shadows a slug: ${alias}`).toBeNull();
      expect(factsAliasTarget(alias), `alias resolves: ${alias}`).not.toBeNull();
    }
  });

  test("IATA codes are unique across the roster (they mint 301s)", () => {
    const iatas = AIRLINE_FACTS.map((e) => e.iata);
    expect(new Set(iatas).size).toBe(iatas.length);
  });

  test("every fact carries a parseable, non-future date and an https source", () => {
    for (const entry of AIRLINE_FACTS) {
      expect(entry.facts.length, `${entry.slug} has no facts`).toBeGreaterThan(0);
      for (const fact of entry.facts) {
        const { date } = factStamp(fact);
        expect(AS_OF_RE.test(date), `${entry.slug}: bad date ${date}`).toBe(true);
        const t = Date.parse(date);
        expect(Number.isFinite(t), `${entry.slug}: unparseable date ${date}`).toBe(true);
        expect(t, `${entry.slug}: future-dated fact ${date}`).toBeLessThanOrEqual(Date.now());
        expect(fact.source.url, `${entry.slug}: non-https source`).toStartWith("https://");
        expect(fact.source.label.length, `${entry.slug}: empty source label`).toBeGreaterThan(0);
        expect(fact.fact.trim().length, `${entry.slug}: empty fact`).toBeGreaterThan(0);
      }
      // The visible stamp always resolves, even for entries built entirely on
      // undated sources (those say "checked").
      expect(Number.isFinite(Date.parse(factsStamp(entry).date)), entry.slug).toBe(true);
    }
  });

  // The lastmod bug this guards: dating a claim to the day you authored the
  // page makes every page advertise today's freshness for months-old sources,
  // then freezes that lie in place. An undated source gets `accessed` instead,
  // which is rendered as "checked", never as the source's own date.
  // A release can truly be dated the day it is added; such a fact is named
  // here by its URL, and the entry is inert once that day has passed.
  const RELEASED_THE_DAY_ADDED = new Set([
    // Air New Zealand's release of November 30, 2026, added the same day.
    "https://www.airnewzealandnewsroom.com/press-release-2026-air-new-zealand-takes-customer-experience-to-new-heights-with-starlink-wi-fi-new-cabins-and-more-choice",
  ]);
  test("no asOf is the build date — asOf is the claim's date, not the access date", () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts) {
        if (RELEASED_THE_DAY_ADDED.has(fact.source.url)) continue;
        expect(fact.asOf, `${entry.slug}: asOf is today's date — use accessed`).not.toBe(today);
      }
    }
  });

  // A market site's machine-written summary of the call once stood here;
  // the company's own filed release says the same and names no speaker.
  test("Copa's fleet share is cited to its own filed results, and credits no one the filing doesn't name", () => {
    const copa = factsBySlug("copa");
    const share = copa?.facts.find((f) => /quarter of Copa's fleet/.test(f.fact));
    expect(share).toBeDefined();
    expect(new URL(share?.source.url ?? "").hostname).toBe("www.sec.gov");
    expect(share?.fact).not.toMatch(/earnings call|executive/i);
    expect(copa?.summary).not.toMatch(/earnings call|executive/i);
  });

  const recorded = (f: RolloutFact) => f.asOf ?? f.firstAccessed ?? f.accessed ?? "";

  test("an entry is dated by its newest fact, a fact read from an undated page included", () => {
    const readLed: string[] = [];
    for (const entry of AIRLINE_FACTS) {
      const dates = entry.facts.map(recorded).sort();
      const stamp = factsStamp(entry);
      expect(latestFactDate(entry), entry.slug).toBe(dates.at(-1) as string);
      expect(stamp.date, entry.slug).toBe(latestFactDate(entry));
      // The label says what the date is: "updated" only where a source's own
      // date is the newest, "checked" where our read of an undated page is.
      const sourceDated = entry.facts.some((f) => f.asOf === stamp.date);
      expect(stamp.label, entry.slug).toBe(sourceDated ? "updated" : "checked");
      if (!sourceDated) readLed.push(entry.slug);
    }
    // Entries of both kinds exist, or the loop above proved one branch only.
    expect(readLed.length).toBeGreaterThan(0);
    expect(readLed.length).toBeLessThan(AIRLINE_FACTS.length);
    expect(readLed.some((slug) => factsBySlug(slug)?.facts.some((f) => f.asOf))).toBe(true);
  });

  test("a read newer than every dated fact moves the entry's date and words it 'checked'", () => {
    const dated = AIRLINE_FACTS.find((e) => e.facts.every((f) => f.asOf));
    expect(dated).toBeDefined();
    const base = dated as AirlineFactsEntry;
    const before = factsStamp(base);
    expect(before.label).toBe("updated");
    const read = { ...base.facts[0], asOf: undefined, accessed: "2099-01-01" } as RolloutFact;
    const after = factsStamp({ ...base, facts: [...base.facts, read] });
    expect(after).toEqual({ label: "checked", date: "2099-01-01" });
    // An older read changes nothing, and on one day the source's date leads.
    const older = { ...read, accessed: "1999-01-01" } as RolloutFact;
    expect(factsStamp({ ...base, facts: [older, ...base.facts] })).toEqual(before);
    const sameDay = { ...read, accessed: before.date } as RolloutFact;
    expect(factsStamp({ ...base, facts: [sameDay, ...base.facts] })).toEqual(before);
    expect(factsStamp({ ...base, facts: [...base.facts, sameDay] })).toEqual(before);
  });

  test("a re-read that found nothing new moves the fact's stamp, never the entry's date", () => {
    const entry = AIRLINE_FACTS.find((e) => factsStamp(e).label === "checked");
    expect(entry).toBeDefined();
    const base = entry as AirlineFactsEntry;
    const before = factsStamp(base);
    const reread = base.facts.map((f) =>
      f.accessed ? { ...f, firstAccessed: f.accessed, accessed: "2099-01-01" } : f
    ) as RolloutFact[];
    expect(reread.some((f) => factStamp(f).date === "2099-01-01")).toBe(true);
    expect(factsStamp({ ...base, facts: reread })).toEqual(before);
    expect(latestFactDate({ ...base, facts: reread })).toBe(before.date);
  });

  test("firstAccessed sits only on a read fact, on or before its accessed date", () => {
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts) {
        if (fact.firstAccessed === undefined) continue;
        expect(fact.asOf, entry.slug).toBeUndefined();
        expect(fact.firstAccessed, entry.slug).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(fact.firstAccessed <= (fact.accessed as string), entry.slug).toBe(true);
      }
    }
  });

  // summary and insteadOf are the widest-read strings in this file (sub-heading,
  // meta + og description, /airlines row, llms.txt roster line) but render no
  // source link of their own. So every number they publish must be one the
  // dated, sourced facts already carry — the page banner promises exactly that.
  test("every number in summary/insteadOf is backed by the entry's facts", () => {
    const runs = (s: string) => (s.match(/\d{2,}/g) ?? []).map((m) => m);
    for (const entry of AIRLINE_FACTS) {
      const backing = [
        ...entry.facts.map((f) => f.fact),
        // A summary may state the date its claims are as of.
        ...entry.facts.map((f) => factStamp(f).date),
        ...entry.facts.map((f) => formatFactDate(factStamp(f).date)),
      ].join(" ");
      for (const claim of [entry.summary, entry.insteadOf ?? ""]) {
        for (const n of runs(claim)) {
          expect(backing.includes(n), `${entry.slug}: "${n}" in summary is in no fact`).toBe(true);
        }
      }
    }
  });

  test("tracked entries use the registry's canonical slug and a real code", () => {
    for (const entry of AIRLINE_FACTS.filter((e) => e.trackedCode)) {
      const cfg = AIRLINES[entry.trackedCode as string];
      expect(cfg, `${entry.slug}: unknown trackedCode`).toBeDefined();
      expect(entry.slug, `${entry.slug}: slug drifts from registry`).toBe(airlineSlug(cfg));
    }
    // Every tracked entry is excluded from the content-only roster.
    for (const entry of contentOnlyFacts()) {
      expect(entry.trackedCode).toBeUndefined();
    }
  });

  test("negative entries always say what the airline runs instead", () => {
    for (const entry of AIRLINE_FACTS.filter((e) => e.status === "not_starlink")) {
      expect(entry.insteadOf, `${entry.slug} missing insteadOf`).toBeTruthy();
    }
  });

  // "They chose Amazon Leo" is verifiable; "we found no announcement" is not.
  // Forcing the distinction at the data level is what stops factsHeadline from
  // publishing an unverified negative as a verified one.
  test("every negative entry declares whether it chose an alternative or is unannounced", () => {
    for (const entry of AIRLINE_FACTS) {
      if (entry.status === "not_starlink") {
        expect(["chose", "unannounced"], `${entry.slug}: missing negative kind`).toContain(
          entry.negative
        );
      } else {
        expect(entry.negative, `${entry.slug}: negative kind on a positive entry`).toBeUndefined();
      }
    }
  });

  // Both used to alias to the BA page, whose answer is British Airways' alone and
  // wrong for two airlines that are flying Starlink.
  test("IAG sister airlines own their pages instead of 301ing to British Airways", async () => {
    const app = createApp(openSnapshot());
    for (const slug of ["aer-lingus", "iberia"]) {
      expect(factsAliasTarget(slug), slug).toBeNull();
      expect(factsBySlug(slug), slug).not.toBeNull();
      const res = await app.dispatch(req(`/airlines/${slug}`, "airlinestarlinktracker.com"));
      expect(res.status, slug).toBe(200);
    }
    expect(factsAliasTarget("asiana")).toBe("korean-air");
  });

  test("formatFactDate keeps the source's precision", () => {
    expect(formatFactDate("2026-08-21")).toBe("Aug 21, 2026");
    expect(formatFactDate("2025-11")).toBe("Nov 2025");
  });
});
