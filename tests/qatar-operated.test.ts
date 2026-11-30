/**
 * Virgin Australia's VA1-VA29 are flown by Qatar Airways, and the hub's flight
 * check answers them by Qatar's 777 rule; every other VA number keeps the bare
 * refusal it had. On main a VA1 lookup was refused like any unknown airline.
 */
import { describe, expect, test } from "bun:test";
import {
  qatar777Share,
  qatarOperatedBody,
  qatarOperatedVaNumber,
} from "../src/airlines/qatar-operated";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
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
    expect("probability" in qatarOperatedBody("VA1", [])).toBe(false);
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
  test("hub /api/check-flight still refuses VA numbers with no added fact", async () => {
    const { status, text } = await bodyOf(
      app,
      `/api/check-flight?flight_number=VA1&date=${DATE}`,
      HUB
    );
    expect(status).toBe(404);
    expect(Object.keys(JSON.parse(text))).toEqual(["error"]);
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
    for (const f of entry?.facts ?? []) {
      expect(f.source.url).toStartWith("https://www.virginaustralia.com/");
      expect(f.source.by).toBe("airline");
    }
    const { status, text } = await bodyOf(app, "/airlines/virgin-australia", HUB);
    expect(status).toBe(200);
    expect(text).toContain("Does Virgin Australia Have Starlink?");
    expect(text).toContain("VA1 to VA29");
  });
});
