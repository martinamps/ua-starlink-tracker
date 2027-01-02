/**
 * Sentences about United and Alaska that a person typed, which a check on
 * December 29, 2026 found out of date or saying more than their source. Each
 * test holds the mended words, or that the old ones are gone.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AIRCRAFT_PAGES,
  aircraftTypeFaq,
  typeFactsFor,
  typeTargetFact,
} from "../src/airlines/aircraft-pages";
import { allFaqEntries, getContent } from "../src/airlines/content";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { ROLLOUT_TIMELINES, factsForCode } from "../src/airlines/rollout-facts";
import { announcedFaq, announcedType, conversionsFor } from "../src/airlines/type-conversions";
import { liveTvFaq } from "../src/components/live-tv-page";
import { getAircraftTypePageData } from "../src/database/database";
import { publishedTargets } from "../src/outlook/published";
import { createApp } from "../src/server/app";
import {
  AIRCRAFT_SPECS,
  type AircraftSpec,
  SEATBACK_LIVE_TV_COPY,
  aircraftSpecFor,
  firstFlight,
} from "../src/utils/aircraft-specs";
import { addFleet, bodyOf, makeSyntheticDb, openSnapshot, readableText } from "./helpers";

const DEC_29 = Date.parse("2026-12-29T12:00:00Z");
const current = (code: string) => (factsForCode(code)?.facts ?? []).filter((f) => !f.superseded);

const faqAnswer = (code: "UA" | "HA", q: string): string => {
  const entry = allFaqEntries(getContent(AIRLINES[code])).find((e) => e.q.includes(q));
  if (!entry) throw new Error(`no question "${q}"`);
  return readableText(
    renderToStaticMarkup(entry.a({ starlinkCount: 0, totalCount: 0 } as never) as never)
  );
};

describe("United's live TV", () => {
  test("the channels are the October 9 release's ten, TBS among them", () => {
    const [football] = liveTvFaq(DEC_29);
    expect(football.a).toContain("October 9, 2026");
    expect(football.a).toContain("TBS");
    expect(football.a).not.toContain("nine");
  });

  test("no answer calls a mainline jet with Starlink enough", () => {
    const how = liveTvFaq(DEC_29).find((f) => f.q.startsWith("How do I know"));
    expect(how?.a).toContain("likely or possible, by aircraft type");
    expect(how?.a).toContain("domestic flights");
    expect(how?.a).toContain("Live and Let's Fly reported on November 5, 2026");
    for (const tier of ["likely", "possible"] as const)
      expect(SEATBACK_LIVE_TV_COPY[tier]).toContain("on domestic flights");
  });

  test("the flights a day are the newest release's", () => {
    const tv = current("UA").filter((f) => f.topic === "Live TV");
    expect(tv.map((f) => f.asOf)).toContain("2026-10-09");
    expect(tv.some((f) => f.fact.includes("about 900 flights a day"))).toBe(true);
    expect(tv.some((f) => f.fact.includes("700 flights"))).toBe(false);
  });
});

describe("the pages themselves", () => {
  test("the live TV page gives the flights a day and links what it names", async () => {
    const app = createApp(openSnapshot());
    const { status, text } = await bodyOf(app, "/live-tv", SITES.united.canonicalHost);
    expect(status).toBe(200);
    expect(text).toContain("runs on about 900 flights a day");
    expect(text).toContain("302903749.html");
    // The report on dark screens says nothing of DISH: it is linked where the
    // page speaks of cabins with no working screen, not among DISH's sources.
    const report = text.indexOf(
      "https://liveandletsfly.com/united-airlines-seatback-screens-dark-starlink/"
    );
    expect(report).toBeGreaterThan(text.indexOf("some cabins have no working screen"));
  });

  test("the CRJ200 page lists no fleet-wide date, and other types keep it", async () => {
    const db = makeSyntheticDb();
    for (const n of [1, 2, 3, 4, 5, 6]) {
      addFleet(db, `N46${n}SW`, "negative", {
        aircraftType: "Mitsubishi CRJ-200",
        verifiedWifi: "None",
      });
      addFleet(db, `N1${n}777`, "negative", {
        aircraftType: "Boeing 777-222",
        verifiedWifi: "Panasonic",
      });
    }
    const app = createApp(db);
    const page = async (p: string) => (await bodyOf(app, p, SITES.united.canonicalHost)).text;
    const crj = await page("/fleet/crj-200");
    expect(crj).toContain("SkyWest, which flies them, expects to convert about 50 by 2028");
    expect(crj).not.toContain("whole fleet by the end of 2027");
    expect(await page("/fleet/777")).toContain("by the end of 2027");
  });
});

describe("United's CRJ450 and the CRJ200s it is made from", () => {
  const [conv] = conversionsFor("UA");

  test("the first flight is told as flown, with who reported it", () => {
    const faq = announcedFaq(announcedType(conv, "United", "united.com", []));
    const when = faq.find((f) => f.q === "When did the CRJ450 start flying?");
    expect(when?.a).toContain("Its first flight was on Dec 18, 2026");
    expect(when?.a).toContain("TravelHost reported on Dec 23, 2026");
    expect(current("UA").some((f) => f.fact.includes("would make its first flight"))).toBe(false);
  });

  test("the CRJ200 page gives the reported count and no date of its own", () => {
    const def = AIRCRAFT_PAGES.UA?.find((d) => d.slug === "crj-200");
    if (!def) throw new Error("no CRJ200 page");
    const db = makeSyntheticDb();
    for (const n of [1, 2, 3, 4, 5, 6])
      addFleet(db, `N46${n}SW`, "negative", {
        aircraftType: "Mitsubishi CRJ-200",
        verifiedWifi: "None",
      });
    const data = getAircraftTypePageData(db, "UA", "crj-200");
    if (!data) throw new Error("no CRJ200 data");
    const facts = typeFactsFor("UA", "crj-200");
    const faq = aircraftTypeFaq(data, def, facts, null);
    const will = faq.find((f) => f.q === "Will United's CRJ200s get Starlink?");
    expect(will?.a).toContain("about 50 by 2028, TravelHost reported on Dec 23, 2026");
    expect(will?.a).not.toContain("gives no count");
    expect(faq.some((f) => f.q.startsWith("When will every"))).toBe(false);
    expect(typeTargetFact("UA", def, facts)).toBeNull();
    expect(publishedTargets("UA", "CRJ-200")).toEqual([]);
    // A type that is not rebuilt keeps its date.
    expect(publishedTargets("UA", "B737-800")).not.toEqual([]);
  });
});

describe("United's other statements", () => {
  test("UA14 was the first widebody customer flight, not the first install", () => {
    const a = faqAnswer("UA", "international flights");
    expect(a).toContain("The first widebody customer flight with it was UA14");
    expect(a).not.toContain("installs began");
  });

  test("nothing is promised of tiers or data caps", () => {
    expect(faqAnswer("UA", "Is United Starlink Wi-Fi free?")).not.toMatch(/tiers|caps/);
  });

  test("the timeline reaches the first CRJ450 flight", () => {
    const dates = ROLLOUT_TIMELINES.UA?.milestones.map((m) => m.date) ?? [];
    expect(dates).toContain("2026-12-16");
    expect(dates).toContain("2026-12-18");
    expect(dates).toEqual([...dates].sort());
  });
});

describe("Alaska and Hawaiian", () => {
  test("no note since a goal reads a chart older than the entry's newest", () => {
    for (const code of ["AS", "HA"]) {
      const notes = current(code).flatMap((f) => (f.goals ?? []).map((g) => g.since ?? ""));
      const cited = notes.filter((n) => n.includes("tracker of"));
      expect(cited.length, code).toBeGreaterThan(0);
      for (const n of cited) expect(n, code).toContain("tracker of December 1, 2026");
    }
  });

  test("the 787s have moved, and the 717s' replacement is told", () => {
    expect(faqAnswer("HA", "787 Dreamliners")).toContain("now fly for Alaska Airlines");
    const inter = faqAnswer("HA", "interisland flights");
    expect(inter).toContain("737-800s with Starlink will replace them");
    expect(inter).not.toContain("no plan");
  });
});

describe("spec cards", () => {
  test("Alaska's cards give Alaska's seats, and the hub's keep the shared ones", () => {
    expect(aircraftSpecFor("B737-MAX9", "AS")?.seats).toBe(178);
    expect(aircraftSpecFor("A321", "HA")?.seats).toBe(189);
    for (const airline of ["UA", null])
      expect(aircraftSpecFor("B737-MAX9", airline)).toBe(AIRCRAFT_SPECS["B737-MAX9"]);
    expect(aircraftSpecFor("no such family", "AS")).toBeNull();
  });

  test("a card speaks of the versions flown: Alaska's 787-9 and 737-900ER, Hawaiian's A330-200", () => {
    const dreamliner = aircraftSpecFor("B787", "AS");
    expect(dreamliner?.length_ft).toBe(206.1);
    expect(firstFlight(dreamliner as AircraftSpec)).toBe("2013 (787-9)");
    expect(firstFlight(aircraftSpecFor("B737-900", "AS") as AircraftSpec)).toBe("2006 (900ER)");
    // United flies all three lengths.
    expect(aircraftSpecFor("B787", "UA")?.length_ft).toBe("186.1–224.1");
    for (const airline of ["AS", "HA", null]) {
      const a330 = aircraftSpecFor("A330", airline) as AircraftSpec;
      expect(firstFlight(a330)).toBe("1997 (A330-200)");
      expect(a330.engines).toBe("2× RR Trent 700");
    }
    expect(firstFlight(AIRCRAFT_SPECS.A319)).toBe("1995");
  });

  test("Alaska's /fleet prints them", async () => {
    const app = createApp(openSnapshot());
    const { status, text } = await bodyOf(app, "/fleet", SITES.alaska.canonicalHost);
    expect(status).toBe(200);
    expect(text).toMatch(/id="spec-b737-max9-rows"[\s\S]{0,120}Seats[\s\S]{0,80}>178</);
  });
});
