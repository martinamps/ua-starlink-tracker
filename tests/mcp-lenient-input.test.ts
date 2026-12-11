/**
 * The four kinds of tool call people's assistants sent that we refused (6 Dec
 * read): a tool name off our list, a date not written YYYY-MM-DD, and both
 * airports in one field are answered when they have one reading. What still
 * can't be read is refused with what was received, the form wanted and
 * today's date. A call that already answered answers byte for byte as before,
 * and the tool counter says how much each answer said.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  aliasedToolName,
  cleanToolName,
  readToolDate,
  resetToolNameLogCap,
  splitAirportPair,
  toolNameLog,
} from "../src/api/mcp-input";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { localDateISO } from "../src/utils/airport-tz";
import { mcpDirect, openSnapshot, toolText } from "./helpers";

// Held for the whole file, so "today" can't turn over between two calls.
const LOADED_MS = Date.now();
const nowSec = () => Math.floor(Date.now() / 1000);
const utcToday = () => localDateISO(nowSec(), "UTC");
const plusDays = (d: number) => new Date(LOADED_MS + d * 86_400_000).toISOString().slice(0, 10);

const LISTED = [
  "check_flight",
  "predict_flight_starlink",
  "predict_route_starlink",
  "plan_starlink_itinerary",
  "get_fleet_stats",
  "list_starlink_aircraft",
  "search_starlink_flights",
  "get_airline_starlink_status",
];

let factory: ReturnType<typeof createReaderFactory>;
const counted: Record<string, string>[] = [];
const logged: Record<string, string>[] = [];
const originalIncrement = metrics.increment;
const originalWrite = toolNameLog.write;

beforeAll(() => {
  setSystemTime(new Date(LOADED_MS));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  factory = createReaderFactory(openSnapshot());
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.MCP_TOOL_CALL) counted.push({ ...(tags as Record<string, string>) });
    originalIncrement(name, tags);
  };
  toolNameLog.write = (data) => {
    logged.push(data);
  };
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  metrics.increment = originalIncrement;
  toolNameLog.write = originalWrite;
});

const raw = (scope: Scope, name: string, args: Record<string, unknown>) =>
  mcpDirect(scope, factory, "tools/call", { name, arguments: args });
const call = async (scope: Scope, name: string, args: Record<string, unknown>) =>
  toolText(await raw(scope, name, args));

/** The tool counter's tags for the one call `fn` makes. */
async function tagsOf(fn: () => Promise<unknown>): Promise<Record<string, string>> {
  counted.length = 0;
  await fn();
  expect(counted).toHaveLength(1);
  return counted[0];
}

describe("tool names off the list", () => {
  test("a prefixed, hyphenated, camelCase or starlink-less name is the tool it names", () => {
    const cases: [string, string][] = [
      ["Starlink_Tracker__check_flight", "check_flight"],
      ["mcp__starlink-tracker__check_flight", "check_flight"],
      ["starlink-tracker:check_flight", "check_flight"],
      ["starlink_tracker.check_flight", "check_flight"],
      ["check-flight", "check_flight"],
      ["checkFlight", "check_flight"],
      ["CHECK_FLIGHT", "check_flight"],
      ["check_flight_starlink", "check_flight"],
      ["predict_flight", "predict_flight_starlink"],
      ["predictRouteStarlink", "predict_route_starlink"],
      ["search_flights", "search_starlink_flights"],
      ["list_aircraft", "list_starlink_aircraft"],
      ["get-airline-status", "get_airline_starlink_status"],
    ];
    for (const [sent, tool] of cases) expect(aliasedToolName(sent, LISTED), sent).toBe(tool);
  });

  test("a name that could mean another tool, or none, is not guessed", () => {
    for (const sent of [
      "get_starlink_status",
      "get_flight_status",
      "get_route_starlink",
      "search",
      "",
      "__",
      "check_flights",
      "check_flight/predict_route",
      "list_starlink_aircraft__get_fleet_stats",
      `x__${"check_flight".repeat(20)}`,
    ]) {
      expect(aliasedToolName(sent, LISTED), sent).toBeNull();
    }
  });

  test("an alias answers byte for byte as the listed name", async () => {
    for (const scope of ["UA", "ALL"] as Scope[]) {
      const listed = await raw(scope, "get_fleet_stats", {});
      const aliased = await raw(scope, "Starlink_Tracker__get_fleet_stats", {});
      expect(aliased).toEqual(listed);
      const search = await raw(scope, "search_starlink_flights", { origin: "SFO" });
      expect(await raw(scope, "searchStarlinkFlights", { origin: "SFO" })).toEqual(search);
    }
  });

  test("an unknown name is refused as before, and logged cleaned", async () => {
    resetToolNameLogCap();
    logged.length = 0;
    const r = (await raw("UA", "get_flight_status", {})) as { error: { message: string } };
    expect(r.error.message).toStartWith('Unknown tool "get_flight_status".');
    expect(logged).toEqual([
      {
        name: "get_flight_status",
        as: "none",
        suggested: logged[0]?.suggested ?? "none",
        site: "UA",
        client_class: logged[0]?.client_class,
      },
    ]);
  });

  test("an answered alias is logged with the tool it was answered as", async () => {
    resetToolNameLogCap();
    logged.length = 0;
    await raw("ALL", "check-flight", { flight_number: "UA100", date: plusDays(1) });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ name: "check-flight", as: "check_flight", site: "ALL" });
  });

  test("the logged name is bounded and plain", () => {
    expect(cleanToolName(`<script>${"x".repeat(200)}`)).toBe("freeform");
    expect(cleanToolName("x".repeat(90))).toHaveLength(48);
    expect(cleanToolName("<b>")).not.toContain("<");
    expect(cleanToolName("call 5551234567")).toBe("freeform");
    expect(cleanToolName("lookup for someone@example.com")).toBe("freeform");
    expect(cleanToolName("tool_415_555_0123")).toBe("tool_#_#_#");
    expect(cleanToolName("<>")).toBe("blank");
  });

  test("the counter says how the tool was named", async () => {
    expect((await tagsOf(() => raw("UA", "get_fleet_stats", {}))).called_as).toBe("listed");
    const alias = await tagsOf(() => raw("UA", "starlink:get_fleet_stats", {}));
    expect(alias).toMatchObject({ called_as: "alias", tool: "get_fleet_stats" });
    const unknown = await tagsOf(() => raw("UA", "make_coffee", {}));
    expect(unknown).toMatchObject({
      called_as: "unknown",
      tool: "unknown",
      outcome: "unknown_tool",
      answer: "refused",
    });
  });
});

