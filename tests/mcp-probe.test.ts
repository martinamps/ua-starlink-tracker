/**
 * The `probe` word on mcp.tool_call tells directory and health-check probes
 * from people's assistants at the time of the call. Its rules may let a probe
 * pass as a person, never the reverse, and they change no answer.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type ProbeKind,
  SWEEP_TOOLS,
  createSweepWatch,
  isProbeToolName,
  sweepCallerKey,
} from "../src/api/mcp-probe";
import { handleMcpRequest } from "../src/api/mcp-server";
import type { Scope } from "../src/database/reader";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics, normalizeMcpProbe } from "../src/observability/metrics";
import { mcpReq, openSnapshot } from "./helpers";

const TOOLS = [
  "check_flight",
  "predict_flight_starlink",
  "plan_starlink_itinerary",
  "predict_route_starlink",
  "search_starlink_flights",
  "get_fleet_stats",
  "list_starlink_aircraft",
  "get_airline_starlink_status",
];

describe("isProbeToolName", () => {
  test("the names directories send to be refused", () => {
    for (const name of [
      "__mcpcheckup_probe_nonexistent_tool__",
      "__mcp_index_nonexistent__",
      "nonexistent_tool",
      "non-existent",
      "health_probe",
      "probe",
    ]) {
      expect(isProbeToolName(name), name).toBe(true);
    }
  });

  test("never a tool name an assistant could mean", () => {
    for (const name of [
      ...TOOLS,
      "Starlink_Tracker__check_flight",
      "check-flight",
      "get_flight_status",
      "search_flights",
      "existing_flights",
      "probeflight",
      "starlinkprober",
      "",
    ]) {
      expect(isProbeToolName(name), name).toBe(false);
    }
  });
});

describe("sweepCallerKey", () => {
  test("named assistants, our own check and unknown addresses are never watched", () => {
    for (const cls of ["claude", "chatgpt", "cursor", "vscode", "bot"]) {
      expect(sweepCallerKey("203.0.113.9", "UA", cls), cls).toBeNull();
    }
    expect(sweepCallerKey(undefined, "UA", "other")).toBeNull();
    expect(sweepCallerKey("unknown", "UA", "other")).toBeNull();
  });

  test("other and unknown callers are watched per address, site and class", () => {
    const a = sweepCallerKey("203.0.113.9", "UA", "other");
    expect(a).not.toBeNull();
    expect(sweepCallerKey("203.0.113.9", "ALL", "other")).not.toBe(a);
    expect(sweepCallerKey("203.0.113.9", "UA", "unknown")).not.toBe(a);
    expect(sweepCallerKey("203.0.113.10", "UA", "other")).not.toBe(a);
    // One IPv6 /64 is one caller, as the limiter counts it.
    expect(sweepCallerKey("2001:db8:1:2::5", "UA", "other")).toBe(
      sweepCallerKey("2001:db8:1:2::9", "UA", "other")
    );
  });
});

describe("normalizeMcpProbe", () => {
  test("three words, anything else none", () => {
    expect(normalizeMcpProbe("name")).toBe("name");
    expect(normalizeMcpProbe("sweep")).toBe("sweep");
    expect(normalizeMcpProbe("none")).toBe("none");
    expect(normalizeMcpProbe("people")).toBe("none");
    expect(normalizeMcpProbe(undefined)).toBe("none");
  });
});

function harness(maxCallers?: number) {
  let t = 1_000_000;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const watch = createSweepWatch({
    now: () => t,
    later: (fn, ms) => timers.push({ at: t + ms, fn }),
    maxCallers,
  });
  const counted: Array<{ tool: string; probe: ProbeKind }> = [];
  return {
    watch,
    counted,
    call: (key: string | null, tool: string) =>
      watch.count(key, tool, (probe) => counted.push({ tool, probe })),
    advance(ms: number) {
      t += ms;
      for (const timer of timers.splice(0)) {
        if (timer.at <= t) timer.fn();
        else timers.push(timer);
      }
    },
  };
}

describe("createSweepWatch", () => {
  test("an unwatched call counts at once as none", () => {
    const h = harness();
    h.call(null, "check_flight");
    expect(h.counted).toEqual([{ tool: "check_flight", probe: "none" }]);
    expect(h.watch.size()).toBe(0);
  });

  test("every call of a sweep counts as sweep, the first ones too", () => {
    const h = harness();
    for (const tool of TOOLS.slice(0, SWEEP_TOOLS - 1)) {
      h.call("k", tool);
      h.advance(5_000);
    }
    expect(h.counted).toEqual([]);
    h.call("k", TOOLS[SWEEP_TOOLS - 1]);
    expect(h.counted).toHaveLength(SWEEP_TOOLS);
    expect(h.counted.every((c) => c.probe === "sweep")).toBe(true);
    h.call("k", TOOLS[SWEEP_TOOLS]);
    expect(h.counted.at(-1)).toEqual({ tool: TOOLS[SWEEP_TOOLS], probe: "sweep" });
  });

  test("fewer tools than a sweep settle as none when the minute ends", () => {
    const h = harness();
    for (const tool of TOOLS.slice(0, SWEEP_TOOLS - 1)) h.call("k", tool);
    h.advance(59_999);
    expect(h.counted).toEqual([]);
    h.advance(1);
    expect(h.counted).toHaveLength(SWEEP_TOOLS - 1);
    expect(h.counted.every((c) => c.probe === "none")).toBe(true);
    expect(h.watch.size()).toBe(0);
  });

  test("a sweep spread past one minute is no sweep", () => {
    const h = harness();
    for (const tool of TOOLS.slice(0, SWEEP_TOOLS - 1)) h.call("k", tool);
    h.advance(60_000);
    h.call("k", TOOLS[SWEEP_TOOLS - 1]);
    h.advance(60_000);
    expect(h.counted).toHaveLength(SWEEP_TOOLS);
    expect(h.counted.every((c) => c.probe === "none")).toBe(true);
  });

  test("a tool asked twice settles the minute as none at once", () => {
    const h = harness();
    h.call("k", "check_flight");
    h.call("k", "predict_flight_starlink");
    h.call("k", "check_flight");
    expect(h.counted.map((c) => c.probe)).toEqual(["none", "none", "none"]);
    for (const tool of TOOLS) h.call("k", tool);
    expect(h.counted.every((c) => c.probe === "none")).toBe(true);
    expect(h.counted).toHaveLength(3 + TOOLS.length);
  });

  test("callers are watched apart", () => {
    const h = harness();
    TOOLS.slice(0, 3).forEach((tool, i) => h.call(`k${i % 2}`, tool));
    TOOLS.slice(3, 6).forEach((tool, i) => h.call(`k${i % 2}`, tool));
    expect(h.counted).toEqual([]);
    h.advance(60_000);
    expect(h.counted).toHaveLength(6);
    expect(h.counted.every((c) => c.probe === "none")).toBe(true);
  });

  test("past its bound of callers a call counts at once as none", () => {
    const h = harness(2);
    h.call("a", "check_flight");
    h.call("b", "check_flight");
    h.call("c", "check_flight");
    expect(h.counted).toEqual([{ tool: "check_flight", probe: "none" }]);
    expect(h.watch.size()).toBe(2);
    h.advance(60_000);
    expect(h.counted).toHaveLength(3);
    expect(h.watch.size()).toBe(0);
  });
});

describe("the probe word on mcp.tool_call", () => {
  let factory: ReturnType<typeof createReaderFactory>;
  const counted: Record<string, string>[] = [];
  const originalIncrement = metrics.increment;

  beforeAll(() => {
    factory = createReaderFactory(openSnapshot());
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.MCP_TOOL_CALL) counted.push({ ...(tags as Record<string, string>) });
      originalIncrement(name, tags);
    };
  });

  afterAll(() => {
    metrics.increment = originalIncrement;
  });

  const call = async (
    scope: Scope,
    name: string,
    opts: { ua?: string; ip?: string; args?: Record<string, unknown> } = {}
  ) => {
    const headers = opts.ua ? { "User-Agent": opts.ua } : undefined;
    const r = await handleMcpRequest(
      mcpReq(
        "unitedstarlinktracker.com",
        "tools/call",
        { name, arguments: opts.args ?? {} },
        {
          headers,
        }
      ),
      scope,
      factory,
      null,
      opts.ip
    );
    return r.text();
  };

  test("a made-up name that says nonexistent counts as probe:name, its refusal unchanged", async () => {
    counted.length = 0;
    const plain = await call("UA", "__mcp_index_nonexistent__");
    const watched = await call("UA", "__mcp_index_nonexistent__", {
      ua: "python-httpx/0.27",
      ip: "198.51.100.20",
    });
    expect(watched).toBe(plain);
    expect(plain).toContain("Unknown tool");
    expect(counted.map((c) => c.probe)).toEqual(["name", "name"]);
    expect(counted.every((c) => c.outcome === "unknown_tool")).toBe(true);
  });

  test("an unknown name an assistant might guess is not a probe", async () => {
    counted.length = 0;
    await call("UA", "get_flight_status", { ua: "Claude-User" });
    expect(counted.map((c) => c.probe)).toEqual(["none"]);
  });

  test("an other-class caller asking every tool in a minute counts as sweep", async () => {
    counted.length = 0;
    const ua = "node-fetch/1.0";
    const ip = "198.51.100.30";
    const answers: string[] = [];
    for (const tool of TOOLS) answers.push(await call("ALL", tool, { ua, ip }));
    expect(counted).toHaveLength(TOOLS.length);
    expect(counted.every((c) => c.probe === "sweep" && c.client_class === "other")).toBe(true);
    // Every answer is the one an unwatched caller gets.
    for (const [i, tool] of TOOLS.entries()) {
      expect(answers[i], tool).toBe(await call("ALL", tool));
    }
  });

  test("a named assistant asking every tool in a minute is never a sweep", async () => {
    counted.length = 0;
    for (const tool of TOOLS) await call("ALL", tool, { ua: "Claude-User", ip: "198.51.100.40" });
    expect(counted).toHaveLength(TOOLS.length);
    expect(counted.every((c) => c.probe === "none")).toBe(true);
  });

  test("the duration distribution carries no probe word", async () => {
    const seen: Record<string, string>[] = [];
    const originalDistribution = metrics.distribution;
    metrics.distribution = (name, value, tags) => {
      seen.push({ ...(tags as Record<string, string>) });
      originalDistribution(name, value, tags);
    };
    try {
      await call("UA", "get_fleet_stats");
    } finally {
      metrics.distribution = originalDistribution;
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => !("probe" in t))).toBe(true);
  });
});
