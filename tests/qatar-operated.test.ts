/**
 * Virgin Australia's VA1-VA29 are flown by Qatar Airways, and the hub's flight
 * check answers them by Qatar's 777 rule; every other VA number keeps the bare
 * refusal it had. On main a VA1 lookup was refused like any unknown airline.
 */
import { describe, expect, test } from "bun:test";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import {
  qatar777Share,
  qatarOperatedAnswer,
  qatarOperatedBody,
  qatarOperatedVaNumber,
} from "../src/api/qatar-operated";
import { factsPageStage, factsStage } from "../src/components/atoms";
import { createApp } from "../src/server/app";
import { bodyOf, mcpTool, openSnapshot } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const UA = "unitedstarlinktracker.com";
const DATE = "2026-12-01";
const app = createApp(openSnapshot());

const anyFlight = async (fn: string, date = DATE, host = HUB) => {
  const { status, text } = await bodyOf(
    app,
    `/api/check-any-flight?flight_number=${encodeURIComponent(fn)}&date=${date}`,
    host
  );
  return { status, text, body: JSON.parse(text) as Record<string, unknown> };
};

describe("which numbers are Qatar-operated", () => {
  test.each([
    ["VA1", "VA1"],
    ["va 001", "VA1"],
    ["VA-15", "VA15"],
    ["VA29", "VA29"],
  ])("%s → %s", (input, want) => {
    expect(qatarOperatedVaNumber(input)).toBe(want);
  });

  test.each(["VA0", "VA30", "VA500", "VA", "QR1", "VS1", "VOZ1", "VA12345"])(
    "%s → none",
    (input) => {
      expect(qatarOperatedVaNumber(input)).toBeNull();
    }
  );
});

describe("the 777 share", () => {
  test("held-back 777s on the roster are left out of the fitted share", () => {
    const roster = [
      { tail_number: "A7-BAA", aircraft_type: "Boeing 777-3DZ(ER)" },
      { tail_number: "A7-BBA", aircraft_type: "Boeing 777-2DZ(LR)" },
      { tail_number: "A7-BOE", aircraft_type: "Boeing 777-3ZG(ER)" },
      { tail_number: "A7-BOA", aircraft_type: "Boeing 777-367(ER)" },
      { tail_number: "A7-ALA", aircraft_type: "Airbus A350-941" },
    ];
    expect(qatar777Share(roster)).toEqual({ total: 4, held: 2, share: 0.5 });
  });

  test("no 777 on the roster: no share, and no probability", () => {
    expect(qatar777Share([])).toEqual({ total: 0, held: 0, share: null });
    const a = qatarOperatedAnswer("VA1", DATE, [], { leg: undefined });
    expect("probability" in qatarOperatedBody(a)).toBe(false);
  });
});

describe("hub /api/check-any-flight", () => {
  test("VA1 answers as a Qatar-operated flight, never a yes", async () => {
    const { status, body } = await anyFlight("VA1");
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.hasStarlink).toBeNull();
    expect(body.airline).toBe("Virgin Australia");
    expect(body.confidence).toBe("type");
    expect(body.basis).toBe("airline_statement");
    expect(body.flights).toEqual([]);
    expect(String(body.reason)).toContain("operated by Qatar Airways");
    expect(String(body.reason)).toContain("we hold no schedule for this flight");
    if ("probability" in body) {
      expect(typeof body.probability).toBe("number");
      expect(body.probability as number).toBeGreaterThanOrEqual(0);
      expect(body.probability as number).toBeLessThanOrEqual(1);
    }
    // Only keys a Qatar hub answer already carries.
    for (const k of Object.keys(body)) {
      expect([
        "hasStarlink",
        "airline",
        "probability",
        "confidence",
        "basis",
        "reason",
        "flights",
      ]).toContain(k);
    }
  });

  test("VA29 and a zero-padded VA001 answer the same way", async () => {
    expect((await anyFlight("VA29")).body.airline).toBe("Virgin Australia");
    expect((await anyFlight("VA001")).body.reason).toContain("VA1 is a Virgin Australia flight");
  });

  test.each(["VA30", "VA500", "VA1234"])("%s keeps the bare refusal", async (fn) => {
    const { status, body } = await anyFlight(fn);
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["error"]);
    expect(String(body.error)).toStartWith("Airline not tracked. Tracked: ");
  });

  test("a bad date is refused as for any flight", async () => {
    const { status } = await anyFlight("VA1", "2026-13-40");
    expect(status).toBe(400);
  });
});

