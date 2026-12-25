/**
 * Demand for airlines we lack: each flight look-up for a carrier no site
 * answers, and each airline-status ask that names nothing held, writes one
 * asked-airline line with the code or cleaned name and who asked, so a week
 * reads back by airline with people and robots apart. The answers themselves
 * don't change; nothing of the asker beyond those words is kept.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { createReaderFactory } from "../src/database/reader";
import {
  askedAirlineLog,
  askedAirlineName,
  askedByMcp,
  askedCarrierCode,
  logAskedAirline,
  resetAskedAirlineCap,
} from "../src/observability/asked-airline";
import { UNPARSED_SHAPES, classifyUnparsedShape } from "../src/observability/metrics";
import { tracer } from "../src/observability/tracer";
import { createApp } from "../src/server/app";
import { CHROME_EXTENSION_ID } from "../src/utils/chrome-extension";
import { mcpReq, openSnapshot, req, toolText } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15";
const VISITOR_IP = "203.0.113.41";

const db = openSnapshot();
const app = createApp(db);
const factory = createReaderFactory(db);

let lines: Record<string, string>[] = [];
let counters: Array<{ name: string; tags: Record<string, unknown> }> = [];
let restore: Array<() => void> = [];

beforeEach(() => {
  resetAskedAirlineCap();
  lines = [];
  counters = [];
  const w = spyOn(askedAirlineLog, "write").mockImplementation((d) => {
    lines.push(d);
  });
  const c = spyOn(tracer.dogstatsd, "increment").mockImplementation(((
    name: string,
    _v: number,
    tags: Record<string, unknown>
  ) => {
    counters.push({ name, tags });
  }) as typeof tracer.dogstatsd.increment);
  restore = [() => w.mockRestore(), () => c.mockRestore()];
});

afterEach(() => {
  for (const r of restore) r();
});

let caller = 0;
async function get(path: string, host: string, headers: Record<string, string> = {}) {
  caller++;
  const ip = `198.51.100.${caller % 250}`;
  const r = await app.dispatch(
    req(path, host, { headers: { "cf-connecting-ip": ip, "x-forwarded-for": ip, ...headers } })
  );
  return { status: r.status, text: await r.text() };
}

async function tool(host: string, name: string, args: unknown, ua?: string) {
  const r = await app.dispatch(
    mcpReq(
      host,
      "tools/call",
      { name, arguments: args },
      ua ? { headers: { "user-agent": ua } } : {}
    )
  );
  return toolText(await r.json());
}

describe("askedCarrierCode", () => {
  test.each([
    ["DY123", "DY"],
    ["dy 1234", "DY"],
    ["FR-8000", "FR"],
    ["3K521", "3K"],
    ["W6100", "W6"],
    ["DAL100", "DAL"],
    ["UAE5", "UAE"],
    ["B6 22a", "B6"],
    ["", "unparsed"],
    ["DY", "unparsed"],
    ["DY12345", "unparsed"],
    ["call me 5551234", "unparsed"],
    [null, "unparsed"],
  ])("%p → %p", (input, code) => {
    expect(askedCarrierCode(input)).toBe(code);
  });
});

describe("classifyUnparsedShape", () => {
  test.each([
    ["1736", "number_only"],
    [" 1 736 ", "number_only"],
    ["DL", "code_only"],
    ["swa", "code_only"],
    ["B6", "code_only"],
    ["DY12345", "too_long"],
    ["SWA 123456", "too_long"],
    ["Emirates 215", "word_number"],
    ["delta123", "word_number"],
    ["Delta", "words"],
    ["flight to paris", "words"],
    ["Lufthansa München", "words"],
    ["call me 5551234", "word_number"],
    ["call +1 555", "other"],
    ["ABC12D", "other"],
    ["me@example.com", "other"],
    ["", "other"],
    [null, "other"],
  ])("%p → %p", (input, shape) => {
    expect(classifyUnparsedShape(input)).toBe(shape as (typeof UNPARSED_SHAPES)[number]);
  });

  test("its words are a fixed six", () => {
    expect([...UNPARSED_SHAPES]).toEqual([
      "number_only",
      "code_only",
      "too_long",
      "word_number",
      "words",
      "other",
    ]);
  });
});

describe("askedAirlineName", () => {
  test("lowercased, marks kept, other characters gone", () => {
    expect(askedAirlineName("  Ryanair  ")).toBe("ryanair");
    expect(askedAirlineName("Jet2")).toBe("jet2");
    expect(askedAirlineName("Aer Lingus / IAG?")).toBe("aer lingus iag");
    expect(askedAirlineName("Tui-Airways & Co.")).toBe("tui-airways & co.");
  });

  test("keeps no long number or long text", () => {
    expect(askedAirlineName("Delta 4155551234")).toBe("delta #");
    expect(askedAirlineName("x".repeat(200)).length).toBe(40);
  });

  test.each([
    "me@example.com",
    "Ryanair me@example.com",
    "Ryanair, write to me @ example",
    "me\uFF20example.com",
    "example.com",
    "Book at WWW.RYANAIR.COM",
    "mail.co.uk please",
    "ryanair.ie",
    "jet2.com",
    "flyｅｘａｍｐｌｅ．ｃｏｍ",
  ])("a name holding a mail address or a domain is blank: %p", (raw) => {
    expect(askedAirlineName(raw)).toBe("blank");
  });

  test("dotted names that aren't a domain are kept", () => {
    expect(askedAirlineName("U.S. Airways")).toBe("u.s. airways");
    expect(askedAirlineName("St. Kitts Air")).toBe("st. kitts air");
    expect(askedAirlineName("Air 2.0")).toBe("air 2.0");
  });

  test("blank and non-string asks", () => {
    expect(askedAirlineName("  ?? ")).toBe("blank");
    expect(askedAirlineName(42)).toBe("non_string");
  });
});

describe("the cap", () => {
  test("the first 120 a minute are written, the rest counted and told once", () => {
    const told: number[] = [];
    const t = spyOn(askedAirlineLog, "overCap").mockImplementation((n) => {
      told.push(n);
    });
    const ask = {
      kind: "flight" as const,
      code: "DY",
      route: "check_any_flight",
      site: "ALL",
      by: askedByMcp("claude"),
    };
    const t0 = 60_000 * 1_000_000;
    for (let i = 0; i < 125; i++) logAskedAirline(ask, t0 + i);
    expect(lines.length).toBe(120);
    expect(told).toEqual([]);
    logAskedAirline(ask, t0 + 60_000);
    expect(lines.length).toBe(121);
    expect(told).toEqual([5]);
    t.mockRestore();
  });
});

describe("flight look-ups for a carrier we don't answer", () => {
  test("hub check-any-flight from our own page: the code, people", async () => {
    const r = await get("/api/check-any-flight?flight_number=DY1234&date=2026-12-03", HUB_HOST, {
      "user-agent": BROWSER_UA,
      referer: `https://${HUB_HOST}/`,
      "cf-connecting-ip": VISITOR_IP,
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).error).toBeString();
    expect(lines).toEqual([
      {
        kind: "flight",
        code: "DY",
        route: "check_any_flight",
        site: "ALL",
        asker: "people",
        caller: "page",
        client_class: "browser",
      },
    ]);
    const line = JSON.stringify(lines);
    expect(line).not.toContain(VISITOR_IP);
    expect(line).not.toContain("Safari");
    expect(line).not.toContain("1234");
    const counted = counters.filter((c) => c.name === "starlink.flight_lookup.untracked");
    expect(counted.length).toBe(1);
    expect(counted[0].tags).toMatchObject({
      prefix: "other",
      caller: "page",
      route: "check_any_flight",
    });
  });

  test("an ask no code could be read from carries its shape, never its text", async () => {
    const asked: Array<[string, string]> = [
      ["Emirates 215", "word_number"],
      ["1736", "number_only"],
      ["DL", "code_only"],
      ["DL12345", "too_long"],
      ["delta", "words"],
      ["call 5551234!", "other"],
    ];
    for (const [typed] of asked) {
      const r = await get(
        `/api/check-any-flight?flight_number=${encodeURIComponent(typed)}&date=2026-12-03`,
        HUB_HOST,
        { "user-agent": BROWSER_UA, referer: `https://${HUB_HOST}/` }
      );
      expect(r.status).toBe(200);
    }
    expect(lines.map((l) => [l.code, l.shape])).toEqual(
      asked.map(([, shape]) => ["unparsed", shape])
    );
    const counted = counters.filter((c) => c.name === "starlink.flight_lookup.untracked");
    expect(counted.map((c) => c.tags.reason)).toEqual(asked.map(([, shape]) => shape));
    const kept = JSON.stringify([lines, counted]).toLowerCase();
    for (const text of ["emirates", "1736", "12345", "delta", "5551234"]) {
      expect(kept).not.toContain(text);
    }
  });

  test("an ask with a code carries no shape", async () => {
    await get("/api/check-any-flight?flight_number=DY1234&date=2026-12-03", HUB_HOST);
    await tool(HUB_HOST, "check_flight", { flight_number: "RYR812", date: "2026-12-03" });
    expect(lines.map((l) => "shape" in l)).toEqual([false, false]);
    const counted = counters.filter((c) => c.name === "starlink.flight_lookup.untracked");
    expect(counted.map((c) => "reason" in c.tags)).toEqual([false, false]);
  });

  test("MCP counts an unread ask's shape too", async () => {
    await tool(HUB_HOST, "check_flight", { flight_number: "Emirates 215", date: "2026-12-03" });
    expect(lines).toEqual([expect.objectContaining({ code: "unparsed", shape: "word_number" })]);
    const counted = counters.filter((c) => c.name === "starlink.flight_lookup.untracked");
    expect(counted[0]?.tags).toMatchObject({ route: "mcp", reason: "word_number" });
  });

  test("a bare script is a robot; an ICAO code is kept as typed", async () => {
    await get("/api/check-any-flight?flight_number=RYR812&date=2026-12-03", HUB_HOST, {
      "user-agent": "curl/8.5.0",
    });
    expect(lines[0]).toMatchObject({ code: "RYR", asker: "robot", caller: "other" });
  });

  test("a browser off our pages is unsure", async () => {
    await get("/api/check-any-flight?flight_number=AI101&date=2026-12-03", HUB_HOST, {
      "user-agent": BROWSER_UA,
    });
    expect(lines[0]).toMatchObject({ code: "AI", asker: "unsure", caller: "api" });
  });

  test("an airline's own site: check-flight and predict-flight, site named", async () => {
    await get("/api/check-flight?flight_number=DL100&date=2026-12-03", UA_HOST);
    await get("/api/predict-flight?flight_number=AA100", UA_HOST);
    expect(lines.map((l) => [l.code, l.route, l.site])).toEqual([
      ["DL", "check_flight", "UA"],
      ["AA", "predict_flight", "UA"],
    ]);
  });

  test("a carrier we answer writes nothing", async () => {
    await get("/api/predict-flight?flight_number=UA100", UA_HOST);
    expect(lines).toEqual([]);
  });

  test("MCP check_flight and predict_flight_starlink: once each, the assistant named", async () => {
    const a = await tool(
      HUB_HOST,
      "check_flight",
      { flight_number: "DY1234", date: "2026-12-03" },
      "Claude-User"
    );
    const b = await tool(HUB_HOST, "predict_flight_starlink", { flight_number: "FR8000" });
    expect(a.isError).toBe(true);
    expect(b.isError).toBe(true);
    expect(lines).toEqual([
      {
        kind: "flight",
        code: "DY",
        route: "mcp",
        site: "ALL",
        asker: "assistant",
        caller: "mcp",
        client_class: "claude",
      },
      {
        kind: "flight",
        code: "FR",
        route: "mcp",
        site: "ALL",
        asker: "robot",
        caller: "mcp",
        client_class: "unknown",
      },
    ]);
    const counted = counters.filter((c) => c.name === "starlink.flight_lookup.untracked");
    expect(counted.map((c) => c.tags.caller)).toEqual(["mcp", "mcp"]);
  });
});

describe("a statement airline's flights people ask on the hub", () => {
  const STATEMENT = Object.values(AIRLINES).filter((a) => a.statementRule);
  const SK = AIRLINES.SK;
  const date = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const fromOurPage = { "user-agent": BROWSER_UA, referer: `https://${HUB_HOST}/` };
  const ask = (typed: string, headers: Record<string, string> = fromOurPage, extra = "") =>
    get(
      `/api/check-any-flight?flight_number=${encodeURIComponent(typed)}&date=${date}${extra}`,
      HUB_HOST,
      headers
    );
  const outcomes = () =>
    counters
      .filter((c) => c.name === "starlink.flight.lookup_result")
      .map((c) => c.tags.outcome as string);

  test("SAS, Virgin Atlantic and Aer Lingus are statement airlines", () => {
    expect(STATEMENT.map((a) => a.code)).toEqual(expect.arrayContaining(["VS", "SK", "EI"]));
  });

  test("our own page: the canonical number, its outcome and the asker, nothing typed", async () => {
    const r = await ask("SAS 0909");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).airline).toBe(SK.name);
    expect(lines).toEqual([
      {
        kind: "statement",
        code: "SK",
        flight: "SK909",
        outcome: outcomes()[0],
        route: "check_any_flight",
        site: "ALL",
        asker: "people",
        caller: "page",
        client_class: "browser",
      },
    ]);
    const kept = JSON.stringify(lines);
    for (const text of ["SAS", "0909", VISITOR_IP, "Safari", date]) {
      expect(kept).not.toContain(text);
    }
    expect(counters.some((c) => c.name === "starlink.flight_lookup.untracked")).toBe(false);
  });

  test("every statement airline's number is logged by its IATA spelling", async () => {
    for (const a of STATEMENT) await ask(`${a.icao.toLowerCase()} 12`);
    expect(lines.map((l) => [l.kind, l.code, l.flight])).toEqual(
      STATEMENT.map((a) => ["statement", a.iata, `${a.iata}12`])
    );
    expect(lines.map((l) => l.outcome)).toEqual(outcomes());
  });

  test("the outcome follows what the asker sent, as flight.lookup_result does", async () => {
    await ask("SK909");
    await ask("SK909", fromOurPage, `&aircraft_type=${encodeURIComponent("A320neo")}`);
    expect(lines.map((l) => l.outcome)).toEqual(outcomes());
    expect(lines[0].outcome).toBe("no_data");
  });

  test("our store extension is people", async () => {
    await ask("VS3", {
      "user-agent": BROWSER_UA,
      origin: `chrome-extension://${CHROME_EXTENSION_ID}`,
    });
    expect(lines).toEqual([
      expect.objectContaining({ kind: "statement", flight: "VS3", asker: "people" }),
    ]);
    expect(lines[0].caller).toBe("extension");
  });

  test("robots, browsers off our pages and assistants write nothing", async () => {
    await ask("SK909", { "user-agent": "curl/8.5.0" });
    await ask("SK909", { "user-agent": BROWSER_UA });
    await tool(HUB_HOST, "check_flight", { flight_number: "SK909", date });
    await tool(HUB_HOST, "predict_flight_starlink", { flight_number: "SK909", date });
    expect(lines).toEqual([]);
  });

  test("a page load of the answer, a refused number and another airline write nothing", async () => {
    await get(`/check-flight/SK909/${date}`, HUB_HOST, fromOurPage);
    await ask("SK12345");
    await ask("UA1736");
    expect(lines).toEqual([]);
  });

  test("the line adds no tag to the lookup metric", async () => {
    await ask("SK909");
    const tags = counters.find((c) => c.name === "starlink.flight.lookup_result")?.tags ?? {};
    expect(Object.keys(tags).sort()).toEqual(
      ["airline", "confidence", "days_out", "endpoint", "outcome", "result"].sort()
    );
  });
});

describe("airline-status asks for an airline we hold nothing on", () => {
  test("hub: the cleaned name, and the call reads not_held", async () => {
    const r = await tool(
      HUB_HOST,
      "get_airline_starlink_status",
      { airline: "Ryanair 4155551234" },
      "openai-mcp/1.0"
    );
    expect(r.isError).toBe(false);
    expect(lines).toEqual([
      {
        kind: "status",
        name: "ryanair #",
        route: "mcp",
        site: "ALL",
        asker: "assistant",
        caller: "mcp",
        client_class: "chatgpt",
      },
    ]);
    const call = counters.find((c) => c.name === "starlink.mcp.tool_call");
    expect(call?.tags).toMatchObject({ outcome: "success", reason: "not_held" });
  });

  test("a held airline, and no airline at all, write nothing", async () => {
    await tool(HUB_HOST, "get_airline_starlink_status", { airline: "UA" });
    await tool(HUB_HOST, "get_airline_starlink_status", {});
    expect(lines).toEqual([]);
    const reasons = counters
      .filter((c) => c.name === "starlink.mcp.tool_call")
      .map((c) => c.tags.reason);
    expect(reasons).toEqual(["none", "none"]);
  });

  test("a mail address asked as the airline is logged blank", async () => {
    await tool(
      HUB_HOST,
      "get_airline_starlink_status",
      { airline: "me@example.com" },
      "Claude-User"
    );
    expect(lines).toEqual([
      expect.objectContaining({ kind: "status", name: "blank", site: "ALL" }),
    ]);
    expect(JSON.stringify(lines)).not.toContain("example");
  });

  test("an airline's own server: an unknown name is logged with its site", async () => {
    await tool(UA_HOST, "get_airline_starlink_status", { airline: "Nobody Air" });
    expect(lines).toEqual([
      expect.objectContaining({ kind: "status", name: "nobody air", site: "UA" }),
    ]);
  });

  test("the direct handler path names the scope too", async () => {
    const { handleMcpRequest } = await import("../src/api/mcp-server");
    const r = await handleMcpRequest(
      mcpReq(HUB_HOST, "tools/call", {
        name: "get_airline_starlink_status",
        arguments: { airline: "nobody air" },
      }),
      "ALL",
      factory
    );
    expect(r.status).toBe(200);
    expect(lines[0]).toMatchObject({ name: "nobody air", site: "ALL" });
  });
});

describe("the read-back's held-code filter", () => {
  test("lists exactly the codes the airline registry holds", async () => {
    const doc = await Bun.file(new URL("../docs/OBSERVABILITY.md", import.meta.url)).text();
    const filter = doc.match(/^held-codes:\s+-@data\.code:\(([^)]*)\)$/m);
    expect(filter).not.toBeNull();
    const listed = (filter?.[1] ?? "").split(" OR ").map((c) => c.trim());
    const held = new Set<string>();
    for (const a of Object.values(AIRLINES)) {
      held.add(a.iata);
      held.add(a.icao);
      for (const o of [...a.operators, ...(a.sharedOperators ?? [])]) {
        held.add(o.iata);
        held.add(o.icao);
      }
    }
    expect(listed).toEqual([...held].sort());
  });
});
