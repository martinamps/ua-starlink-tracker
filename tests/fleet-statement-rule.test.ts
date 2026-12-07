/**
 * An airline answered from one dated statement about its whole fleet
 * (ZIPAIR): every flight under its own number gets the same answer, asked for
 * nothing. The statement is held as a publisher's report of its chief
 * executive speaking, so the answer credits him, names the report, keeps the
 * count he gave, and stops before aircraft he never counted are due.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { statedLead } from "../src/airlines/published-count";
import {
  AIRLINES,
  hubContentAirlines,
  looksLikeValidTailNumber,
  publicAirlines,
} from "../src/airlines/registry";
import { factsBySlug } from "../src/airlines/rollout-facts";
import { statementAnswer } from "../src/airlines/statement-rule";
import { type FlightVerdict, resolveFlightVerdict } from "../src/api/check-flight-core";
import { VALID_SCOPES } from "../src/api/mcp-server";
import { checkAnyHtml } from "../src/client/flight-search";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { bodyOf, jsonOf, makeFreshDb, mcpTool, postMcp, readableText } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const UA = "unitedstarlinktracker.com";
const ZG = AIRLINES.ZG;
const rule = ZG?.statementRule;
if (!rule || rule.by !== "fleet") throw new Error("ZIPAIR has no whole-fleet statement rule");
const cfg = { name: ZG.name, iata: ZG.iata, statementRule: rule };

// Inside the rule's dates whatever day the suite runs.
const TODAY = "2026-12-02";
const FLIGHT_DAY = "2026-12-04";
const NOW = Date.parse(`${TODAY}T12:00:00Z`) / 1000;

const db = makeFreshDb();
const app = createApp(db);
const reader = createReaderFactory(db)("ZG");

const ask = (date: string | null = FLIGHT_DAY, extra: Record<string, string> = {}) =>
  statementAnswer(cfg, { ...extra, date, today: TODAY });

describe("the registry entry", () => {
  test("answers hub lookups and joins no fleet, homepage or content surface", () => {
    expect(ZG.hubFlightLookup).toBe(true);
    expect(publicAirlines()).not.toContain(ZG);
    expect(hubContentAirlines()).not.toContain(ZG);
    expect(ZG.communitySource).toBeUndefined();
    expect(ZG.flightHistoryModel).toBe(false);
    expect(VALID_SCOPES).not.toContain("ZG");
  });

  test("no flight tracker is read and no fleet is pulled for it", () => {
    expect(ZG.fr24Slug).toBeUndefined();
    expect(ZG.verifierBackend ?? null).toBeNull();
  });

  test("the statement is one of the dated facts on file, from the same page", () => {
    const facts = factsBySlug("zipair")?.facts ?? [];
    const fact = facts.find((f) => f.source.url === rule.source.url);
    expect(fact?.asOf).toBe(rule.asOf);
    expect(fact?.superseded).toBeFalsy();
    expect(fact?.source.by).toBe("report");
  });

  test("the claim keeps the count the statement gave, and the quote holds it", () => {
    expect(rule.claim).toContain("eight Boeing 787s");
    expect(rule.quote).toContain("eight Boeing 787s");
    expect(rule.claim).not.toMatch(/\d+%/);
  });

  test("it is credited to a named speaker and a named report, never to the airline", () => {
    expect(rule.saidBy?.who).toBe("ZIPAIR's chief executive");
    expect(rule.saidBy?.reportedBy).toBeTruthy();
    expect(rule.source.label).toContain(rule.saidBy?.reportedBy ?? "?");
    expect(new URL(rule.source.url).hostname).not.toContain("zipair");
  });

  test("it ends on a real date after the statement, no later than the winter schedule", () => {
    expect(rule.validThrough).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rule.validThrough > rule.asOf).toBe(true);
    expect(rule.validThrough <= "2027-03-27").toBe(true);
  });

  test("it carries a caution about the aircraft still to come", () => {
    expect(rule.caution).toMatch(/two more 787s/);
    expect(rule.caution).toMatch(/does not speak for them/);
  });
});

describe("statementAnswer", () => {
  test("every flight in its dates is a likely yes, in the form the other rules use", () => {
    const a = ask();
    expect(a.outcome).toBe("likely");
    expect(a.sentence).toStartWith(
      "Likely yes. ZIPAIR's chief executive said on Jul 29, 2026 that it completed Starlink installation across its entire fleet of eight Boeing 787s. That holds for flights ZIPAIR itself operates, not for a flight a partner airline flies under a ZG number, and a last-minute aircraft change can alter it."
    );
  });

  test("the yes names the report and ends on the caution", () => {
    const { sentence } = ask();
    expect(sentence).toContain(`as ${rule.saidBy?.reportedBy} reported it`);
    expect(sentence).toContain("not from ZIPAIR's own pages");
    expect(sentence).toEndWith(`${rule.caution}.`);
  });

  test("no sentence says the airline itself said it, or gives a yes or a number of ours", () => {
    for (const date of [FLIGHT_DAY, "2026-07-01", "2027-06-01", null]) {
      const { sentence } = ask(date);
      expect(sentence).not.toMatch(/ZIPAIR said|ZIPAIR's own page,/);
      expect(sentence).not.toMatch(/^Yes\b|\d+%|\bodds\b|probab/i);
    }
  });

  test("it asks for nothing: airports and an aircraft type change no word of it", () => {
    const plain = ask();
    expect(ask(FLIGHT_DAY, { origin: "NRT", destination: "LAX" }).sentence).toBe(plain.sentence);
    const typed = ask(FLIGHT_DAY, { aircraftType: "Boeing 787-8" });
    expect(typed.sentence).toBe(plain.sentence);
    expect(typed.statedType).toBeNull();
    expect(ask(null).outcome).toBe("likely");
  });

  test("the first and last days it answers, and the days either side", () => {
    expect(ask(rule.asOf).outcome).toBe("likely");
    expect(ask(rule.validThrough).outcome).toBe("likely");
    expect(ask("2026-07-28").outcome).toBe("outside_dates");
    const after = ask("2027-03-28");
    expect(after.outcome).toBe("outside_dates");
    expect(after.sentence).toStartWith("No yes or no for this date.");
    expect(after.sentence).toContain("eight Boeing 787s");
    expect(after.sentence).not.toMatch(/likely/i);
  });

  test("past its end date it answers nothing, however the flight is dated", () => {
    for (const date of [FLIGHT_DAY, "2027-03-28", null]) {
      const a = statementAnswer(cfg, { date, today: "2027-03-28" });
      expect(a.outcome).toBe("outside_dates");
      expect(a.sentence).toStartWith("No yes or no.");
      expect(a.sentence).toContain("have not read it again since");
    }
  });
});

describe("the flight verdict", () => {
  const explode = () => {
    throw new Error("a statement airline must never reach the live lookup");
  };
  const answered = (v: FlightVerdict) => {
    if (v.kind !== "no_model" || v.answer.kind !== "statement") throw new Error(v.kind);
    return v.answer.answer;
  };

  test("it reads no live lookup and no predictor", async () => {
    const v = await resolveFlightVerdict(ZG, reader, "ZG24", FLIGHT_DAY, {
      now: NOW,
      lookupTail: explode as never,
      predict: explode as never,
    });
    expect(answered(v).outcome).toBe("likely");
    expect(v).not.toHaveProperty("leg");
  });
});

describe("what the hub serves", () => {
  // The clock is read once and held at that reading while this block's tests
  // run. Left running, the end of the rule's last day (its validThrough)
  // between this reading and a request parted them: the app, a day on, said
  // the statement had lapsed, and the test still expected the answer in force.
  const NOW_MS = Date.now();
  beforeAll(() => setSystemTime(new Date(NOW_MS)));
  afterAll(() => setSystemTime());
  const today = new Date(NOW_MS).toISOString().slice(0, 10);
  const want = () => statementAnswer(cfg, { date: today, today });
  const checkAny = (flight = "ZG24", extra = "") =>
    jsonOf(app, `/api/check-any-flight?flight_number=${flight}&date=${today}${extra}`, HUB);

  test("the existing statement answers' shape, with keys added only", async () => {
    const body = await checkAny();
    expect(Object.keys(body)).toEqual([
      "hasStarlink",
      "airline",
      "confidence",
      "airline_statement",
      "reason",
      "flights",
    ]);
    expect(body.hasStarlink).toBeNull();
    expect(body).not.toHaveProperty("probability");
    expect(body.airline).toBe("ZIPAIR");
    expect(body.confidence).toBe("statement");
    expect(body.reason).toBe(want().sentence);
    expect(body.flights).toEqual([]);
    expect(body.airline_statement).toEqual({
      answer: want().outcome,
      quote: rule.quote,
      as_of: rule.asOf,
      source: rule.source,
      valid_through: rule.validThrough,
      by: "fleet",
      said_by: "ZIPAIR's chief executive",
      reported_by: rule.saidBy?.reportedBy,
    });
  });

  test("a flight dated past the end gets the dated statement and no verdict", async () => {
    const body = await jsonOf(app, "/api/check-any-flight?flight_number=ZG24&date=2031-01-01", HUB);
    expect(body.airline_statement.answer).toBe("outside_dates");
    expect(body.hasStarlink).toBeNull();
    expect(body.reason).not.toMatch(/likely/i);
    expect(body.airline_statement.as_of).toBe(rule.asOf);
  });

  test("a leg is echoed and changes no word of the answer", async () => {
    const body = await checkAny("ZG24", "&origin=NRT&destination=LAX");
    expect(body.reason).toBe(want().sentence);
    expect(body.leg).toEqual({
      origin: "NRT",
      destination: "LAX",
      match: "no_data",
      otherLegs: [],
    });
  });

  test("the surfaces beside the fleet model still refuse it, with its dated fact", async () => {
    for (const path of ["/api/check-flight", "/api/predict-flight"]) {
      const { status, text } = await bodyOf(app, `${path}?flight_number=ZG24&date=${today}`, HUB);
      expect(status).toBe(404);
      expect(Object.keys(JSON.parse(text))).toEqual(["error", "airline_info"]);
    }
  });

  test("a single-airline site refuses it and names no ZIPAIR programme", async () => {
    const { status, text } = await bodyOf(
      app,
      `/api/check-flight?flight_number=ZG24&date=${today}`,
      UA
    );
    expect(status).toBe(404);
    expect(Object.keys(JSON.parse(text))).toEqual(["error"]);
    expect(text).not.toContain("ZIPAIR");
  });

  test("MCP check_flight says the same sentence", async () => {
    const r = await mcpTool(app, HUB, "check_flight", { flight_number: "ZG24", date: today });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(`ZG24 on ${today}: ${want().sentence}`);
  });

  test("MCP predict_flight_starlink sends it to check_flight and asks for no route or type", async () => {
    const r = await mcpTool(app, HUB, "predict_flight_starlink", { flight_number: "ZG24" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("check_flight");
    expect(r.text).not.toMatch(/origin|destination|aircraft_type/);
  });

  test("the hub's MCP instructions name it; United's do not", async () => {
    const init = await postMcp(app, HUB, "initialize", {});
    expect(init.result.instructions).toContain("ZIPAIR (ZG…): use check_flight");
    expect(init.result.instructions).not.toMatch(/scope=[A-Z|]*ZG/);
    const ua = await postMcp(app, UA, "initialize", {});
    expect(ua.result.instructions).not.toContain("ZIPAIR");
  });
});

describe("codes other than ZG", () => {
  const today = new Date().toISOString().slice(0, 10);
  const checkAny = (flight: string, extra = "") =>
    jsonOf(app, `/api/check-any-flight?flight_number=${flight}&date=${today}${extra}`, HUB);

  test("a route rule's key is still the five it has always had", async () => {
    const body = await checkAny("EI105", "&origin=DUB&destination=JFK");
    expect(Object.keys(body.airline_statement)).toEqual([
      "answer",
      "quote",
      "as_of",
      "source",
      "valid_through",
    ]);
    expect(body.reason).not.toMatch(/reported it|chief executive/);
  });

  test("a type rule's key and sentence gain nothing", async () => {
    const body = await checkAny("SK925", "&aircraft_type=A320neo");
    expect(body.airline_statement.by).toBe("aircraft_type");
    expect(body.airline_statement).not.toHaveProperty("said_by");
    expect(body.airline_statement).not.toHaveProperty("reported_by");
    expect(body.reason).not.toMatch(/reported it|chief executive/);
  });

  test("JSX gets no answer: still refused, with its dated fact", async () => {
    const body = await checkAny("XE284");
    expect(Object.keys(body)).toEqual(["error", "airline_info"]);
    expect(body.error).toMatch(/^Airline not tracked\. Tracked: .*\bZG\b/);
    expect(body.error).not.toMatch(/\bXE\b/);
    expect(body.airline_info.airline).toBe("JSX");
    expect(AIRLINES.XE).toBeUndefined();
  });

  test("Japan Airlines, ZIPAIR's parent, is not answered by ZIPAIR's rule", async () => {
    const body = await checkAny("JL1");
    expect(body).toHaveProperty("error");
    expect(body).not.toHaveProperty("airline_statement");
  });
});

describe("ZIPAIR's tail pattern beside JetSMART's flight code, JA", () => {
  const SITES_BY_HOST = [
    UA,
    HUB,
    "alaskastarlinktracker.com",
    "hawaiianstarlinktracker.com",
    "qatarstarlinktracker.com",
  ];
  // The dead end for a typed registration, on a flight page and on a fleet page.
  const TAIL_WORDS = /looks like an aircraft tail number|Aircraft not found|aircraft we track/;
  const day = new Date().toISOString().slice(0, 10);

  test("JA and four digits is a flight number to every airline's pattern", () => {
    for (const typed of ["JA1234", "JA3071", "JA1171", "JA0001", "JA9999"]) {
      expect(looksLikeValidTailNumber(typed)).toBe(false);
      expect(`flight ${typed} today`.match(ZG.tailScanPattern)).toBeNull();
    }
  });

  test("a ZIPAIR registration is still a tail", () => {
    expect(ZG.tailPattern.test("JA822J")).toBe(true);
    expect(looksLikeValidTailNumber("JA822J")).toBe(true);
    expect("saw JA822J at the gate".match(ZG.tailScanPattern)).toEqual(["JA822J"]);
  });

  test.each(SITES_BY_HOST)("%s: a JA1234 flight page is not read as a tail", async (host) => {
    for (const path of ["/check-flight/JA1234", `/check-flight/JA1234/${day}`]) {
      const { status, text } = await bodyOf(app, path, host);
      expect(status).toBe(404);
      expect(readableText(text)).not.toMatch(TAIL_WORDS);
    }
  });

  test("United's site still calls JA1234 a flight of another airline", async () => {
    const { text } = await bodyOf(app, "/check-flight/JA1234", UA);
    expect(readableText(text)).toMatch(/JA1234.{0,40}isn't a United flight number/);
  });

  test.each(SITES_BY_HOST)(
    "%s: a JA822J address is read as a tail we do not track",
    async (host) => {
      for (const path of ["/check-flight/JA822J", "/fleet/JA822J"]) {
        const { status, text } = await bodyOf(app, path, host);
        expect(status).toBe(404);
        expect(readableText(text)).toMatch(TAIL_WORDS);
      }
    }
  );
});

describe("the hub's pages", () => {
  test("ZIPAIR's page still leads with its count and offers the flight form", async () => {
    const { status, text } = await bodyOf(app, "/airlines/zipair", HUB);
    expect(status).toBe(200);
    expect(text).toMatch(/>8<span[^>]*>\s*(<!-- -->)?\s*Boeing 787s with Starlink/);
    expect(text).toContain("Check a ZIPAIR flight");
    expect(text).toContain('placeholder="ZG24"');
  });

  test("JSX's page offers no flight form", async () => {
    const { text } = await bodyOf(app, "/airlines/jsx", HUB);
    expect(text).not.toContain("data-flight-box");
  });

  test("the answer prints one 'Likely yes', the airline, the credit and the source", () => {
    const a = ask();
    const html = checkAnyHtml(
      {
        hasStarlink: null,
        airline: "ZIPAIR",
        confidence: "statement",
        airline_statement: { answer: a.outcome, source: rule.source, by: "fleet" },
        reason: a.sentence,
      },
      false
    );
    expect(html.match(/Likely yes/g)?.length).toBe(1);
    expect(html).toContain("chief executive said on Jul 29, 2026");
    expect(html).toContain(`href="${rule.source.url}"`);
    expect(html).not.toMatch(/%|Unknown|Route needed|Depends on the aircraft/);
  });
});

describe("the entries", () => {
  test("ZIPAIR's holds the May announcement between the March forecast and the July remark", () => {
    const entry = factsBySlug("zipair");
    const dates = (entry?.facts ?? []).map((f) => f.asOf);
    expect(dates).toEqual(["2026-03-02", "2026-05-08", "2026-07-29"]);
    const may = entry?.facts[1];
    expect(may?.fact).toMatch(/all 8 of its Boeing 787-8/);
    expect(may?.source.by).toBe("report");
    // The count on its page still comes from the July fact.
    const lead = entry ? statedLead(entry) : null;
    expect(lead?.count).toBe(8);
    expect(lead?.asOf).toBe("2026-07-29");
  });

  test("JSX's jets rest on a 2026 statement, and its summary no longer leads with 2023's 40", () => {
    const entry = factsBySlug("jsx");
    const jan = entry?.facts.find((f) => f.asOf === "2026-01-13");
    expect(jan?.fact).toMatch(/51 Embraer jets/);
    expect(jan?.fact).toMatch(/all flights since May 2023/);
    expect(entry?.summary).toMatch(/51 Embraer jets/);
    expect(entry?.summary).not.toMatch(/40 Embraer jets/);
    expect(entry?.facts.some((f) => f.statedCount)).toBe(false);
  });
});