describe("other surfaces stay as they were", () => {
  test.each([
    ["VA1", ["error", "check_any_flight"]],
    ["VA30", ["error"]],
  ])("hub /api/check-flight still refuses %s with no added fact", async (fn, keys) => {
    const { status, text } = await bodyOf(
      app,
      `/api/check-flight?flight_number=${fn}&date=${DATE}`,
      HUB
    );
    expect(status).toBe(404);
    expect(Object.keys(JSON.parse(text))).toEqual(keys);
  });

  test("no VA number gets the untracked-airline fact", () => {
    for (const fn of ["VA1", "VA29", "VA30", "VA500"]) expect(untrackedAirlineInfo(fn)).toBeNull();
  });

  test("hub MCP check_flight answers VA1 as Qatar-operated", async () => {
    const r = await mcpTool(app, HUB, "check_flight", { flight_number: "VA1", date: DATE });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`VA1 on ${DATE}`);
    expect(r.text).toContain("operated by Qatar Airways");
  });

  test("hub MCP check_flight still refuses VA30", async () => {
    const r = await mcpTool(app, HUB, "check_flight", { flight_number: "VA30", date: DATE });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("Airline not tracked.");
  });

  test("the United server's MCP still refuses VA1", async () => {
    const r = await mcpTool(app, UA, "check_flight", { flight_number: "VA1", date: DATE });
    expect(r.isError).toBe(true);
  });
});

describe("the hub page", () => {
  test("Virgin Australia's page renders from its own dated words", async () => {
    const entry = AIRLINE_FACTS.find((e) => e.slug === "virgin-australia");
    expect(entry?.flightFacts).toBe(false);
    // The one report is the press's, of the day the suspended routes flew again.
    const reports = (entry?.facts ?? []).filter((f) => f.source.by !== "airline");
    expect(reports.map((f) => f.source.url)).toEqual([
      "https://australianaviation.com.au/2026/12/virgins-doha-flights-resume-to-brisbane-and-perth/",
    ]);
    for (const f of entry?.facts ?? []) {
      if (reports.includes(f)) continue;
      expect(f.source.url).toStartWith("https://www.virginaustralia.com/");
    }
    const { status, text } = await bodyOf(app, "/airlines/virgin-australia", HUB);
    expect(status).toBe(200);
    expect(text).toContain("Does Virgin Australia Have Starlink?");
    expect(text).toContain("VA1 to VA29");
  });
});

const scoped = (fn: string, q: string, date = DATE) =>
  anyFlight(fn, date).then(async (plain) => ({
    plain,
    scoped: await bodyOf(
      app,
      `/api/check-any-flight?flight_number=${fn}&date=${date}&${q}`,
      HUB
    ).then((r) => ({ status: r.status, body: JSON.parse(r.text) as Record<string, unknown> })),
  }));

describe("leg scoping on VA1-VA29, as Qatar's answers do", () => {
  test("no origin or destination: no leg key", async () => {
    const { body } = await anyFlight("VA1");
    expect("leg" in body).toBe(false);
  });

  test("a valid leg: leg with match no_data, the rest as unscoped", async () => {
    const { plain, scoped: s } = await scoped("VA1", "origin=SYD&destination=DOH");
    expect(s.status).toBe(200);
    expect(s.body.leg).toEqual({
      origin: "SYD",
      destination: "DOH",
      match: "no_data",
      otherLegs: [],
    });
    const { leg: _leg, ...rest } = s.body;
    expect(rest).toEqual(plain.body);
  });

  test("origin alone: destination null", async () => {
    const { scoped: s } = await scoped("VA2", "origin=DOH");
    expect(s.body.leg).toEqual({
      origin: "DOH",
      destination: null,
      match: "no_data",
      otherLegs: [],
    });
  });

  test.each([
    ["origin=XXX", "invalid_airport"],
    ["origin=SYD&destination=SYD", "same_airport"],
  ])("%s: unscoped with its reason, never an error", async (q, reason) => {
    const { plain, scoped: s } = await scoped("VA1", q);
    expect(s.status).toBe(200);
    expect((s.body.leg as { match: string; reason: string }).match).toBe("unscoped");
    expect((s.body.leg as { match: string; reason: string }).reason).toBe(reason);
    expect(String(s.body.reason)).toStartWith(String(plain.body.reason));
    expect(String(s.body.reason)).toContain("Couldn't scope to one leg");
  });

  test("MCP check_flight: a bad leg adds the note, a good one changes nothing", async () => {
    const plain = await mcpTool(app, HUB, "check_flight", { flight_number: "VA1", date: DATE });
    const good = await mcpTool(app, HUB, "check_flight", {
      flight_number: "VA1",
      date: DATE,
      origin: "SYD",
      destination: "DOH",
    });
    const bad = await mcpTool(app, HUB, "check_flight", {
      flight_number: "VA1",
      date: DATE,
      origin: "XXX",
    });
    expect(good.text).toBe(plain.text);
    expect(bad.text).toStartWith(plain.text);
    expect(bad.text).toContain("Couldn't scope to one leg");
  });
});

