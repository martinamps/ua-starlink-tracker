// A hub airline page gave the airline's own count inside a paragraph. It now
// sets it apart under the title, with what it counts, its date and whose
// figure it is; /airlines repeats it; and the page of an airline whose
// flights the hub answers carries the hub's flight form. These hold the
// rules: one figure, the airline's own or a named report of it, never a sum,
// a share or a bar, and nothing where the airline states none. The count is
// typed on the fact that states it, so the figure is the newest current fact's
// that carries one, under that fact's own date.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chartLedTypeSum } from "../src/airlines/chart-fact";
import {
  type CountedFact,
  LEAD_AGE_SAID_FROM_DAYS,
  type LeadCount,
  countedFacts,
  leadCountAge,
  leadCountCredit,
  leadCountOwner,
  leadCountUnit,
  listed,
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
  type RolloutFact,
  airlineOwnCount,
  airlineOwnTypeSum,
  factStamp,
  factsStamp,
} from "../src/airlines/rollout-facts";
import { RETIRED_CODE_NOTES } from "../src/airlines/untracked-airline";
import { currentFacts } from "../src/components/airlines-page";
import { fmt } from "../src/components/ui/format";
import { utcDay } from "../src/database/chart-bounds";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = "airlinestarlinktracker.com";
/** The entry's current dated facts that carry a count, newest first. */
const countFacts = countedFacts;
const holdsCount = (e: AirlineFactsEntry) =>
  Boolean(e.statedCount) || e.facts.some((f) => f.statedCount);
