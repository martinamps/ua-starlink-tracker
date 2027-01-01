/**
 * A lookup for an airline the hub doesn't answer by flight carries the dated
 * fact it holds, by added keys and added sentences only, and never a verdict.
 * An old Hawaiian HA number is told to use the AS number.
 */
import { describe, expect, test } from "bun:test";
import { designatorFlight } from "../src/airlines/flight-input";
import { hubDesignators, hubFlightSpelling } from "../src/airlines/flight-number";
import { CARD_AIRLINE_ICAO } from "../src/airlines/icao-designators";
import { AIRLINES, enabledAirlines, hubLookupAirlines } from "../src/airlines/registry";
import { AIRLINE_FACTS, contentOnlyFacts } from "../src/airlines/rollout-facts";
import {
  RETIRED_CODE_NOTES,
  retiredCodeNote,
  untrackedAirlineInfo,
} from "../src/airlines/untracked-airline";
import { airlineInfoHtml, numberNoteHtml } from "../src/client/flight-search";
import { normalizeCarrierPrefix } from "../src/observability";
import { createApp } from "../src/server/app";
import { bodyOf, elementAttrs, mcpTool, openSnapshot } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const UA = "unitedstarlinktracker.com";
const DATE = "2026-09-20";
const app = createApp(openSnapshot());

// An airline the hub's lookup answers itself (Aer Lingus, by route) still has
// its fact for the surfaces that don't, but is no example of a refusal.
const lookupCodes = new Set(hubLookupAirlines().map((a) => a.iata));
// Virgin Australia answers no number from its facts (qatar-operated.ts).
const answered = contentOnlyFacts().filter((e) => e.flightFacts !== false);
const negatives = answered.filter((e) => e.status === "not_starlink");
const announced = answered.filter((e) => e.status === "announced");
const flying = answered.filter(
  (e) => e.status !== "announced" && e.status !== "not_starlink" && !lookupCodes.has(e.iata)
);

const api = async (host: string, path: string, fn: string) => {
  const { status, text } = await bodyOf(app, `${path}?flight_number=${fn}&date=${DATE}`, host);
  return { status, body: JSON.parse(text) as Record<string, unknown> };
};

