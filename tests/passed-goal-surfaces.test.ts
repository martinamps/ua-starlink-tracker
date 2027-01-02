/**
 * Each surface that prints a dated fact prints, once the fact's goal day is
 * over, what is held on the goal since, and nothing before that day: the hub
 * lookup (JSON and its text), its browser card, the airline status tool, the
 * hub airline page, the hub timeline and a type page. Clocks either side of a
 * goal's last second; a fresh app at each, so no page cache carries a clock
 * over. The words checked are the facts file's own, so these assert that the
 * note appears and where, not what any airline said.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  type AircraftPageDef,
  aircraftPagesFor,
  aircraftTypeFaq,
  typeFactsFor,
} from "../src/airlines/aircraft-pages";
import { passedGoalNote } from "../src/airlines/fact-goal";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, factStamp } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { airlineInfoHtml } from "../src/client/flight-search";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import type { AircraftTypePageData } from "../src/types";
import { mcpDirect, openSnapshot, readableText, req, toolText } from "./helpers";
import { beforeUnitedAnswers } from "./target-fixture";

const DEFAULT_NOTE = "A date named here has passed, and we hold no later word on it.";
const SAS_NOTE =
  "SAS said on December 8, 2026 that its first A350 had completed its Starlink installation.";
const BEFORE_TURN = "2026-12-31T23:59:59Z";
/** A word that calls a goal missed. Whole words only: "short-haul" and
 * "shortly" judge nothing, and a bare "short" in them failed a true summary. */
const JUDGED = /(?<![\w-])(?:missed|behind|failed|short|shortfall)(?![\w-])/i;
/** A word that puts a date ahead of the reader, in a text no note follows. */
const AHEAD_WORDS =
  /\b(expects?|plans?|aims?|will|targets?|is due|is on track|is set to|is scheduled|hopes?|says)\b/i;
const AFTER_TURN = "2027-01-01T00:00:00Z";

afterEach(() => setSystemTime());

function at(iso: string) {
  setSystemTime(new Date(iso));
  const db = openSnapshot();
  return { app: createApp(db), factory: createReaderFactory(db) };
}

async function text(app: ReturnType<typeof createApp>, path: string, host: string) {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  expect(res.status, path).toBe(200);
  return readableText((await res.text()).replace(/<!-- -->/g, ""));
}

const hub = SITES.airline.canonicalHost;

describe("the hub lookup", () => {
  test("Lufthansa City Airlines: its 2026 plan gains the note at the year's turn, not before", () => {
    setSystemTime(new Date(BEFORE_TURN));
    const before = untrackedAirlineInfo("VL1234");
    expect(before?.fact).toContain("before the end of 2026");
    expect(before && "date_passed" in before).toBe(false);
    expect(before?.summary).not.toContain(DEFAULT_NOTE);

    setSystemTime(new Date(AFTER_TURN));
    const after = untrackedAirlineInfo("VL1234");
    expect(after?.fact).toBe(before?.fact as string);
    expect(after?.date_passed).toBe(DEFAULT_NOTE);
    // The text form says it after the source, before the caveat.
    expect(after?.summary).toContain(`.) ${DEFAULT_NOTE} ${after?.caveat}`);
  });

  test("Vueling: IAG's early-2026 first aircraft reads as past, with what came of it", () => {
    setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const info = untrackedAirlineInfo("VY100");
    expect(info?.fact).toContain("then due to go live in early 2026");
    expect(info?.date_passed).toContain(
      "British Airways flew its first Starlink flight on March 19, 2026."
    );
    expect(info?.date_passed).toContain("We hold no statement from Vueling or LEVEL");
  });

  test("the key is additive: a fact with no passed goal answers as it did, with no new key", async () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      setSystemTime(new Date(iso));
      const info = untrackedAirlineInfo("DL100");
      expect(info, iso).not.toBeNull();
      expect("date_passed" in (info as object), iso).toBe(false);
    }
  });

  test("/api/check-any-flight carries the note inside airline_info", async () => {
    const { app } = at("2026-12-04T12:00:00Z");
    const res = await app.dispatch(
      req("/api/check-any-flight?flight_number=VY100&date=2026-12-05", hub)
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { airline_info?: { date_passed?: string } };
    expect(body.airline_info?.date_passed).toContain(
      "British Airways flew its first Starlink flight"
    );
  });

  test("the browser card prints the note under the fact, escaped, and nothing without one", () => {
    setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const info = untrackedAirlineInfo("VY100");
    const html = airlineInfoHtml(info as Parameters<typeof airlineInfoHtml>[0]);
    expect(html).toContain('<p class="mt-1 text-secondary">British Airways flew its first');
    const none = airlineInfoHtml({
      ...(info as object),
      date_passed: undefined,
    } as Parameters<typeof airlineInfoHtml>[0]);
    expect(none).not.toContain("British Airways flew its first");
  });
});