describe("Brisbane and Perth flights, suspended until December 2026", () => {
  test.each([
    ["VA15", "2026-12-07"],
    ["VA16", "2026-12-07"],
    ["VA21", "2026-12-08"],
    ["VA22", "2026-12-08"],
  ])("%s up to %s, the day before its route flew again: not flying, no odds", async (fn, last) => {
    const { body } = await anyFlight(fn, last);
    expect(body.hasStarlink).toBeNull();
    expect("probability" in body).toBe(false);
    expect(body.confidence).toBe("no_data");
    expect(String(body.reason)).toContain("suspended in March 2026, resumed on Dec ");
    expect(String(body.reason)).toContain("there is no flight to check");
    const r = await mcpTool(app, HUB, "check_flight", { flight_number: fn, date: last });
    expect(r.text).toContain("not flying yet");
    expect(r.text).not.toMatch(/Likely/);
  });

  // The answer dates its own words, so it reads the same on any later day.
  test.each([
    ["VA15", "2026-12-08", "resumed on Dec 8, 2026"],
    ["VA22", "2026-12-09", "resumed on Dec 9, 2026"],
    ["VA16", "2027-01-02", "resumed on Dec 8, 2026"],
  ])("%s on %s: the share answers, with the day the route resumed", async (fn, date, words) => {
    const { body } = await anyFlight(fn, date);
    expect(body.confidence).toBe("type");
    expect(String(body.reason)).toContain(words);
    expect(String(body.reason)).toContain("Australian Aviation reported on Dec 10, 2026");
    expect(String(body.reason)).not.toMatch(
      /scheduled to resume|can't tell whether it has resumed/
    );
  });

  test("the month Virgin Australia's page gave carries what came of it", () => {
    const facts = AIRLINE_FACTS.find((e) => e.slug === "virgin-australia")?.facts ?? [];
    const since = facts.flatMap((f) => f.goals ?? []).map((g) => g.since ?? "");
    expect(since.join()).toContain("Australian Aviation reported on December 10, 2026");
  });

  test("Sydney's VA1 on the same date answers by the share", async () => {
    const { body } = await anyFlight("VA1", "2026-11-30");
    expect(body.confidence).toBe("type");
  });
});

describe("the page's words", () => {
  const entry = AIRLINE_FACTS.find((e) => e.slug === "virgin-australia");

  test("its search title never reads a bare yes", async () => {
    const { text } = await bodyOf(app, "/airlines/virgin-australia", HUB);
    const title = text.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
    expect(title).toContain("Only");
    expect(title).not.toMatch(/\bYes\b/);
  });

  test("it is staged Partner-operated, never Installing", async () => {
    if (!entry) throw new Error("no entry");
    expect(factsStage(entry).stage).toBe("Partner-operated");
    expect(factsPageStage(entry).label).toBe("Partner-operated Doha flights only");
    const home = (await bodyOf(app, "/", HUB)).text;
    const installing = home.match(/Installing: ([^.]*)\./)?.[1] ?? "";
    expect(installing).not.toContain("Virgin Australia");
    expect(home).toContain("Only on flights a partner airline operates for it: Virgin Australia.");
  });
});