const withCount = AIRLINE_FACTS.filter(holdsCount);
/** `entry` with the fact that gives its figure changed. */
const withLeadFact = (
  entry: AirlineFactsEntry,
  change: (f: CountedFact) => Partial<RolloutFact>
): AirlineFactsEntry => {
  const [lead] = countFacts(entry);
  return {
    ...entry,
    facts: entry.facts.map((f) =>
      f.asOf === lead.asOf && f.fact === lead.fact ? ({ ...f, ...change(lead) } as typeof f) : f
    ),
  };
};
/** An entry whose one count is typed on its fact. */
const oneCountOnItsFact = () => {
  const entry = withCount.find((e) => !e.statedCount && countFacts(e).length === 1);
  if (!entry) throw new Error("no entry with one count typed on its fact");
  return entry;
};
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;");
/** A fragment's words: no markup, one space between them. */
const readableText = (html: string) =>
  html
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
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

  test("is the number its newest current dated fact that carries one states", () => {
    for (const entry of withCount) {
      const carrying = countFacts(entry);
      expect(carrying.length, entry.slug).toBeGreaterThan(0);
      for (const fact of carrying) {
        expect(statesCount(fact.fact, fact.statedCount.count), entry.slug).toBe(true);
        expect(fact.statedCount.counts.length, entry.slug).toBeGreaterThan(0);
      }
      const lead = statedLead(entry);
      expect(lead, entry.slug).not.toBeNull();
      expect(lead?.count, entry.slug).toBe(carrying[0].statedCount.count);
      expect(lead?.asOf, entry.slug).toBe(carrying[0].asOf);
      expect(lead?.asOf, entry.slug).toMatch(/^\d{4}-\d{2}/);
      expect(lead?.source.url, entry.slug).toBe(carrying[0].source.url);
      expect(lead?.source.url, entry.slug).toStartWith("https://");
    }
  });

  test("says whose page its fact cites, as the fact's own source does", () => {
    for (const entry of withCount) {
      const lead = statedLead(entry);
      const by = countFacts(entry)[0]?.statedCount.by;
      if (!lead || !by) throw new Error(`${entry.slug}: no lead`);
      if (lead.source.by) expect(by, entry.slug).toBe(lead.source.by);
      if (lead.source.secondHand) expect(by, entry.slug).toBe("report");
      // A report's credit names its publisher; the airline's names the
      // airline, in the credit or, for a name of several, in the figure's line.
      const credit = leadCountCredit(entry, lead);
      const unit = leadCountUnit(entry, lead);
      expect(credit, entry.slug).toContain(ownCountAsOf(lead));
      expect(unit, entry.slug).toStartWith(`${lead.counts} with Starlink`);
      if (by === "report") {
        expect(lead.reportedBy, entry.slug).toBe(lead.source.label);
        expect(credit, entry.slug).toEndWith("as reported by");
        expect(credit, entry.slug).not.toContain("per ");
        expect(leadCountOwner(entry, lead), entry.slug).toBeNull();
      } else if (leadCountOwner(entry, lead)) {
        expect(lead.reportedBy, entry.slug).toBeUndefined();
        expect(unit, entry.slug).toEndWith(`, by ${entry.shortName}'s count`);
        expect(credit, entry.slug).toBe(ownCountAsOf(lead));
      } else {
        expect(lead.reportedBy, entry.slug).toBeUndefined();
        expect(unit, entry.slug).toBe(`${lead.counts} with Starlink`);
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
      expect(holdsCount(entry), slug).toBe(false);
      expect(statedLead(entry), slug).toBeNull();
    }
  });

  test("goes with its fact: replaced, undated or renumbered, that fact gives none", () => {
    const entry = oneCountOnItsFact();
    const [fact] = countFacts(entry);
    const held = fact.statedCount;
    expect(statedLead(entry)?.count).toBe(held.count);
    expect(statedLead(withLeadFact(entry, () => ({ superseded: true })))).toBeNull();
    expect(statedLead(withLeadFact(entry, () => ({ asOf: undefined })))).toBeNull();
    expect(statedLead(withLeadFact(entry, () => ({ statedCount: undefined })))).toBeNull();
    expect(
      statedLead(
        withLeadFact(entry, () => ({ statedCount: { ...held, count: held.count + 1000 } }))
      )
    ).toBeNull();
    // Its date is the fact's own, and its words may change around the number.
    expect(statedLead(withLeadFact(entry, () => ({ asOf: "2020-01-01" })))?.asOf).toBe(
      "2020-01-01"
    );
    expect(statedLead(withLeadFact(entry, (f) => ({ fact: `Later, ${f.fact}` })))?.count).toBe(
      held.count
    );
  });

  // Emirates' 84 of December 1 was named from the entry by its fact's date
  // and opening words. The next fact to replace that one would have left the
  // page with no figure until someone renamed it.
  describe("when a later fact is stored", () => {
    const entry = oneCountOnItsFact();
    const [fact] = countFacts(entry);
    const held = fact.statedCount;
    const later = `${Number(fact.asOf.slice(0, 4)) + 1}-02-03`;
    const next: RolloutFact = {
      fact: `${entry.shortName} said Starlink was on ${held.count + 9} aircraft.`,
      asOf: later,
      source: { label: "A later page", url: "https://example.com/later" },
      statedCount: { ...held, count: held.count + 9 },
    };
    const replacing = (stored: RolloutFact): AirlineFactsEntry => {
      const retired = withLeadFact(entry, () => ({
        superseded: true,
        replacedBy: { asOf: later, opens: stored.fact.slice(0, 20) },
      }));
      return { ...retired, facts: [...retired.facts, stored] };
    };

    test("with its count, in place of the old one: the figure is the new fact's, under its date", () => {
      const lead = statedLead(replacing(next));
      expect(lead?.count).toBe(held.count + 9);
      expect(lead?.asOf).toBe(later);
      expect(lead?.source.url).toBe(next.source.url);
    });

    test("with its count, beside the old one: the newer fact gives the figure", () => {
      const lead = statedLead({ ...entry, facts: [next, ...entry.facts] });
      expect(lead?.count).toBe(held.count + 9);
      expect(lead?.asOf).toBe(later);
      // Wherever it stands in the list, and an older one never takes it.
      expect(statedLead({ ...entry, facts: [...entry.facts, next] })?.asOf).toBe(later);
      const older = { ...next, asOf: "2020-01-01" };
      expect(statedLead({ ...entry, facts: [older, ...entry.facts] })?.asOf).toBe(fact.asOf);
    });

    test("with no count, beside the old one: the figure stays, under its own older date", () => {
      const { statedCount: _none, ...plain } = next;
      const lead = statedLead({ ...entry, facts: [plain, ...entry.facts] });
      expect(lead?.count).toBe(held.count);
      expect(lead?.asOf).toBe(fact.asOf);
    });

    test("with no count, in place of the old one: no old number stays beside it", () => {
      const { statedCount: _none, ...plain } = next;
      expect(statedLead(replacing(plain))).toBeNull();
    });

    // The last case is right only where the new fact gives no number. So a
    // replaced fact may keep its count only while a current fact carries one:
    // whoever retires a counted fact types the new count, or takes the old
    // one off on purpose. And a count named from the entry must still find
    // its fact.
    test("no entry on file has lost its figure to a replaced fact", () => {
      for (const e of AIRLINE_FACTS) {
        if (!e.statedCount && !e.facts.some((f) => f.superseded && f.statedCount)) continue;
        expect(statedLead(e), e.slug).not.toBeNull();
      }
    });
  });

  // An entry written before the count moved to its fact names it from the
  // entry, by the fact's date and opening words. It is read the same way.
  describe("named from the entry, the older way", () => {
    const typed = oneCountOnItsFact();
    const [fact] = countFacts(typed);
    const { statedCount: held, ...bare } = fact;
    const older: AirlineFactsEntry = {
      ...typed,
      statedCount: { ...held, fact: { asOf: fact.asOf, opens: fact.fact.slice(0, 30) } },
      facts: typed.facts.map((f) => (f.asOf === fact.asOf && f.fact === fact.fact ? bare : f)),
    };

    test("gives the figure its fact would, on the page and in the list", () => {
      expect(older.facts.some((f) => f.statedCount)).toBe(false);
      expect(statedLead(older)).toEqual(statedLead(typed));
      expect(listedLead(older)).toEqual(listedLead(typed));
      expect(countFacts(older)[0].statedCount).toEqual(held);
    });

    test("gives none once it names no current fact, and yields to a newer count on a fact", () => {
      const named = older.statedCount as NonNullable<typeof older.statedCount>;
      const misnamed = { ...named, fact: { ...named.fact, opens: "No fact opens so" } };
      expect(statedLead({ ...older, statedCount: misnamed })).toBeNull();
      expect(statedLead(withLeadFact(older, () => ({ superseded: true })))).toBeNull();
      const later = `${Number(fact.asOf.slice(0, 4)) + 1}-02-03`;
      const next: RolloutFact = {
        fact: `${typed.shortName} said Starlink was on ${held.count + 9} aircraft.`,
        asOf: later,
        source: fact.source,
        statedCount: { ...held, count: held.count + 9 },
      };
      const lead = statedLead({ ...older, facts: [...older.facts, next] });
      expect(lead?.count).toBe(held.count + 9);
      expect(lead?.asOf).toBe(later);
    });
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
      expect(text, entry.slug).toStartWith(`${fmt(lead.count)} ${leadCountUnit(entry, lead)}`);
      expect(text, entry.slug).toContain(ownCountAsOf(lead));
      expect(text, entry.slug).toContain(
        lead.reportedBy
          ? "as reported by"
          : leadCountOwner(entry, lead)
            ? `by ${entry.shortName}'s count`
            : `per ${entry.shortName}`
      );
      // The publisher's name never stands under a stray "as".
      if (lead.reportedBy) {
        expect(block, entry.slug).toContain(
          '<span class="whitespace-nowrap">as reported by</span>'
        );
      }
      expect(block, entry.slug).toContain(`href="${escapeHtml(lead.source.url)}"`);
      // No share and no bar: the statement behind it gives no fleet total.
      expect(text, entry.slug).not.toContain("%");
      expect(text, entry.slug).not.toMatch(/\d of \d/);
      expect(block, entry.slug).not.toContain("<meter");
      expect(block, entry.slug).not.toContain('role="meter"');
    }
  });

  // Gulf Air's headline ran to four lines on a phone to say "Six Aircraft
  // Reported in September 2026" above a figure saying the same.
  test("give the number once at the top: no headline states its figure's count", async () => {
    expect(statesCount("Rolling Out — Six Aircraft Reported in September 2026", 6)).toBe(true);
    for (const entry of withCount) {
      const lead = statedLead(entry);
      if (!lead) throw new Error(`${entry.slug}: no lead`);
      const header = headerOf(await page(`/airlines/${entry.slug}`));
      if (!leadBlock(header)) continue;
      const h1 = readableText(header.match(/<h1[\s\S]*?<\/h1>/)?.[0] ?? "");
      expect(h1.length, entry.slug).toBeGreaterThan(0);
      expect(statesCount(h1, lead.count), `${entry.slug}: ${h1}`).toBe(false);
    }
  });

  // Whose figure it is was the smallest, greyest type on the page.
  test("print whose figure it is in the secondary tone, not the faintest", async () => {
    for (const entry of withCount) {
      const block = leadBlock(headerOf(await page(`/airlines/${entry.slug}`)));
      if (!block) continue;
      const credit = block.match(/<p class="([^"]*)">(?:(?!<p )[\s\S])*<\/p><\/div>$/)?.[1] ?? "";
      expect(credit.split(" "), entry.slug).toContain("text-secondary");
      expect(credit.split(" "), entry.slug).not.toContain("text-muted");
    }
  });

  test("show no figure there where the entry holds no stated count", async () => {
    const without = AIRLINE_FACTS.filter((e) => !holdsCount(e));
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
      expect(html.split('data-flight-box=""').length - 1, entry.slug).toBe(1);
      expect(html.split('data-flight-search="check-any"').length - 1, entry.slug).toBe(1);
      const box = html.slice(html.indexOf('data-flight-box=""'));
      expect(box, entry.slug).toContain(`${cfg.shortName} flight`);
      expect(box, entry.slug).toContain('name="flight_number"');
      expect(box, entry.slug).toContain('name="date"');
      // The form sits straight under the header and has the script that runs it.
      expect(html.indexOf("</header>"), entry.slug).toBeLessThan(html.indexOf("data-flight-box"));
      expect(html, entry.slug).toMatch(/<script src="\/static\/hub\.[^"]+\.js" defer/);
    }
  });

  test("put the field before the method, and a retired code's note before the field", async () => {
    const answered = hubLookupAirlines().filter(
      (a) => !siteForAirline(a.code, true)?.features.checkFlightPage
    );
    let methods = 0;
    let hints = 0;
    for (const cfg of answered) {
      const entry = AIRLINE_FACTS.find((e) => e.iata === cfg.iata);
      if (!entry) throw new Error(`no entry for ${cfg.code}`);
      const html = await page(`/airlines/${entry.slug}`);
      const box = html.slice(html.indexOf('data-flight-box=""'));
      const field = box.indexOf('name="flight_number"');
      const method = box.indexOf('data-flight-box-method=""');
      const hint = box.indexOf('data-flight-box-hint=""');
      // What the answer rests on comes after the form, never between the
      // heading and the field.
      if (method !== -1) {
        methods++;
        expect(method, entry.slug).toBeGreaterThan(box.indexOf("</form>"));
      }
      const note = RETIRED_CODE_NOTES[cfg.iata];
      expect(hint !== -1, entry.slug).toBe(Boolean(note));
      if (note) {
        hints++;
        expect(hint, entry.slug).toBeLessThan(field);
        expect(readableText(box), entry.slug).toContain(note);
      }
    }
    expect(methods).toBeGreaterThan(0);
    expect(hints).toBeGreaterThan(0);
  });

  test("say the age of a count of installs under way once it is weeks old, and of no other", async () => {
    for (const entry of withCount) {
      const lead = statedLead(entry);
      if (!lead) throw new Error(`${entry.slug}: no lead`);
      const before = utcDay();
      const html = await page(`/airlines/${entry.slug}`);
      // A run across midnight UTC proves nothing either way.
      if (utcDay() !== before) continue;
      const block = leadBlock(headerOf(html));
      const age = leadCountAge(lead, before);
      const said = block.match(/<p[^>]*data-lead-age=""[^>]*>([\s\S]*?)<\/p>/)?.[1];
      if (!age) expect(said, entry.slug).toBeUndefined();
      else {
        expect(readableText(said ?? ""), entry.slug).toBe(`This count is ${age}.`);
        // Between the number and the small credit, in the page's larger type.
        expect(block.indexOf("data-lead-age"), entry.slug).toBeLessThan(
          block.indexOf(escapeHtml(lead.source.url))
        );
      }
      if (lead.whole) expect(said, entry.slug).toBeUndefined();
    }
  });

  test("name the newest source once where the figure's own line already names it", async () => {
    /** Whether the header leaves the line out, checked against the facts. */
    const dropsLine = async (entry: AirlineFactsEntry, on: typeof app) => {
      const lead = statedLead(entry);
      if (!lead) throw new Error(`${entry.slug}: no lead`);
      const header = headerOf((await bodyOf(on, `/airlines/${entry.slug}`, HUB)).text);
      if (!leadBlock(header)) return false;
      const line = header.match(/<p[^>]*>Newest dated source:[\s\S]*?<\/p>/)?.[0];
      const [newest] = currentFacts(entry.facts);
      const sameFact =
        lead.source.url === newest.source.url && lead.asOf === factStamp(newest).date;
      if (sameFact) {
        expect(line, entry.slug).toBeUndefined();
        expect(header.split(escapeHtml(lead.source.url)).length - 1, entry.slug).toBe(1);
      } else expect(line, entry.slug).toBeDefined();
      return sameFact;
    };
    let dropped = 0;
    for (const entry of withCount.filter((e) => e.trackedCode)) {
      await dropsLine(entry, app);
      // Whichever fact is newest today, the count's own fact is once the later
      // ones are set aside, so the line's absence is always put to the test.
      const lead = statedLead(entry);
      const held = entry.facts;
      entry.facts = held.filter((f) => !lead || factStamp(f).date <= lead.asOf);
      try {
        if (await dropsLine(entry, createApp(db))) dropped++;
      } finally {
        entry.facts = held;
      }
    }
    expect(dropped).toBeGreaterThan(0);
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
  test("gives each stated count, with what it counts and whose it is, in a With Starlink column", async () => {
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
      // An airline's own count says so in words, as its page does: it once
      // differed from a press report only by a missing phrase.
      if (lead.reportedBy) {
        expect(text, entry.slug).toContain(`as reported by ${lead.reportedBy}`);
        expect(text, entry.slug).not.toContain(`per ${entry.shortName}`);
      } else {
        expect(text, entry.slug).toContain(`per ${entry.shortName}`);
        expect(text, entry.slug).not.toContain("as reported by");
      }
    }
  });

  // Two dates stood side by side in a row: the count's and the entry's. Where
  // they are one day it was printed twice; where they differ, nothing said
  // what the second one was.
  test("dates a count only where its date is not the row's, and then labels the row's", async () => {
    const html = await page("/airlines");
    const table = html.slice(html.indexOf("Other Starlink airlines"));
    let same = 0;
    for (const entry of withCount.filter((e) => !e.trackedCode && listedLead(e))) {
      const lead = listedLead(entry) as LeadCount;
      const row = table.split("<tr").find((r) => r.includes(`href="/airlines/${entry.slug}"`));
      if (!row) throw new Error(`${entry.slug}: no row`);
      const text = readableText(row);
      const stamp = factsStamp(entry);
      const label = row.match(/<span[^>]*data-row-date-label=""[^>]*>([^<]*)<\/span>/)?.[1];
      if (lead.asOf === stamp.date) {
        same++;
        expect(text, entry.slug).not.toContain(ownCountAsOf(lead));
        expect(label, entry.slug).toBeUndefined();
      } else {
        // Under the name for a phone, and in the column.
        expect(text.split(ownCountAsOf(lead)).length - 1, entry.slug).toBe(2);
        expect(label, entry.slug).toBe(stamp.label);
      }
    }
    // The other branch runs only while some listed count is older than its
    // row's newest fact; since Southwest's December 2 count, none is.
    expect(same).toBeGreaterThan(0);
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
// said 42 for the two.
describe("a count under a name of several airlines", () => {
  const several = (e: AirlineFactsEntry) => Boolean(e.brandCodes || e.sharedCodeBrands?.length);
  const group = AIRLINE_FACTS.find((e) => several(e) && statedLead(e));
  if (!group) throw new Error("no entry named for several airlines holds a count");
  // The airline's own count, whoever gave the newest one.
  const held = { ...countFacts(group)[0].statedCount, by: "airline" as const };
  const [otherCode, other] = Object.entries(group.brandCodes ?? {})[0] ?? [];
  const lead = statedLead(withLeadFact(group, () => ({ statedCount: held })));
  if (!lead) throw new Error(`${group.slug}: no lead`);
  const withOf = (of?: string): AirlineFactsEntry =>
    withLeadFact(group, () => ({ statedCount: { ...held, of } }));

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
    expect(listedLead(withOf("group"))).toEqual({ ...lead, of: "group" });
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
        expect(statedLead(entry)?.of, entry.slug).toBeDefined();
        expect(readableText(row), entry.slug).toContain(`${fmt(shown.count)} ${shown.counts}`);
      }
    }
  });

  // Korean Air's 15 once led a page whose next paragraph gave 42 for Korean Air
  // and Asiana together, in the same words as a one-airline page's figure.
  test("on its own page, a count that does not say whose aircraft it counts says who counted", () => {
    const bare = withOf(undefined);
    const bareLead = statedLead(bare) as LeadCount;
    expect(leadCountOwner(bare, bareLead)).toBe(group.shortName);
    expect(leadCountUnit(bare, bareLead)).toBe(
      `${lead.counts} with Starlink, by ${group.shortName}'s count`
    );
    // The name is said once: the small line under it keeps the date alone.
    expect(leadCountCredit(bare, bareLead)).toBe(ownCountAsOf(lead));
    // It claims nothing about whose aircraft: no "at", no airline before "aircraft".
    expect(leadCountUnit(bare, bareLead)).not.toContain(" at ");
    expect(leadCountUnit(bare, bareLead)).toStartWith(lead.counts);
  });

  test("a count that says whose aircraft it counts, or came through a publisher, reads as any other", () => {
    for (const of of ["group", group.iata]) {
      const said = withOf(of);
      const saidLead = statedLead(said) as LeadCount;
      expect(leadCountOwner(said, saidLead), of).toBeNull();
      // The page's heading names one airline: the group's count says it is
      // everyone's.
      const names = Object.values(group.brandCodes ?? {}).map((b) => b.name);
      expect(leadCountUnit(said, saidLead), of).toBe(
        of === "group"
          ? `${lead.counts} with Starlink, ${listed([group.shortName, ...names])} together`
          : `${lead.counts} with Starlink`
      );
      expect(leadCountCredit(said, saidLead), of).toStartWith(`per ${group.shortName} `);
    }
    const reported = withLeadFact(group, () => ({ statedCount: { ...held, by: "report" } }));
    const reportedLead = statedLead(reported) as LeadCount;
    expect(leadCountOwner(reported, reportedLead)).toBeNull();
    expect(leadCountCredit(reported, reportedLead)).toEndWith("as reported by");
  });

  test("the entry's own page keeps the figure, credited to the one who gave it", async () => {
    const shown = statedLead(group) as LeadCount;
    const block = readableText(leadBlock(await page(`/airlines/${group.slug}`))).replace(
      / ,/g,
      ","
    );
    expect(block).toStartWith(`${fmt(shown.count)} ${leadCountUnit(group, shown)}`);
    expect(block).toContain(leadCountCredit(group, shown));
    if (leadCountOwner(group, shown)) expect(block).not.toContain(`per ${group.shortName}`);
  });
});