describe("the status tool and the hub pages", () => {
  test("the airline status tool adds our note to SAS's 2026 plans at the turn", async () => {
    const ask = async (iso: string) => {
      const { factory } = at(iso);
      return toolText(
        await mcpDirect("ALL", factory, "tools/call", {
          name: "get_airline_starlink_status",
          arguments: { airline: "SAS" },
        })
      ).text;
    };
    expect(await ask(BEFORE_TURN)).not.toContain(SAS_NOTE);
    expect(await ask(AFTER_TURN)).toContain(`Our note: ${SAS_NOTE}`);
  });

  test("the hub's SAS page prints the note under its dated rows at the turn", async () => {
    const before = await text(at(BEFORE_TURN).app, "/airlines/sas", hub);
    expect(before).not.toContain(SAS_NOTE);
    expect(before).not.toContain("data-date-passed");
    const after = await text(at(AFTER_TURN).app, "/airlines/sas", hub);
    expect(after).toContain(SAS_NOTE);
    expect(after).toContain("data-date-passed");
  });

  test("the hub timeline prints the same note under the same rows", async () => {
    expect(await text(at(BEFORE_TURN).app, "/timeline", hub)).not.toContain(SAS_NOTE);
    expect(await text(at(AFTER_TURN).app, "/timeline", hub)).toContain(SAS_NOTE);
  });

  // The served page needs Alaska 787 rows the snapshot may not hold, so the
  // type page's stated-target answer is built from data of its own here.
  test("Alaska's 787 page: the fall goal reads as past after December 20, 2026", () => {
    const def = aircraftPagesFor("AS").find((d) => d.slug === "787") as AircraftPageDef;
    const providers = { starlink: 0, viasat: 0, panasonic: 0, thales: 0, none: 0, unknown: 6 };
    const clock = Date.parse("2026-12-01T00:00:00Z") / 1000;
    const data = {
      airline: "AS",
      family: "B787",
      total: 6,
      starlink: 0,
      providers,
      checked: 0,
      knownOther: 0,
      unchecked: 6,
      unsettled: 0,
      tails: [],
      starlinkTails: [],
      variants: null,
      listedAwaitingVerification: [],
      firstSeen: null,
      recentInstalls: [],
      pipeline: null,
      routes: [],
      routeTotals: { departures: 0, pairs: 0 },
      flightNumbers: [],
      flightNumbersScope: "all",
      logClock: clock,
    } as unknown as AircraftTypePageData;
    const faq = (iso: string) => {
      setSystemTime(new Date(iso));
      return aircraftTypeFaq(data, def, typeFactsFor("AS", "787"), null)
        .map((f) => f.a)
        .join(" ");
    };
    const note =
      'That time has passed. In a report of October 7, 2026, Alaska said Starlink on its 787s would be completed "soon".';
    const before = faq("2026-12-20T23:59:59Z");
    expect(before).toContain(
      "then expected its entire widebody fleet equipped by the fall of 2026."
    );
    expect(before).not.toContain(note);
    // Ours, so after the source: the note is no part of what AirlineGeeks wrote.
    expect(faq("2026-12-21T00:00:00Z")).toContain(
      `by the fall of 2026. Source: AirlineGeeks. ${note}`
    );
  });
});

