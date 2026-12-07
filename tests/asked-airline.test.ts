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
import { tracer } from "../src/observability/tracer";
import { createApp } from "../src/server/app";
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