describe("a count's age in words", () => {
  const lead: LeadCount = {
    count: 47,
    counts: "aircraft",
    asOf: "2026-10-15",
    source: { label: "A report", url: "https://example.com/r" },
  };
  const daysOn = (n: number) => utcDay(Date.UTC(2026, 9, 15) + n * 86_400_000);

  test("is not said while the count is under four weeks old", () => {
    expect(LEAD_AGE_SAID_FROM_DAYS).toBe(28);
    for (const n of [0, 1, 27]) expect(leadCountAge(lead, daysOn(n)), String(n)).toBeNull();
    // A date before the count's, or no date at all, says nothing.
    expect(leadCountAge(lead, daysOn(-40))).toBeNull();
    expect(leadCountAge(lead, "")).toBeNull();
  });

  test("is whole weeks up to eight, then whole calendar months, always rounded down", () => {
    expect(leadCountAge(lead, daysOn(28))).toBe("4 weeks old");
    expect(leadCountAge(lead, daysOn(34))).toBe("4 weeks old");
    expect(leadCountAge(lead, daysOn(48))).toBe("6 weeks old");
    expect(leadCountAge(lead, daysOn(62))).toBe("8 weeks old");
    expect(leadCountAge(lead, daysOn(63))).toBe("2 months old");
    expect(leadCountAge(lead, daysOn(89))).toBe("2 months old");
    // Oct 15 to Jan 13 is 90 days but not yet three calendar months.
    expect(leadCountAge(lead, daysOn(90))).toBe("2 months old");
    expect(leadCountAge(lead, daysOn(92))).toBe("3 months old");
    expect(leadCountAge(lead, daysOn(400))).toBe("13 months old");
    for (let n = 28; n < 800; n++) {
      expect(leadCountAge(lead, daysOn(n)), String(n)).toMatch(/^([4-8] weeks|\d+ months) old$/);
    }
  });

  test("says a month only once the calendar month is complete (Sep 3 to Dec 2 is 2 months)", () => {
    const sep3: LeadCount = { ...lead, asOf: "2026-09-03" };
    expect(leadCountAge(sep3, "2026-12-02")).toBe("2 months old");
    expect(leadCountAge(sep3, "2026-12-03")).toBe("3 months old");
  });

  test("counts a month-precision date from the month's last day, so no age is overstated", () => {
    const monthly = { ...lead, asOf: "2026-09" };
    expect(leadCountAge(monthly, "2026-10-27")).toBeNull();
    expect(leadCountAge(monthly, "2026-10-28")).toBe("4 weeks old");
  });

  test("is never said of a count its fact calls every aircraft of a kind", () => {
    expect(leadCountAge({ ...lead, whole: "every A320neo" }, daysOn(400))).toBeNull();
  });

  test("some count on file is old enough to say it, and each that is has a running total", () => {
    // Shape only: today's ages move, the rule does not.
    for (const entry of withCount) {
      const l = statedLead(entry) as LeadCount;
      const age = leadCountAge(l, "2099-01-01");
      expect(age === null, entry.slug).toBe(Boolean(l.whole));
    }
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
        `${name}'s figure is its own count, as reported by ${escapeHtml(by)}, with its date.`
      );
      expect(html, name).not.toContain("figure is the airline's own as reported by");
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