// United's goals are dated like every airline's. Its type pages also say our
// own count for the day (type-target-note.test.ts); these are the words on
// what is held from United, which every surface that prints the fact prints.
describe("United's goals for the end of 2026", () => {
  // The notes hold until United gives its figure: own-result.test.ts has after.
  beforeUnitedAnswers();

  const COUNT_NOTE =
    "We hold no statement from United of how many aircraft had Starlink at the end of 2026.";
  const FLIGHTS_NOTE =
    "We hold no statement from United of the share of its daily flights that had Starlink at the end of 2026.";
  const WIDEBODY_NOTE =
    "We hold no statement from United of how many of its widebody aircraft had Starlink at the end of 2026.";
  const WHOLE_FLEET_NOTE = "We hold no statement from United that its whole fleet has Starlink.";
  const united = AIRLINE_FACTS.find((e) => e.slug === "united");
  const facts = united?.facts ?? [];

  const typeData = (total: number) => {
    const clock = Date.parse("2026-12-01T00:00:00Z") / 1000;
    return {
      airline: "UA",
      total,
      starlink: 0,
      providers: { starlink: 0, viasat: 0, panasonic: 0, thales: 0, none: 0, unknown: total },
      checked: 0,
      knownOther: 0,
      unchecked: total,
      unsettled: 0,
      tails: [],
      starlinkTails: [],
      variants: null,
      listedAwaitingVerification: [],
      firstSeen: null,
      recentInstalls: [],
      pipeline: null,
      routes: [],
      routeTotals: { departures: 0, pairs: 0 },
      flightNumbers: [],
      flightNumbersScope: "all",
      logClock: clock,
    } as unknown as AircraftTypePageData;
  };
  const targetAnswer = (slug: string, iso: string, targetNotes?: string[]) => {
    setSystemTime(new Date(iso));
    const def = aircraftPagesFor("UA").find((d) => d.slug === slug) as AircraftPageDef;
    const item = aircraftTypeFaq(typeData(40), def, typeFactsFor("UA", slug), null, {
      targetNotes,
    }).find((f) => f.q.startsWith("When will every"));
    if (!item) throw new Error(`no target answer for ${slug}: nothing is tested`);
    return item.a;
  };

  test("the type page's answer: United's words, their source, then what is ours", () => {
    const words =
      "more than 880 aircraft with Starlink by the end of 2026, and the whole fleet by the end of 2027.";
    const before = targetAnswer("737-900", BEFORE_TURN);
    expect(before.endsWith(`${words} Source: @united on X.`)).toBe(true);

    const count =
      "The end of 2026 has passed: our count for the whole fleet stood at 802 on Dec 31, 2026, 78 short of United's more than 880.";
    const after = targetAnswer("737-900", AFTER_TURN, [count]);
    expect(after.endsWith(`${words} Source: @united on X. ${COUNT_NOTE} ${count}`)).toBe(true);
    // Each date of the fact once it is over, and neither before.
    expect(after).not.toContain(WHOLE_FLEET_NOTE);
    expect(targetAnswer("737-900", "2028-01-01T00:00:00Z")).toContain(
      `Source: @united on X. ${COUNT_NOTE} ${WHOLE_FLEET_NOTE}`
    );
  });

  test("a widebody page, whose target is its own: the same order, and its own note", () => {
    // "During 2026" is the release's "this year", which its own date prints.
    // Its "next summer" stays its own, beside the month United said it: the
    // release prints no 2027, so the citation check would refuse that year.
    const during = "expected to have Starlink during 2026.";
    const summer =
      "United said in June 2026 that it expected its entire widebody fleet to have it by the following summer.";
    const before = targetAnswer("777", BEFORE_TURN);
    expect(before).toContain(during);
    expect(before).toContain(`${summer} Source: `);
    expect(before).toMatch(/by the following summer\. Source: [^.]+\.$/);
    // Not our year in United's mouth. The answer may name 2027 elsewhere,
    // for a goal of its own; only the summer is the release's word.
    expect(before).not.toMatch(/summer (?:of )?2027/i);
    const after = targetAnswer("777", AFTER_TURN);
    expect(after).toMatch(/by the following summer\. Source: [^.]+\. We hold no statement/);
    expect(after.endsWith(WIDEBODY_NOTE)).toBe(true);
    // The summer of 2027 is read to its last day.
    const SUMMER = "We hold no statement from United that its whole widebody fleet has Starlink.";
    expect(targetAnswer("777", "2027-09-22T23:59:59Z")).not.toContain(SUMMER);
    expect(targetAnswer("777", "2027-09-23T00:00:00Z").endsWith(`${WIDEBODY_NOTE} ${SUMMER}`)).toBe(
      true
    );
  });

  test("the hub's United page and the status tool print each note at the turn, not before", async () => {
    const before = await text(at(BEFORE_TURN).app, "/airlines/united", hub);
    const after = await text(at(AFTER_TURN).app, "/airlines/united", hub);
    for (const note of [COUNT_NOTE, FLIGHTS_NOTE]) {
      expect(before).not.toContain(note);
      expect(after).toContain(note);
    }
    const ask = async (iso: string) => {
      const { factory } = at(iso);
      return toolText(
        await mcpDirect("ALL", factory, "tools/call", {
          name: "get_airline_starlink_status",
          arguments: { airline: "United" },
        })
      ).text;
    };
    const untold = await ask(BEFORE_TURN);
    const told = await ask(AFTER_TURN);
    for (const note of [COUNT_NOTE, FLIGHTS_NOTE]) {
      expect(untold).not.toContain(note);
      expect(told).toContain(`Our note: ${note}`);
    }
  });

  // The November 12 release names two dates. Each is typed, so the fact gains
  // each note on its own day: with the 2027 date cut, the fact would call the
  // end of 2027 the future for good, and nothing else here would notice.
  test("the daily-flights fact carries both its dates, and says each as it passes", () => {
    const daily = facts.find((f) => f.asOf === "2026-11-12" && /daily flights/.test(f.fact));
    if (!daily) throw new Error("United's November 12 fact is gone: nothing is tested");
    expect(daily.fact).toContain("by the end of 2026");
    expect(daily.fact).toContain("by the end of 2027");
    expect(daily.goals?.map((g) => g.by)).toEqual(["2026-12-31", "2027-12-31"]);
    expect(passedGoalNote(daily, Date.parse(BEFORE_TURN))).toBeNull();
    expect(passedGoalNote(daily, Date.parse(AFTER_TURN))).toBe(FLIGHTS_NOTE);
    expect(passedGoalNote(daily, Date.parse("2027-12-31T23:59:59Z"))).toBe(FLIGHTS_NOTE);
    expect(passedGoalNote(daily, Date.parse("2028-01-01T00:00:00Z"))).toBe(
      `${FLIGHTS_NOTE} ${WHOLE_FLEET_NOTE}`
    );
  });

  // The summary is typed text with no goal, so no note can follow it: its
  // own words have to be true at any clock. It prints as the hub page's lead
  // and in the status tool's answer.
  test("the summary dates United's plan and puts it in the past, at either side of the turn", async () => {
    const summary = united?.summary ?? "";
    expect(summary).toContain(united?.ownFigure?.words ?? "missing");
    expect(summary).toContain(
      "as of November 12, 2026; United then expected to have it on nearly 64% of daily flights by the end of 2026 and to complete installations by the end of 2027."
    );
    // No word that puts a date ahead of the reader.
    expect(summary).not.toMatch(AHEAD_WORDS);
    expect(summary).not.toMatch(JUDGED);
    const ask = async (iso: string) => {
      const { factory } = at(iso);
      return toolText(
        await mcpDirect("ALL", factory, "tools/call", {
          name: "get_airline_starlink_status",
          arguments: { airline: "United" },
        })
      ).text;
    };
    for (const iso of [BEFORE_TURN, AFTER_TURN, "2028-01-01T00:00:00Z"]) {
      const page = await text(at(iso).app, "/airlines/united", hub);
      expect(page, iso).toContain(summary);
      expect(page, iso).not.toContain("United expects nearly 64%");
      const told = await ask(iso);
      expect(told, iso).toContain(`Summary, as its page gives it: ${summary}`);
      expect(told, iso).not.toContain("United expects nearly 64%");
    }
  });

  // The live-TV plan was typed "early next year" and printed on /live-tv with
  // no date beside it.
  test("the live-TV plan names 2027, is dated on /live-tv, and gains the note when early 2027 is over", async () => {
    const tv = facts.find((f) => f.topic === "Live TV");
    if (!tv) throw new Error("United's live-TV fact is gone: nothing is tested");
    expect(tv.fact).toContain("with plans to reach 700 mainline planes in early 2027.");
    expect(tv.goals?.map((g) => g.by)).toEqual(["2027-04-30"]);
    const ua = SITES.united.canonicalHost;
    // The source is a link, so the sentence is read with its tags taken out.
    const liveTv = async (iso: string) =>
      (await text(at(iso).app, "/live-tv", ua)).replace(/<[^>]+>/g, "");
    const dated = `United's own figures, as of Sep 17, 2026: ${tv.fact} Source.`;
    for (const iso of [BEFORE_TURN, AFTER_TURN, "2027-04-30T23:59:59Z"]) {
      const page = await liveTv(iso);
      expect(page, iso).toContain(dated);
      // The page says the same words of DISH's season from March 2027, after
      // its own line; this fact's note is the one that follows its source.
      expect(page, iso).not.toContain(`${dated} ${DEFAULT_NOTE}`);
    }
    expect(await liveTv("2027-05-01T00:00:00Z")).toContain(`${dated} ${DEFAULT_NOTE}`);
    // The hub's United page: no other goal of United's is without words of
    // its own, so the default note there is this fact's.
    expect(await text(at("2027-04-30T23:59:59Z").app, "/airlines/united", hub)).not.toContain(
      DEFAULT_NOTE
    );
    expect(await text(at("2027-05-01T00:00:00Z").app, "/airlines/united", hub)).toContain(
      DEFAULT_NOTE
    );
  });

  test("no note calls a goal missed, and each is true of the entry", () => {
    const notes = facts.flatMap((f) => (f.goals ?? []).flatMap((g) => (g.since ? [g.since] : [])));
    expect(notes).toContain(COUNT_NOTE);
    for (const note of notes) {
      expect(note).toMatch(/^We hold no statement from United /);
      expect(note).not.toMatch(JUDGED);
    }
    // The notes say nothing is held from United on these dates. A United fact
    // dated after the first of them may be that statement: read the notes
    // again with it, reword what no longer holds, then move this day on.
    const READ_THROUGH = "2026-12-31";
    const later = facts.filter((f) => !f.superseded && factStamp(f).date > READ_THROUGH);
    expect(
      later.map((f) => f.fact),
      "a United fact dated after the notes were last read: check each `since` on United's goals against it"
    ).toEqual([]);
  });
});

