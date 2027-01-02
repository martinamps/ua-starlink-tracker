/**
 * Structural invariants for the rollout-facts roster. Accuracy-with-receipts
 * is enforceable shape: every claim must carry a parseable, non-future date
 * and an https source; the URL space (slugs + aliases) must stay collision-
 * free; tracked entries must share the registry's canonical slug so each
 * airline keeps exactly one indexable URL.
 */

import { describe, expect, test } from "bun:test";
import { READ_FACT_ENTERED } from "../src/airlines/read-fact-entries";
import { AIRLINES, airlineSlug } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type RolloutFact,
  contentOnlyFacts,
  factHash,
  factStamp,
  factsAliasTarget,
  factsBySlug,
  factsStamp,
  formatFactDate,
  latestFactDate,
} from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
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

  // A flyer check is a claim like any fact, held outside `facts`: it needs the
  // same receipt. Where the flight lookup already tells a traveller how the
  // airline says to check, the page must rest on that same page of the
  // airline's, so the two can't come to say different things.
  test("a flyer check carries a dated, sourced line, and cites the page the flight answer cites", () => {
    const held = AIRLINE_FACTS.filter((e) => e.flyerCheck);
    expect(held.length).toBeGreaterThan(0);
    for (const entry of held) {
      const check = entry.flyerCheck as NonNullable<AirlineFactsEntry["flyerCheck"]>;
      expect(check.text.trim().length, entry.slug).toBeGreaterThan(0);
      expect([check.asOf, check.accessed].filter(Boolean).length, entry.slug).toBe(1);
      const { date } = factStamp(check);
      expect(AS_OF_RE.test(date), `${entry.slug}: bad date ${date}`).toBe(true);
      expect(Date.parse(date), `${entry.slug}: future-dated ${date}`).toBeLessThanOrEqual(
        Date.now()
      );
      const url = new URL(check.source.url);
      expect(url.protocol, entry.slug).toBe("https:");
      expect(url.pathname.length, `${entry.slug}: cites a bare host`).toBeGreaterThan(1);
      expect(check.source.label.length, entry.slug).toBeGreaterThan(0);
      const answered = untrackedAirlineInfo(`${entry.iata}12`)?.how_to_check;
      if (answered) expect(check.source.url, entry.slug).toBe(answered.source.url);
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
    // ANA's Starlink (Boeing 787) and SES (E190-E2) releases of December 25, 2026, added the same day.
    "https://www.ana.co.jp/group/en/pr/202612/20261225-1.pdf",
    "https://www.ana.co.jp/group/en/pr/202612/20261225-2.pdf",
    // Paddle Your Own Kanoo's report of British Airways' fitted tails, December 12, 2026, added the same day.
    "https://www.paddleyourownkanoo.com/2026/12/12/british-airways-has-now-installed-superfast-starlink-wi-fi-on-its-entire-boeing-787-8-dreamliner-fleet/",
    // BNN on airBaltic's court papers: published December 30, 2026, 08:32 UTC.
    "https://bnn-news.com/money/from-54-to-32-aircraft-court-documents-reveal-how-significantly-airbaltic-s-fleet-could-shrink-r5bf9gf",
    // flydubai's review of its year, December 29, 2026, added the same day.
    "https://news.flydubai.com/flydubai-closes-2026-with-a-100-aircraft-fleet-and-629-new-colleagues-as-its-network-expands",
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

  const entered = (entry: AirlineFactsEntry, f: RolloutFact) =>
    f.asOf ?? READ_FACT_ENTERED[entry.slug]?.[factHash(f)] ?? "";

  /** Runs `body` with one more line in the record of entry days, as an editor
   * adding or rewording a read fact would write it. */
  const withLine = (slug: string, fact: RolloutFact, date: string, body: () => void) => {
    const had = READ_FACT_ENTERED[slug];
    READ_FACT_ENTERED[slug] = { ...had, [factHash(fact)]: date };
    try {
      body();
    } finally {
      if (had) READ_FACT_ENTERED[slug] = had;
      else delete READ_FACT_ENTERED[slug];
    }
  };

  test("an entry is dated by its newest fact, a fact read from an undated page included", () => {
    const readLed: string[] = [];
    for (const entry of AIRLINE_FACTS) {
      const dates = entry.facts.map((f) => entered(entry, f)).sort();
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

  // A read fact's entry day lives in read-fact-entries.ts, under the hash of
  // its words. This is the catch for a new or reworded read fact: it has no
  // line yet, so it dates nothing, and the editor is told the line to write.
  test("every read fact has its entry day on record, and the record holds nothing else", () => {
    const missing: string[] = [];
    const live = new Set<string>();
    let reads = 0;
    for (const entry of AIRLINE_FACTS) {
      for (const fact of entry.facts) {
        if (fact.asOf) continue;
        reads++;
        const hash = factHash(fact);
        live.add(`${entry.slug}:${hash}`);
        const day = READ_FACT_ENTERED[entry.slug]?.[hash];
        if (!day) {
          missing.push(`"${entry.slug}": { "${hash}": "<the day these words entered>" }`);
          continue;
        }
        expect(day, `${entry.slug} ${hash}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(Number.isFinite(Date.parse(day)), `${entry.slug} ${hash}`).toBe(true);
        // Words cannot have entered after the last time we read them.
        expect(day <= (fact.accessed as string), `${entry.slug} ${hash}: entered after read`).toBe(
          true
        );
      }
    }
    expect(reads).toBeGreaterThan(0);
    expect(missing, "read facts with no line in read-fact-entries.ts; add").toEqual([]);
    const recorded = Object.entries(READ_FACT_ENTERED).flatMap(([slug, lines]) =>
      Object.keys(lines).map((hash) => `${slug}:${hash}`)
    );
    // A line no fact has is a reworded or removed fact's: its date must not
    // linger where a later edit could pick it up.
    expect(recorded.filter((line) => !live.has(line))).toEqual([]);
    expect(recorded.length).toBe(reads);
  });

  // The edit the 48-hour re-read makes: `accessed` moves on, no word changes.
  // Run on every entry that holds a read fact, each fact alone and all at once.
  test("a re-read that changes no word moves the fact's own stamp and no entry date", () => {
    let entries = 0;
    for (const base of AIRLINE_FACTS) {
      const reads = base.facts.filter((f) => f.accessed);
      if (reads.length === 0) continue;
      entries++;
      const before = { stamp: factsStamp(base), date: latestFactDate(base) };
      for (const only of [...reads, undefined]) {
        const reread = base.facts.map((f) =>
          f.accessed && (!only || f === only) ? { ...f, accessed: "2099-01-01" } : f
        ) as RolloutFact[];
        expect(reread.some((f) => factStamp(f).date === "2099-01-01")).toBe(true);
        const after = { ...base, facts: reread };
        expect(factsStamp(after), base.slug).toEqual(before.stamp);
        expect(latestFactDate(after), base.slug).toBe(before.date);
      }
    }
    expect(entries).toBeGreaterThan(0);
  });

  test("a new read fact moves the entry's date once its entry day is recorded, not before", () => {
    const dated = AIRLINE_FACTS.find((e) => e.facts.every((f) => f.asOf));
    expect(dated).toBeDefined();
    const base = dated as AirlineFactsEntry;
    const before = factsStamp(base);
    expect(before.label).toBe("updated");
    const read = { ...base.facts[0], asOf: undefined, accessed: "2099-01-02" } as RolloutFact;
    const grown = { ...base, facts: [...base.facts, read] };
    // No line for it yet: whatever its `accessed` says, it dates nothing.
    expect(factsStamp(grown)).toEqual(before);
    expect(latestFactDate(grown)).toBe(before.date);
    withLine(base.slug, read, "2099-01-01", () => {
      expect(factsStamp(grown)).toEqual({ label: "checked", date: "2099-01-01" });
      expect(latestFactDate(grown)).toBe("2099-01-01");
    });
    // An older read changes nothing, and on one day the source's date leads.
    withLine(base.slug, read, "1999-01-01", () => {
      expect(factsStamp({ ...base, facts: [read, ...base.facts] })).toEqual(before);
    });
    withLine(base.slug, read, before.date, () => {
      expect(factsStamp({ ...base, facts: [read, ...base.facts] })).toEqual(before);
      expect(factsStamp(grown)).toEqual(before);
    });
  });

  test("a reworded read fact loses its old entry day and moves the date only by a new line", () => {
    const entry = AIRLINE_FACTS.find(
      (e) => factsStamp(e).label === "checked" && e.facts.some((f) => f.asOf)
    );
    expect(entry).toBeDefined();
    const base = entry as AirlineFactsEntry;
    const before = factsStamp(base);
    const lead = base.facts.find((f) => !f.asOf && entered(base, f) === before.date) as RolloutFact;
    const reworded = { ...lead, fact: `${lead.fact} Reworded.`, accessed: "2099-01-02" };
    const facts = base.facts.map((f) =>
      !f.asOf && entered(base, f) === before.date ? reworded : f
    ) as RolloutFact[];
    expect(factHash(reworded)).not.toBe(factHash(lead));
    // Unrecorded, the new words date nothing: the entry falls back to what is
    // still on record, never forward to the day of the read.
    const fallen = factsStamp({ ...base, facts });
    expect(fallen.date < before.date).toBe(true);
    withLine(base.slug, reworded, "2099-01-01", () => {
      expect(factsStamp({ ...base, facts })).toEqual({ label: "checked", date: "2099-01-01" });
    });
  });

  test("an entry whose read facts are all unrecorded says 'checked' and publishes no date", () => {
    const entry = AIRLINE_FACTS.find((e) => e.facts.every((f) => f.accessed));
    expect(entry).toBeDefined();
    const base = entry as AirlineFactsEntry;
    const facts = base.facts.map((f) => ({ ...f, fact: `${f.fact} New.` })) as RolloutFact[];
    expect(latestFactDate({ ...base, facts })).toBe("");
    expect(factsStamp({ ...base, facts }).label).toBe("checked");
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