describe("dates not written YYYY-MM-DD", () => {
  test("forms with one reading are read as that day", () => {
    const cases: [string, string][] = [
      ["2026-12-07", "2026-12-07"],
      ["2026-12-07T10:00:00Z", "2026-12-07"],
      ["2026-12-07T23:30:00-08:00", "2026-12-07"],
      ["2026-12-07 10:00", "2026-12-07"],
      ["2026-12-7", "2026-12-07"],
      ["2026/12/07", "2026-12-07"],
      ["2026.12.7", "2026-12-07"],
      ["December 7, 2026", "2026-12-07"],
      ["Dec 7 2026", "2026-12-07"],
      ["Sept. 3rd, 2026", "2026-09-03"],
      ["7 December 2026", "2026-12-07"],
      ["7th of Dec, 2026", "2026-12-07"],
      ["Monday, December 7, 2026", "2026-12-07"],
      ["12/25/2026", "2026-12-25"],
      ["25/12/2026", "2026-12-25"],
      ["07/07/2026", "2026-07-07"],
    ];
    for (const [sent, date] of cases) {
      expect(readToolDate(sent), sent).toMatchObject({ kind: "date", date });
    }
    expect(readToolDate(" Tomorrow ")).toMatchObject({ kind: "relative", days: 1 });
    expect(readToolDate("today")).toMatchObject({ kind: "relative", days: 0 });
  });

  test("a date with two readings, no such day, or a wrong weekday is refused", () => {
    expect(readToolDate("12/07/2026")).toMatchObject({
      kind: "invalid",
      readings: ["2026-12-07", "2026-07-12"],
    });
    for (const sent of [
      "2026-02-30",
      "2026-13-01",
      "Tuesday, December 7, 2026",
      "December 7",
      "next friday",
      "Feb 30, 2026",
    ]) {
      expect(readToolDate(sent), sent).toMatchObject({ kind: "invalid", dateShaped: true });
    }
    expect(readToolDate("nope")).toMatchObject({ kind: "invalid", dateShaped: false });
    for (const sent of ["sunny", "monster", "decent", "thistle"]) {
      expect(readToolDate(sent), sent).toMatchObject({ kind: "invalid", dateShaped: false });
    }
    expect(readToolDate("2026-12-07T99:99")).toMatchObject({ kind: "invalid" });
    // Inherited names are no relative day.
    for (const sent of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(readToolDate(sent), sent).toMatchObject({ kind: "invalid" });
    }
  });

  test("a hostile date is refused at once", () => {
    const started = performance.now();
    const sent = `a${" ".repeat(60_000)}b\nc`;
    expect(readToolDate(sent)).toMatchObject({ kind: "invalid" });
    expect(readToolDate(`Monday ${" ".repeat(50)}x\ny`)).toMatchObject({ kind: "invalid" });
    expect(performance.now() - started).toBeLessThan(200);
  });

  test("an answer read from another form opens by saying so, then answers as the date would", async () => {
    const date = plusDays(1);
    const [y, m, d] = date.split("-").map(Number);
    const named = `${new Date(`${date}T00:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${d}, ${y}`;
    for (const scope of ["UA", "ALL"] as Scope[]) {
      for (const tool of ["check_flight", "predict_flight_starlink"]) {
        const plain = await call(scope, tool, { flight_number: "UA100", date });
        // Slashes, so the spelling differs from the ISO form on every day of the
        // year: unpadded dashes alone equal it from the 10th of Oct, Nov and Dec.
        for (const sent of [`${date}T15:00:00Z`, `${y}/${m}/${d}`, named]) {
          const read = await call(scope, tool, { flight_number: "UA100", date: sent });
          expect(read.isError, `${scope} ${tool} ${sent}: ${read.text}`).toBe(false);
          expect(read.text).toBe(`Date: read "${sent}" as ${date}.\n\n${plain.text}`);
        }
      }
      const plan = { origin: "SFO", destination: "EWR" };
      const plain = await call(scope, "plan_starlink_itinerary", { ...plan, date });
      const read = await call(scope, "plan_starlink_itinerary", { ...plan, date: `${date}T08:00` });
      // The hub's planner compares carriers and takes no date, so it says nothing of one.
      expect(read.text).toBe(
        scope === "ALL" ? plain.text : `Date: read "${date}T08:00" as ${date}.\n\n${plain.text}`
      );
    }
  });

  test("today and tomorrow are days at the flight's departure airport", async () => {
    // UA100 is on record from EWR (test-setup's flight_routes seed).
    const ewrToday = localDateISO(nowSec(), "America/New_York");
    const today = await call("UA", "check_flight", { flight_number: "UA100", date: "today" });
    expect(today.isError, today.text).toBe(false);
    expect(today.text).toStartWith(
      `Date: read "today" as ${ewrToday}, today at EWR, the flight's departure airport.\n\n`
    );
    const plain = await call("UA", "check_flight", { flight_number: "UA100", date: ewrToday });
    expect(today.text.endsWith(plain.text)).toBe(true);

    const tomorrow = await call("UA", "predict_flight_starlink", {
      flight_number: "UA100",
      date: "Tomorrow",
    });
    const next = new Date(Date.parse(`${ewrToday}T00:00:00Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(tomorrow.text).toStartWith(`Date: read "Tomorrow" as ${next}, tomorrow at EWR`);

    // A number with nothing on record reads the day in UTC, and says so.
    const unseen = await call("UA", "check_flight", { flight_number: "UA9876", date: "today" });
    expect(unseen.text).toStartWith(`Date: read "today" as ${utcToday()}, today in UTC.`);

    const plan = await call("UA", "plan_starlink_itinerary", {
      origin: "SFO",
      destination: "EWR",
      date: "tomorrow",
    });
    const sfoNext = new Date(
      Date.parse(`${localDateISO(nowSec(), "America/Los_Angeles")}T00:00:00Z`) + 86_400_000
    )
      .toISOString()
      .slice(0, 10);
    expect(plan.text).toStartWith(
      `Date: read "tomorrow" as ${sfoNext}, tomorrow at SFO, the origin.`
    );
  });

  test("a refused date says what came, the form wanted and today's date", async () => {
    for (const tool of ["check_flight", "predict_flight_starlink"]) {
      const two = await call("UA", tool, { flight_number: "UA100", date: "12/07/2026" });
      expect(two.isError).toBe(true);
      expect(two.text).toBe(
        `Error: invalid date "12/07/2026": it could be 2026-12-07 or 2026-07-12. Send it as YYYY-MM-DD; today is ${utcToday()} (UTC).`
      );
      const words = await call("UA", tool, { flight_number: "UA100", date: "next friday" });
      expect(words.text).toBe(
        `Error: invalid date "next friday". Send it as YYYY-MM-DD; today is ${utcToday()} (UTC).`
      );
    }
    // Not meant as a date at all: the old sentence, which a golden pins.
    const none = await call("UA", "check_flight", { flight_number: "UA1001", date: "nope" });
    expect(none.text).toBe("Error: invalid date format. Use YYYY-MM-DD.");
    const tags = await tagsOf(() =>
      raw("UA", "check_flight", { flight_number: "UA100", date: "soon" })
    );
    expect(tags).toMatchObject({ outcome: "error", reason: "invalid_argument", answer: "refused" });
  });

  test("check_flight with no date is still refused", async () => {
    const r = await call("UA", "check_flight", { flight_number: "UA1001" });
    expect(r.text).toBe("Error: flight_number and date are required.");
  });
});

describe("both airports in one field", () => {
  test("splits on a dash, an arrow or 'to', and nothing else", () => {
    for (const sent of [
      "SFO-EWR",
      "sfo - ewr",
      "SFO→EWR",
      "SFO -> EWR",
      "SFO to EWR",
      "KSFO-KEWR",
    ]) {
      expect(splitAirportPair(sent), sent).not.toBeNull();
    }
    for (const sent of [
      "SFOO",
      "SFO EWR",
      "JFK/LGA",
      "San Francisco-Newark",
      "SFO-",
      "SFO-EWR-ORD",
    ]) {
      expect(splitAirportPair(sent), sent).toBeNull();
    }
  });

  test("answers every route tool as the two fields would", async () => {
    for (const scope of ["UA", "AS", "ALL"] as Scope[]) {
      for (const tool of [
        "search_starlink_flights",
        "predict_route_starlink",
        "plan_starlink_itinerary",
      ]) {
        const plain = await raw(scope, tool, { origin: "SEA", destination: "SFO" });
        for (const args of [
          { origin: "SEA-SFO" },
          { origin: "sea to sfo" },
          { destination: "SEA→SFO" },
          { origin: "SEA-SFO", destination: "SFO" },
          { origin: "SEA-SFO", destination: " " },
        ]) {
          expect(await raw(scope, tool, args), `${scope} ${tool} ${JSON.stringify(args)}`).toEqual(
            plain
          );
        }
      }
    }
  });

  test("a pair the other field contradicts, or a half that is no airport, stays refused", async () => {
    const clash = await call("UA", "plan_starlink_itinerary", {
      origin: "SEA-SFO",
      destination: "ORD",
    });
    expect(clash.isError).toBe(true);
    expect(clash.text).toContain("Unknown airport code");
    for (const origin of ["SEA-SF0", "THE-END", "fly to SFO", "JFK/LGA"]) {
      const junk = await call("UA", "plan_starlink_itinerary", { origin });
      expect(junk.isError, origin).toBe(true);
    }
  });
});

describe("the answer tag on the tool counter", () => {
  test("names how much each kind of answer said", async () => {
    const answerOf = async (name: string, args: Record<string, unknown>, scope: Scope = "UA") =>
      (await tagsOf(() => raw(scope, name, args))).answer;
    const words = new Set([
      "firm",
      "estimate",
      "fleet_guess",
      "unknown",
      "empty",
      "refused",
      "none",
    ]);

    expect(await answerOf("get_fleet_stats", {})).toBe("none");
    expect(await answerOf("list_starlink_aircraft", {})).toBe("none");
    expect(await answerOf("check_flight", {})).toBe("refused");
    expect(await answerOf("plan_starlink_itinerary", { origin: "SFO", destination: "SFO" })).toBe(
      "refused"
    );
    // No Starlink departure is held between these two in the next two days.
    expect(await answerOf("search_starlink_flights", { origin: "GUM", destination: "BOS" })).toBe(
      "empty"
    );
    // A number with no history answers with the fleet's share.
    expect(
      await answerOf("predict_flight_starlink", { flight_number: "UA9876", date: plusDays(30) })
    ).toBe("fleet_guess");
    for (const [name, args] of [
      ["check_flight", { flight_number: "UA100", date: plusDays(1) }],
      ["predict_route_starlink", { origin: "SEA", destination: "SFO" }],
      ["plan_starlink_itinerary", { origin: "SEA", destination: "SFO" }],
    ] as [string, Record<string, unknown>][]) {
      const answer = await answerOf(name, args);
      expect(words.has(answer), `${name}: ${answer}`).toBe(true);
      expect(["none", "refused"]).not.toContain(answer);
    }
    expect(await answerOf("get_airline_starlink_status", { airline: "Zeppelin Air" }, "ALL")).toBe(
      "empty"
    );
  });

  test("the duration distribution keeps its tags", async () => {
    const original = metrics.distribution;
    const seen: Record<string, string>[] = [];
    metrics.distribution = (name, value, tags) => {
      seen.push({ ...(tags as Record<string, string>) });
      original(name, value, tags);
    };
    try {
      await raw("UA", "get_fleet_stats", {});
    } finally {
      metrics.distribution = original;
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const tags of seen) {
      expect(tags.answer).toBeUndefined();
      expect(tags.called_as).toBeUndefined();
    }
  });
});