// Typed words that named a time of 2027 or later as ahead, with nothing to
// say so once it passed. A summary and a page's own line carry no goal, so
// their words are dated and in the past tense, true at any clock; a fact
// carries a goal, so the note follows it from the day after.
describe("sentences that pass during 2027 and after", () => {
  const entry = (slug: string) => {
    const found = AIRLINE_FACTS.find((e) => e.slug === slug);
    if (!found) throw new Error(`${slug} is gone: nothing is tested`);
    return found;
  };
  const factOf = (slug: string, opens: string) => {
    const found = entry(slug).facts.find((f) => f.fact.startsWith(opens));
    if (!found) throw new Error(`${slug}'s "${opens}" is gone: nothing is tested`);
    return found;
  };

  test.each([
    [
      "cebu-pacific-indigo",
      "Frontier said on October 28, 2026 that its installs would start in the first quarter of 2027.",
    ],
    [
      "ana",
      "would progressively install SpaceX Starlink on its international and domestic Boeing 787s",
    ],
  ])(
    "%s: the summary dates the plan and puts it in the past, on the hub page at any clock",
    async (slug, words) => {
      const summary = entry(slug).summary;
      expect(summary).toContain(words);
      expect(summary).toMatch(/\bsaid on \w+ \d{1,2}, 20\d\d\b/);
      expect(summary).not.toMatch(AHEAD_WORDS);
      expect(summary).not.toMatch(JUDGED);
      for (const iso of [BEFORE_TURN, "2027-04-01T00:00:00Z", "2031-01-01T00:00:00Z"]) {
        expect(await text(at(iso).app, `/airlines/${slug}`, hub), iso).toContain(summary);
      }
    }
  );

  // British Airways printed no year, and "two years" from its day is our
  // arithmetic: the words stay its own, and the goal reads them from the day
  // they were said.
  test("British Airways' two years are read from March 19, 2026, and its words keep no year of ours", () => {
    const ba = factOf("iag", "British Airways says Starlink is available");
    expect(ba.fact).toContain("will have it within two years");
    expect(ba.fact).not.toMatch(/\b202[7-9]\b/);
    expect(ba.goals?.map((g) => g.by)).toEqual(["2028-03-19"]);
    expect(passedGoalNote(ba, Date.parse("2028-03-19T23:59:59Z"))).toBeNull();
    expect(passedGoalNote(ba, Date.parse("2028-03-20T00:00:00Z"))).toBe(DEFAULT_NOTE);
    const summary = entry("iag").summary;
    expect(summary).toContain("British Airways said on March 19, 2026 that");
    expect(summary).toContain("would have it within two years");
  });

  test("SWISS's plan is said as said then, and its 2029 is read to its last day", () => {
    const swiss = factOf("lufthansa", "SWISS's first Starlink aircraft");
    expect(swiss.fact).toContain("SWISS said then that it would soon equip");
    expect(swiss.fact).not.toMatch(/SWISS will|expects its/);
    expect(passedGoalNote(swiss, Date.parse("2029-12-31T23:59:59Z"))).toBeNull();
    expect(passedGoalNote(swiss, Date.parse("2030-01-01T00:00:00Z"))).toBe(DEFAULT_NOTE);
  });

  test("LATAM's aircraft were then to be equipped, not will be", () => {
    const latam = factOf("latam", "LATAM selected SES");
    expect(latam.fact).toContain("were then to be equipped with SES services");
    expect(latam.fact).not.toMatch(/\bwill\b/);
  });

  // DISH's season ran "through Super Bowl LXI in February 2027", which the
  // NFL plays on February 14, 2027, ending early February 15 by UTC. The
  // page's own line and its first answer are dated and in the past tense, and
  // from February 16, 2027 say that the date has passed; the answer's plain
  // "Yes" stops there, since no word of a later season is held.
  test("/live-tv: DISH's season is dated, and said as passed after Super Bowl LXI", async () => {
    const ua = SITES.united.canonicalHost;
    const said =
      "DISH and United said on September 17, 2026 that DISH would stream live TV, including football, to seatback screens on Starlink aircraft on domestic flights through Super Bowl LXI in February 2027.";
    const liveTv = async (iso: string) =>
      (await text(at(iso).app, "/live-tv", ua)).replace(/<[^>]+>/g, "");
    // The game's last quarter, Pacific evening, is past midnight UTC.
    for (const iso of [BEFORE_TURN, "2027-02-15T03:30:00Z", "2027-02-15T23:59:59Z"]) {
      const page = await liveTv(iso);
      expect(page, iso).toContain(said);
      expect(page, iso).not.toContain(`${said} ${DEFAULT_NOTE}`);
      expect(page, iso).toContain("Yes, if the aircraft is a United mainline jet");
      expect(page, iso).not.toMatch(/DISH streams/);
    }
    const after = await liveTv("2027-02-16T00:00:00Z");
    expect(after).toContain(`${said} ${DEFAULT_NOTE}`);
    expect(after).toContain(`through Super Bowl LXI in February 2027. ${DEFAULT_NOTE}`);
    expect(after).not.toContain("Yes, if the aircraft is a United mainline jet");
  });

  // The June 22, 2026 release says "by next summer" and prints no 2027.
  test("United's widebody summer is quoted as United's, on /timeline and home, with our year beside it", async () => {
    const ua = SITES.united.canonicalHost;
    const { app } = at(BEFORE_TURN);
    const timeline = await text(app, "/timeline", ua);
    expect(timeline).toContain(
      'The entire widebody fleet, by "next summer" in United\'s words of June 22, 2026.'
    );
    const home = (await text(app, "/", ua)).replace(/<[^>]+>/g, "");
    expect(home).toContain('the whole widebody fleet "by next summer", the summer of 2027.');
    expect(home).not.toContain("widebody fleet by summer 2027");
  });
});