describe("untrackedAirlineInfo", () => {
  test("the roster holds each kind of airline this covers", () => {
    expect(flying.length).toBeGreaterThan(0);
    expect(announced.length).toBeGreaterThan(0);
    expect(negatives.length).toBeGreaterThan(0);
  });

  test.each(answered.map((e) => [e.iata, e] as const))(
    "%s: the newest current fact, dated and sourced, linked to its hub page",
    (iata, entry) => {
      const info = untrackedAirlineInfo(`${iata}12`);
      if (!info) throw new Error(`no info for ${iata}`);
      const current = entry.facts.filter((f) => !f.superseded && !f.sideNote);
      const own = current.filter((f) => !f.brands || f.brands.includes(iata));
      const fact = current.find((f) => f.fact === info.fact);
      if (!fact) throw new Error(`${iata}: the fact printed is not a current fact of the entry`);
      const stamp = fact.asOf ?? fact.accessed;
      expect(own.length > 0 ? own : current).toContain(fact);
      for (const f of own.length > 0 ? own : current) {
        expect((f.asOf ?? f.accessed ?? "") <= (stamp ?? "")).toBe(true);
      }
      expect([info.as_of, info.checked].filter(Boolean)).toEqual([stamp as string]);
      expect(Boolean(info.as_of)).toBe(Boolean(fact.asOf));
      expect(info.source.url).toBe(fact.source.url);
      expect(info.source.label).toBe(fact.source.label);
      expect(info.page).toBe(`https://${HUB}/airlines/${entry.slug}`);
      expect(info.flying).toBe(entry.status !== "announced" && entry.status !== "not_starlink");
      for (const part of [info.lead, info.dated, info.fact, info.caveat, info.page]) {
        expect(info.summary).toContain(part);
      }
      expect(info.summary).toContain(info.source.url);
    }
  );

  test("a side note, however new, never leads an answer", () => {
    const newerNotes = answered.filter((e) => {
      const day = (f: (typeof e.facts)[number]) => f.asOf ?? f.accessed ?? "";
      const answer = untrackedAirlineInfo(`${e.iata}12`);
      const stamp = answer?.as_of ?? answer?.checked ?? "";
      return e.facts.some((f) => f.sideNote && day(f) > stamp);
    });
    // British Airways' list of countries and JSX's plan for a second carrier.
    expect(newerNotes.map((e) => e.iata)).toEqual(expect.arrayContaining(["BA", "XE"]));
    for (const e of answered) {
      const said = untrackedAirlineInfo(`${e.iata}12`)?.fact;
      expect(e.facts.find((f) => f.fact === said)?.sideNote, e.slug).toBeUndefined();
    }
  });

  // A flight number alone doesn't say which type flies it. Reading a type page
  // again after the help page would put that page first.
  test("a WestJet flight is never answered with the page of one aircraft type", () => {
    const TYPE_PAGE = "https://www.westjet.com/en-ca/aircraft/";
    const westjet = AIRLINE_FACTS.find((e) => e.slug === "westjet");
    expect(westjet?.facts.some((f) => f.source.url.startsWith(TYPE_PAGE))).toBe(true);
    expect(untrackedAirlineInfo("WS12")?.source.url).not.toStartWith(TYPE_PAGE);
  });

  // An answer prints the entry's summary and one fact, so a case in either
  // would reach someone who asked about one flight's Wi-Fi.
  test("an airline's court case is on its own page, and in no answer about a flight", async () => {
    const CASE = /chapter 11|bankrupt|insolven|creditor|\bcourts?\b/i;
    for (const e of answered) {
      for (const code of new Set([e.iata, ...e.facts.flatMap((f) => f.brands ?? [])])) {
        const info = untrackedAirlineInfo(`${code}12`);
        expect(info?.summary ?? "", `${e.slug} ${code}`).not.toMatch(CASE);
      }
    }
    const { text: page } = await bodyOf(app, `/check-flight/BT422/${DATE}`, HUB);
    const { body } = await api(HUB, "/api/check-any-flight", "BT422");
    const mcp = await mcpTool(app, HUB, "check_flight", { flight_number: "BT422", date: DATE });
    for (const said of [page, JSON.stringify(body), mcp.text]) {
      expect(said).toContain("airBaltic was the first European airline to launch Starlink");
      expect(said).not.toMatch(CASE);
    }
    const { text: own } = await bodyOf(app, "/airlines/airbaltic", HUB);
    expect(own).toMatch(/Chapter 11/);
    expect(own).toContain("flights would continue as scheduled");
  });

  test("a group entry answers a flight with its own brand's newest fact", () => {
    const group = AIRLINE_FACTS.find((e) => e.slug === "cebu-pacific-indigo");
    const info = untrackedAirlineInfo("5J100");
    const newestOfGroup = group?.facts
      .filter((f) => !f.superseded && f.asOf)
      .reduce((a, b) => ((b.asOf as string) > (a.asOf as string) ? b : a));
    // The group's newest word is Frontier's, which a Cebu Pacific flight must not quote.
    expect(newestOfGroup?.fact).not.toContain("Cebu Pacific");
    expect(info?.fact).toContain("Cebu Pacific");
    expect(info?.source.url).toContain("cebu-pacific");
    expect(info?.source.second_hand).toBeUndefined();
  });

  const brandCodes = AIRLINE_FACTS.flatMap((e) =>
    Object.entries(e.brandCodes ?? {}).map(([code, brand]) => [code, brand, e] as const)
  );

  test("each group brand answers under its own code with its own newest fact, or not at all", () => {
    expect(brandCodes.map(([code]) => code)).toEqual(
      expect.arrayContaining(["F9", "LX", "OS", "SN", "OZ", "VY", "EW", "AZ", "VL", "LL"])
    );
    for (const [code, brand, entry] of brandCodes) {
      const pool = entry.facts.filter(
        (f) => !f.superseded && !f.sideNote && (!f.brands || f.brands.includes(code))
      );
      const info = untrackedAirlineInfo(`${code}12`);
      if (pool.length === 0) {
        expect(info, `${code}: no fact of its own, yet answered`).toBeNull();
        continue;
      }
      if (!info) throw new Error(`no info for ${code}`);
      const fact = pool.find((f) => f.fact === info.fact);
      if (!fact) throw new Error(`${code}: printed a fact that speaks for another brand`);
      for (const f of pool) {
        expect((f.asOf ?? f.accessed ?? "") <= (fact.asOf ?? fact.accessed ?? ""), code).toBe(true);
      }
      expect(info.airline).toBe(brand.name);
      expect(info.iata).toBe(code);
      expect(info.status).toBe(brand.standing?.status ?? entry.status);
      expect(info.page).toBe(`https://${HUB}/airlines/${entry.slug}`);
      expect(info.summary).toContain(info.fact);
    }
  });

  test("a brand's own code quotes that brand, not the group's newest word", () => {
    const quotes: Record<string, string> = {
      F9: "Frontier",
      LX: "SWISS",
      OS: "Austrian Airlines",
      SN: "Brussels Airlines",
      OZ: "Asiana Airlines became part of Korean Air",
      VY: "Vueling",
    };
    for (const [code, words] of Object.entries(quotes)) {
      expect(untrackedAirlineInfo(`${code}100`)?.fact, code).toContain(words);
    }
    // The merger is Asiana's news: a Korean Air number still answers with how
    // far its own fitting is, and its lead has the last exact count.
    expect(untrackedAirlineInfo("OZ100")?.source.url).toContain("news.koreanair.com");
    expect(untrackedAirlineInfo("KE100")?.fact).toContain("due to get Starlink");
    expect(untrackedAirlineInfo("KE100")?.lead).toContain("25 at Asiana Airlines");
    // Lufthansa's own code still answers with its newest word.
    expect(untrackedAirlineInfo("LH100")?.fact).toContain(
      "Lufthansa Group said on December 17, 2026"
    );
  });

  test("a brand nothing reports flying reads as a dated not yet", () => {
    const info = untrackedAirlineInfo("VY100");
    expect(info?.flying).toBe(false);
    expect(info?.lead).toBe(
      "Not yet: Starlink is announced for Vueling, and we hold no report of an aircraft flying with it"
    );
    // IAG's deal is the one word held for Vueling: the plan is its group's.
    expect(info?.caveat).toBe("This is its group's plan, not a check of this flight.");
    // An airline with its own announcement keeps the plan as its own.
    expect(untrackedAirlineInfo("U2100")?.caveat).toBe(
      "This is the airline's plan, not a check of this flight."
    );
  });

  test("a brand its group only names gets the group's dated words about it, as a not yet", () => {
    // Each of these is answered by the newest release of its group that names
    // it, not by the group's newest news about another airline.
    const named: Record<string, [string, string]> = {
      AZ: ["ITA Airways", "starlink-takes-off-on-long-haul-flights"],
      WK: ["Edelweiss", "starlink-takes-off-on-long-haul-flights"],
      "4Y": ["Discover Airlines", "starlink-takes-off-on-long-haul-flights"],
      EN: ["Air Dolomiti", "lufthansa-group-launches-free-high-speed-internet"],
      VL: ["Lufthansa City Airlines", "lufthansa-takes-off-with-starlink"],
      LL: ["LEVEL", "headforpoints.com"],
    };
    for (const [code, [name, source]] of Object.entries(named)) {
      const info = untrackedAirlineInfo(`${code}100`);
      if (!info) throw new Error(`no info for ${code}`);
      expect(info.airline, code).toBe(name);
      expect(info.fact, code).toContain(name);
      expect(info.source.url, code).toContain(source);
      expect(info.status, code).toBe("announced");
      expect(info.flying, code).toBe(false);
      expect(info.lead, code).toBe(
        `Not yet: Starlink is announced for ${name}, and we hold no report of an aircraft flying with it`
      );
      expect(info.caveat, code).toBe("This is its group's plan, not a check of this flight.");
      // No tail, flight number or count that belongs to a sister airline.
      expect(info.fact, code).not.toMatch(/D-A[A-Z]{3}|OE-|HB-|OO-|\b[A-Z]{2}\d{3,4}\b/);
    }
    // A brand with dated words of its own answers with them, as its own plan.
    for (const [code, name, words] of [
      ["W6", "Wizz Air", "February 2027"],
      ["Y4", "Volaris", "earnings call"],
      ["JA", "JetSMART", "to begin in 2027"],
      ["EW", "Eurowings", "the end of 2027"],
    ]) {
      const info = untrackedAirlineInfo(`${code}100`);
      expect(info?.airline, code).toBe(name);
      expect(info?.fact, code).toContain(name);
      expect(info?.fact, code).toContain(words);
      expect(info?.lead, code).toStartWith("Not yet");
      expect(info?.caveat, code).toBe("This is the airline's plan, not a check of this flight.");
    }
    // The group's own code and its flying brands answer as before.
    expect(untrackedAirlineInfo("LH100")?.fact).toContain(
      "Lufthansa Group said on December 17, 2026"
    );
    expect(untrackedAirlineInfo("VY100")?.fact).toContain("Vueling");
    expect(untrackedAirlineInfo("F9100")?.fact).toContain("earnings call");
    expect(untrackedAirlineInfo("5J100")?.fact).toContain("Cebu Pacific will be");
  });

  test("a brand code is no other entry's code and no airline answered by flight", () => {
    const entryCodes = new Set(AIRLINE_FACTS.map((e) => e.iata));
    for (const [code, , entry] of brandCodes) {
      expect(entryCodes.has(code), `${entry.slug}: ${code}`).toBe(false);
      expect(lookupCodes.has(code), `${entry.slug}: ${code}`).toBe(false);
      expect(code).toMatch(/^([A-Z][A-Z0-9]|\d[A-Z])$/);
    }
    expect(new Set(brandCodes.map(([code]) => code)).size).toBe(brandCodes.length);
  });

  test("a brand tag names a code the group's entry answers or a brand it lists", () => {
    for (const e of AIRLINE_FACTS) {
      for (const f of e.facts) {
        for (const code of f.brands ?? []) {
          expect(code, e.slug).toMatch(/^([A-Z][A-Z0-9]|\d[A-Z])$/);
          expect(e.aliases?.length ?? 0, `${e.slug}: brands on one brand`).toBeGreaterThan(0);
          expect([e.iata, ...Object.keys(e.brandCodes ?? {})], e.slug).toContain(code);
        }
      }
    }
  });

  test("an airline with nothing flying reads as a dated not yet", () => {
    for (const e of announced) {
      const info = untrackedAirlineInfo(`${e.iata}12`);
      expect(info?.lead.startsWith("Not yet")).toBe(true);
      expect(info?.dated).toMatch(/^(As of|Checked) /);
    }
    for (const e of flying) {
      expect(untrackedAirlineInfo(`${e.iata}12`)?.lead.startsWith("Not yet")).toBe(false);
    }
  });

  // flydubai speaks of passengers on equipped aircraft and says no more: the
  // answer has to say whose word it is and that no count or aircraft is given.
  test("a flydubai flight gets flydubai's own words, and no yes for the flight", () => {
    const info = untrackedAirlineInfo("FZ12");
    expect(info?.flying).toBe(true);
    expect(info?.lead).toContain("flydubai said on");
    expect(info?.lead).toContain("named no aircraft and gave no count");
    expect(info?.summary).not.toMatch(/Not yet|the airline's plan|no report of an aircraft/);
    expect(info?.caveat).toContain("not an answer for this flight");
  });

  // "We hold no report of an aircraft flying with it" would be false beside a
  // dated fact on the same page about a trial aircraft flying Starlink.
  test("an announced airline with a trial fact bounds its no-report clause by it", () => {
    const withTrial = announced.filter((e) => e.facts.some((f) => /\btrial\b/i.test(f.fact)));
    expect(withTrial.map((e) => e.slug)).toContain("air-new-zealand");
    for (const e of announced) {
      const lead = untrackedAirlineInfo(`${e.iata}12`)?.lead ?? "";
      if (withTrial.includes(e)) {
        expect(e.trialAside).toBeTruthy();
        expect(lead.endsWith(`flying with it ${e.trialAside}`)).toBe(true);
      } else {
        expect(lead.endsWith("flying with it")).toBe(true);
      }
    }
  });

  // The newest fact alone can be a side note: one airport's Wi-Fi listing
  // says nothing of a long-haul flight. The entry's summary is the one text
  // written to say where Starlink stands across the airline's fleet.
  test("a flying airline's answer opens with where it stands, before its newest fact", () => {
    const own = answered.filter((e) => e.status !== "announced" && e.status !== "not_starlink");
    expect(own.length).toBeGreaterThan(0);
    for (const e of own) {
      const info = untrackedAirlineInfo(`${e.iata}12`);
      if (!info) throw new Error(`no info for ${e.iata}`);
      const stands = e.summary.replace(/\.$/, "");
      expect(info.lead, e.slug).toBe(`What we know about ${info.airline}: ${stands}`);
      expect(info.summary.startsWith(`${info.lead}. ${info.dated}: `), e.slug).toBe(true);
      expect(info.summary.indexOf(stands), e.slug).toBeLessThan(info.summary.indexOf(info.fact));
      expect(`${info.lead}.`, e.slug).not.toMatch(/[.!?]\.$/);
    }
  });

  // The lead joins the airline's name to the summary with a colon, so a
  // summary holding one would open the answer with two.
  test("a flying airline's summary holds no colon, so its lead holds exactly one", () => {
    const own = answered.filter((e) => e.status !== "announced" && e.status !== "not_starlink");
    expect(own.length).toBeGreaterThan(0);
    for (const e of own) {
      expect(e.summary, e.slug).not.toContain(":");
      const lead = untrackedAirlineInfo(`${e.iata}12`)?.lead ?? "";
      expect(lead.split(":").length, e.slug).toBe(2);
    }
  });

  test("a brand under its own code keeps the bare lead: the entry's summary is the group's", () => {
    const flyingBrands = brandCodes.filter(
      ([, brand, e]) => (brand.standing?.status ?? e.status) === "installing"
    );
    expect(flyingBrands.length).toBeGreaterThan(0);
    for (const [code, brand] of flyingBrands) {
      const info = untrackedAirlineInfo(`${code}12`);
      if (info) expect(info.lead, code).toBe(`What we know about ${brand.name}`);
    }
  });

  test("the other standings' leads carry no summary, and no answer gains or loses a key", () => {
    const keys = (iata: string) =>
      Object.keys(untrackedAirlineInfo(`${iata}12`) ?? {}).filter(
        // date_passed is added only once a goal the fact names is over.
        (k) => !["as_of", "checked", "how_to_check", "date_passed"].includes(k)
      );
    const expected = [
      "airline",
      "iata",
      "status",
      "status_label",
      "flying",
      "lead",
      "dated",
      "fact",
      "source",
      "caveat",
      "page",
      "summary",
    ];
    for (const e of answered) {
      expect(keys(e.iata), e.slug).toEqual(expected);
      if (e.status === "announced" || e.status === "not_starlink") {
        expect(untrackedAirlineInfo(`${e.iata}12`)?.lead, e.slug).not.toContain(
          e.summary.replace(/\.$/, "")
        );
      }
    }
  });

  test("it never states a verdict", () => {
    for (const e of answered) {
      const info = untrackedAirlineInfo(`${e.iata}12`) as unknown as Record<string, unknown>;
      for (const key of ["hasStarlink", "probability", "confidence", "flights"]) {
        expect(info).not.toHaveProperty(key);
      }
    }
  });

  test("an airline with no Starlink programme is worded as its choice or as silence, never a no for the flight", () => {
    expect(new Set(negatives.map((e) => e.negative))).toEqual(new Set(["chose", "unannounced"]));
    for (const e of negatives) {
      const info = untrackedAirlineInfo(`${e.iata}12`);
      if (!info) throw new Error(`no info for ${e.iata}`);
      expect(info.status).toBe("not_starlink");
      expect(info.flying).toBe(false);
      expect(info.caveat).toContain("not a check of this flight");
      if (e.negative === "chose") {
        // The lead names the system the status label names, whatever the
        // newest fact is about.
        const system = e.statusLabel.replace(/^Chose /, "");
        expect(e.statusLabel).toStartWith("Chose ");
        expect(info.lead).toEndWith(`has no Starlink programme: it chose ${system}`);
      } else {
        // Silence is an absence of evidence: it is never worded as a no.
        expect(info.lead).toStartWith("We have found no Starlink deal announced");
        expect(info.lead).not.toMatch(/has no Starlink/);
        expect(info.caveat).toContain("not proof");
      }
    }
  });

  test("a chosen system stays named when the newest fact is about Wi-Fi in general", () => {
    // Delta's newest fact is a note on free Wi-Fi that names neither Amazon
    // Leo nor Starlink; the answer still says what Delta chose.
    const info = untrackedAirlineInfo("DL100");
    if (!info) throw new Error("no info for DL");
    expect(info.lead).toBe("Delta has no Starlink programme: it chose Amazon Leo");
    expect(info.summary).toContain("it chose Amazon Leo.");
    expect(info.summary).not.toMatch(/Starlink (?!programme)/);
  });

  test("the asked-about airlines answer a flight with their own dated words", () => {
    const leads: Record<string, RegExp> = {
      CX: /^We have found no Starlink deal announced by Cathay Pacific/,
      QF: /^We have found no Starlink deal announced by Qantas/,
      JQ: /^Jetstar has no Starlink programme: it chose Viasat/,
      CI: /^We have found no Starlink deal announced by China Airlines/,
      MH: /^We have found no Starlink deal announced by Malaysia Airlines/,
    };
    for (const [iata, lead] of Object.entries(leads)) {
      const info = untrackedAirlineInfo(`${iata}100`);
      if (!info) throw new Error(`no info for ${iata}`);
      expect(info.lead).toMatch(lead);
      const entry = AIRLINE_FACTS.find((e) => e.iata === iata);
      expect(entry?.facts.map((f) => f.source.url)).toContain(info.source.url);
    }
  });

  test("the second batch answers a flight with each airline's own words", () => {
    const leads: Record<string, RegExp> = {
      AY: /^We have found no Starlink deal announced by Finnair/,
      TP: /^We have found no Starlink deal announced by TAP Air Portugal/,
      LO: /^LOT Polish Airlines has no Starlink programme: it chose Viasat Amara/,
      ET: /^We have found no Starlink deal announced by Ethiopian Airlines/,
      VN: /^We have found no Starlink deal announced by Vietnam Airlines/,
    };
    for (const [iata, lead] of Object.entries(leads)) {
      const info = untrackedAirlineInfo(`${iata}100`);
      if (!info) throw new Error(`no info for ${iata}`);
      expect(info.lead).toMatch(lead);
      const entry = AIRLINE_FACTS.find((e) => e.iata === iata);
      expect(entry?.facts.map((f) => f.source.url)).toContain(info.source.url);
    }
  });

  test("a silence answer never denies an announcement its own fact quotes", () => {
    // An airline can name Starlink (say, as one bidder in a tender) without
    // announcing a deal. The lead and caveat speak of a deal, so the answer
    // can quote such a fact and still read as one claim.
    for (const e of negatives.filter((x) => x.negative === "unannounced")) {
      const info = untrackedAirlineInfo(`${e.iata}12`);
      if (!info) throw new Error(`no info for ${e.iata}`);
      for (const text of [info.lead, info.caveat, info.summary]) {
        expect(text).not.toMatch(/no (Starlink )?announcement/i);
      }
      if (/Starlink/.test(info.fact)) {
        expect(info.lead).toMatch(/no Starlink deal/);
      }
    }
  });

  test("airlines answered by flight and non-numbers get nothing", () => {
    for (const e of AIRLINE_FACTS.filter((x) => x.trackedCode)) {
      expect(untrackedAirlineInfo(`${e.iata}12`)).toBeNull();
    }
    for (const junk of [
      "",
      "hello",
      "1736",
      "ZZ12",
      "XYZ123",
      "UAE12345",
      "EK",
      "EK12345",
      "EK12A",
    ]) {
      expect(untrackedAirlineInfo(junk)).toBeNull();
    }
  });

  test("typed spellings resolve like the lookup does", () => {
    const [e] = flying;
    const want = untrackedAirlineInfo(`${e.iata}12`);
    expect(untrackedAirlineInfo(` ${e.iata.toLowerCase()} 12 `)).toEqual(want);
    expect(untrackedAirlineInfo(`${e.iata}-12`)).toEqual(want);
  });

  test("an airline's own way to check names its page and the day it was read", () => {
    const withOwn = answered
      .map((e) => untrackedAirlineInfo(`${e.iata}12`))
      .filter((i) => i?.how_to_check);
    expect(withOwn.length).toBeGreaterThan(0);
    for (const info of withOwn) {
      const how = info?.how_to_check;
      expect(how?.source.url).toMatch(/^https:\/\//);
      expect(how?.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(info?.summary).toContain(how?.text as string);
      expect(info?.summary).toContain(how?.source.url as string);
    }
  });
});

// No airline uses this code: the refusal with nothing to add.
const NO_ENTRY = "ZZ";

describe("hub REST answers", () => {
  const [known] = flying;

  test.each([
    ["/api/check-any-flight", 200],
    ["/api/check-flight", 404],
  ] as const)("%s keeps its error and status, and adds airline_info", async (path, status) => {
    const plain = await api(HUB, path, `${NO_ENTRY}100`);
    const withFact = await api(HUB, path, `${known.iata}100`);
    expect(plain.status).toBe(status);
    expect(withFact.status).toBe(status);
    expect(Object.keys(plain.body)).toEqual(["error"]);
    expect(Object.keys(withFact.body)).toEqual(["error", "airline_info"]);
    expect(withFact.body.error).toBe(plain.body.error as string);
    expect(withFact.body.airline_info).toEqual(untrackedAirlineInfo(`${known.iata}100`));
  });

  test("an airline with no entry stays a bare error", async () => {
    expect(Object.keys((await api(HUB, "/api/check-any-flight", "ZZ100")).body)).toEqual(["error"]);
  });

  test("a single-airline host names no other airline's programme", async () => {
    const r = await api(UA, "/api/check-flight", `${known.iata}100`);
    expect(r.status).toBe(404);
    expect(Object.keys(r.body)).toEqual(["error"]);
  });
});

describe("a group brand's code on every surface", () => {
  test("the hub's REST answer adds the brand's fact behind the unchanged error", async () => {
    for (const path of ["/api/check-any-flight", "/api/check-flight"]) {
      const plain = await api(HUB, path, `${NO_ENTRY}100`);
      const brand = await api(HUB, path, "SN100");
      expect(brand.status).toBe(plain.status);
      expect(Object.keys(brand.body)).toEqual(["error", "airline_info"]);
      expect(brand.body.error).toBe(plain.body.error as string);
      expect(brand.body.airline_info).toEqual(untrackedAirlineInfo("SN100"));
    }
  });

  test("MCP check_flight on the hub follows the refusal with it", async () => {
    const plain = await mcpTool(app, HUB, "check_flight", {
      flight_number: `${NO_ENTRY}100`,
      date: DATE,
    });
    const brand = await mcpTool(app, HUB, "check_flight", { flight_number: "LX100", date: DATE });
    expect(brand.text).toBe(`${plain.text}\n\n${untrackedAirlineInfo("LX100")?.summary}`);
  });

  test("United's site and server add nothing", async () => {
    const r = await api(UA, "/api/check-flight", "OZ100");
    expect(Object.keys(r.body)).toEqual(["error"]);
    const a = await mcpTool(app, UA, "check_flight", { flight_number: "F9100", date: DATE });
    const b = await mcpTool(app, UA, "check_flight", {
      flight_number: `${NO_ENTRY}100`,
      date: DATE,
    });
    expect(a.text).toBe(b.text);
  });
});

describe("MCP check_flight", () => {
  const [known] = flying;

  test("the hub refusal stays word for word, and the fact follows it", async () => {
    const plain = await mcpTool(app, HUB, "check_flight", {
      flight_number: `${NO_ENTRY}100`,
      date: DATE,
    });
    const withFact = await mcpTool(app, HUB, "check_flight", {
      flight_number: `${known.iata}100`,
      date: DATE,
    });
    expect(withFact.isError).toBe(true);
    expect(withFact.text).toBe(
      `${plain.text}\n\n${untrackedAirlineInfo(`${known.iata}100`)?.summary}`
    );
  });

  test("a single-airline server adds no other airline's fact", async () => {
    const a = await mcpTool(app, UA, "check_flight", {
      flight_number: `${known.iata}100`,
      date: DATE,
    });
    const b = await mcpTool(app, UA, "check_flight", {
      flight_number: `${NO_ENTRY}100`,
      date: DATE,
    });
    expect(a.text).toBe(b.text);
  });
});

describe("the hub page's answer", () => {
  const info = untrackedAirlineInfo(`${flying[0].iata}12`);
  if (!info) throw new Error("no info to render");

  test("prints the fact, its date, both links and the caveat", () => {
    const html = airlineInfoHtml(info);
    for (const part of [info.lead, info.dated, info.caveat, info.source.label]) {
      expect(html).toContain(part.replace(/&/g, "&amp;").replace(/'/g, "&#39;"));
    }
    expect(html).toContain(`href="${info.source.url.replace(/&/g, "&amp;")}"`);
    expect(html).toContain(`href="${info.page}"`);
  });

  test("a source link sits in a paragraph, where a link in a sentence is underlined at rest", () => {
    const html = airlineInfoHtml(info);
    const inParagraphs = (html.match(/<p\b[^>]*>.*?<\/p>/g) ?? []).join("");
    expect(inParagraphs).toContain(`href="${info.source.url.replace(/&/g, "&amp;")}"`);
    expect(html.replace(/<p\b[^>]*>.*?<\/p>/g, "")).not.toMatch(/\(<a /);
  });

  test("escapes every field", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const html = airlineInfoHtml({
      ...info,
      lead: hostile,
      dated: hostile,
      fact: hostile,
      caveat: hostile,
      airline: hostile,
      page: `"><script>`,
      source: { label: hostile, url: `"><script>` },
      how_to_check: { text: hostile, source: { label: hostile, url: `"><script>` } },
    });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
  });

  test("the hub form carries the retired-code notes and offers no HA example", async () => {
    const { text } = await bodyOf(app, "/", HUB);
    const form = elementAttrs(text, "hub-check-flight");
    expect(
      JSON.parse(form["data-number-notes"].replace(/&quot;/g, '"').replace(/&#x27;/g, "'"))
    ).toEqual(RETIRED_CODE_NOTES);
    const input = elementAttrs(text, "hub-check-flight-number");
    expect(`${input.placeholder ?? ""} ${input["data-example"] ?? ""}`).not.toMatch(/\bHA\d/);
  });
});

describe("an old Hawaiian number", () => {
  test("the note names the AS code and exists for HA alone among answered codes", () => {
    expect(retiredCodeNote("HA50")).toContain("AS");
    expect(retiredCodeNote("ha 50")).toBe(retiredCodeNote("HA50"));
    for (const fn of ["AS850", "UA100", "QR1", "EK12", "HA", "hello"]) {
      expect(retiredCodeNote(fn)).toBeNull();
    }
  });

  test("the page prints it under an answered HA number, escaped", () => {
    expect(numberNoteHtml(RETIRED_CODE_NOTES, "ha 50")).toContain("AS code");
    expect(numberNoteHtml(RETIRED_CODE_NOTES, "AS850")).toBe("");
    expect(numberNoteHtml({ HA: "<b>" }, "HA50")).not.toContain("<b>");
  });

  test("another airline's host adds it beside the unchanged error", async () => {
    const ha = await api(UA, "/api/check-flight", "HA50");
    expect(ha.status).toBe(404);
    expect(Object.keys(ha.body)).toEqual(["error", "flight_number_note"]);
    expect(ha.body.flight_number_note).toBe(retiredCodeNote("HA50") as string);
    const mcp = await mcpTool(app, UA, "check_flight", { flight_number: "HA50", date: DATE });
    expect(mcp.text.endsWith(`\n\n${retiredCodeNote("HA50")}`)).toBe(true);
  });
});

describe("an old Hawaiian number on the hub", () => {
  const note = retiredCodeNote("HA50") as string;

  test.each(["/api/check-any-flight", "/api/check-flight"])(
    "%s answers it as before and adds the note as the last key",
    async (path) => {
      const ha = await api(HUB, path, "HA50");
      const as = await api(HUB, path, "AS850");
      expect(ha.status).toBe(200);
      expect(Object.keys(ha.body).at(-1)).toBe("flight_number_note");
      expect(ha.body.flight_number_note).toBe(note);
      expect(ha.body).toHaveProperty("hasStarlink");
      expect(as.body).not.toHaveProperty("flight_number_note");
    }
  );

  test("an error for an HA number carries no note", async () => {
    const { status, text } = await bodyOf(
      app,
      "/api/check-any-flight?flight_number=HA50&date=not-a-date",
      HUB
    );
    expect(status).toBe(400);
    expect(Object.keys(JSON.parse(text))).toEqual(["error"]);
  });

  test("MCP check_flight and predict_flight_starlink end with the note", async () => {
    for (const tool of ["check_flight", "predict_flight_starlink"]) {
      const ha = await mcpTool(app, HUB, tool, { flight_number: "HA50", date: DATE });
      expect(ha.isError).toBeFalsy();
      expect(ha.text.endsWith(`\n\n${note}`)).toBe(true);
      const as = await mcpTool(app, HUB, tool, { flight_number: "AS850", date: DATE });
      expect(as.text).not.toContain(note);
    }
  });

  test("Hawaiian's own site answers its number with no note", async () => {
    const ha = await api("hawaiianstarlinktracker.com", "/api/check-flight", "HA50");
    expect(ha.body).not.toHaveProperty("flight_number_note");
  });
});

describe("untracked demand tag", () => {
  test.each(["ZG", "XE", "EI", "IB", "BT", "KE", "CM"])("%s is counted by name", (code) => {
    expect(normalizeCarrierPrefix(`${code}123`)).toBe(code);
    expect(normalizeCarrierPrefix(`${code.toLowerCase()} 123`)).toBe(code);
  });

  test("anything else is still other", () => {
    for (const fn of ["ZZ1", "", "<b>1", "EIN105", "É1"]) {
      expect(normalizeCarrierPrefix(fn)).toBe("other");
    }
  });
});

describe("a flight typed with its airline's ICAO code", () => {
  // Every code a card answers: an entry's own, and each group brand's.
  const cardCodes = new Set(
    AIRLINE_FACTS.filter((e) => !e.trackedCode && e.flightFacts !== false).flatMap((e) => [
      e.iata,
      ...Object.keys(e.brandCodes ?? {}),
    ])
  );
  const registryIatas = new Set(enabledAirlines().map((a) => a.iata));

  test("every airline the hub's cards answer can be typed by its ICAO code", () => {
    const typed = new Set(Object.values(hubDesignators()));
    const missing = [...cardCodes].filter((code) => !typed.has(code));
    expect(missing, "add the airline's ICAO designator to icao-designators.ts").toEqual([]);
  });

  test("the card table holds card airlines only, each once, none the registry holds", () => {
    const registryCodes = new Set<string>();
    for (const a of Object.values(AIRLINES)) {
      for (const c of [a.iata, a.icao, ...a.carrierPrefixes]) registryCodes.add(c);
      for (const o of [...a.operators, ...(a.sharedOperators ?? [])]) {
        registryCodes.add(o.iata);
        registryCodes.add(o.icao);
      }
    }
    const values = Object.values(CARD_AIRLINE_ICAO);
    expect(new Set(values).size).toBe(values.length);
    for (const [icao, iata] of Object.entries(CARD_AIRLINE_ICAO)) {
      expect(icao).toMatch(/^[A-Z]{3}$/);
      expect(cardCodes.has(iata), `${icao} → ${iata} answers no card`).toBe(true);
      expect(registryIatas.has(iata), `${iata} is the registry's`).toBe(false);
      expect(registryCodes.has(icao), `${icao} is a registry code`).toBe(false);
    }
  });

  test.each(Object.entries(CARD_AIRLINE_ICAO))("%s12 gets the card %s12 gets", (icao, iata) => {
    expect(untrackedAirlineInfo(`${icao}12`)).toEqual(untrackedAirlineInfo(`${iata}12`));
  });

  test("every listed ICAO code typed gets a card", () => {
    const carded = Object.keys(CARD_AIRLINE_ICAO).filter(
      (icao) => untrackedAirlineInfo(`${icao}12`) !== null
    );
    expect(carded).toEqual(Object.keys(CARD_AIRLINE_ICAO));
  });

  test("typed as people type it", () => {
    expect(hubFlightSpelling("swa 123")).toBe("WN123");
    expect(hubFlightSpelling("UAE-0215")).toBe("EK0215");
    expect(hubFlightSpelling("KLM641")).toBe("KL641");
    expect(hubFlightSpelling("QTR1")).toBe("QR1");
    expect(untrackedAirlineInfo("swa 123")?.airline).toBe("Southwest");
    expect(untrackedAirlineInfo("UAE215")?.iata).toBe("EK");
  });

  test("an IATA spelling is never read as ICAO, and an unknown code stays as typed", () => {
    for (const fn of ["WN123", "3K521", "B6100", "U2100", "5J100", "W61"]) {
      expect(hubFlightSpelling(fn), fn).toBe(fn);
    }
    // Five digits is no flight number; SkyWest flies for several airlines;
    // RYR (Ryanair) has no card.
    for (const fn of ["SWA12345", "SKW5212", "RYR812", "SWA", "SWA12A"]) {
      expect(hubFlightSpelling(fn), fn).toBe(fn);
    }
    expect(untrackedAirlineInfo("SWA12345")).toBeNull();
    expect(designatorFlight("abc1", { ABC: "XY" })).toBe("XY1");
    expect(designatorFlight("abc1", {})).toBe("ABC1");
  });

  test("the hub's REST answers carry the same card for SWA123 as for WN123", async () => {
    for (const path of ["/api/check-any-flight", "/api/check-flight"]) {
      const icao = await api(HUB, path, "SWA123");
      const iata = await api(HUB, path, "WN123");
      expect(icao.status, path).toBe(iata.status);
      expect(icao.body, path).toEqual(iata.body);
      expect(Object.keys(icao.body), path).toEqual(["error", "airline_info"]);
    }
  });

  test("MCP check_flight on the hub follows the refusal with the same card", async () => {
    const plain = await mcpTool(app, HUB, "check_flight", { flight_number: "ZZ123", date: DATE });
    const icao = await mcpTool(app, HUB, "check_flight", { flight_number: "UAE215", date: DATE });
    expect(icao.text).toBe(`${plain.text}\n\n${untrackedAirlineInfo("EK215")?.summary}`);
  });

  test("United's site and server read no other airline's ICAO code", async () => {
    const r = await api(UA, "/api/check-flight", "SWA123");
    expect(r.status).toBe(404);
    expect(Object.keys(r.body)).toEqual(["error"]);
    const a = await mcpTool(app, UA, "check_flight", { flight_number: "SWA123", date: DATE });
    const b = await mcpTool(app, UA, "check_flight", { flight_number: "ZZ123", date: DATE });
    expect(a.text).toBe(b.text);
  });
});
