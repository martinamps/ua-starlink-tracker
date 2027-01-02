/**
 * One visit asks the database each question once. The hub home reads every
 * airline's stats for its rows, its compare links and its timeline link, and
 * the footer stamp is held back to quiet sources four times per visit; before
 * the request memo each of those re-ran the same reads (hub 53 → 123 queries
 * per visit, Alaska 20 → 61). The memo lives for one GET and no longer.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { fleetRoster } from "../src/database/roster";
import { capToQuietSources } from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { requestMemo, withRequestMemo } from "../src/utils/ttl-cache";
import { addFlight, bodyOf, mcpTool, snapshotInMemory } from "./helpers";

/** Every statement run while `on`, as SQL text plus its bound values. */
function recordStatements(db: Database) {
  const runs: string[] = [];
  const state = { on: false };
  const seen = new WeakSet<object>();
  const wrap = <S extends object>(sql: string, st: S): S => {
    if (seen.has(st)) return st;
    seen.add(st);
    const methods = st as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const m of ["all", "get", "run", "values"]) {
      const original = methods[m];
      if (typeof original !== "function") continue;
      methods[m] = function (this: unknown, ...args: unknown[]) {
        if (state.on) runs.push(`${sql.replace(/\s+/g, " ").trim()} ${JSON.stringify(args)}`);
        return original.apply(this, args);
      };
    }
    return st;
  };
  const query = db.query.bind(db);
  db.query = ((sql: string) => wrap(sql, query(sql))) as typeof db.query;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => wrap(sql, prepare(sql))) as typeof db.prepare;
  return { runs, state };
}

const repeated = (runs: string[], pattern: RegExp) => {
  const counts = new Map<string, number>();
  for (const r of runs) if (pattern.test(r)) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts].filter(([, n]) => n > 1);
};

const ROSTER = /FROM united_fleet uf LEFT JOIN newest/;
// The reads source-health.ts makes of its own state. The equipped predicate
// looks at the same rows inside other queries.
const SOURCE_STATE = /^SELECT value FROM meta WHERE key .*source_health\./;
const STATS = /SELECT airline, COUNT\(\*\) n FROM starlink_planes/;

describe("home reads each answer once per visit", () => {
  for (const host of [SITES.airline.canonicalHost, SITES.alaska.canonicalHost]) {
    test(`${host}: no roster, source-state or stats read repeats`, async () => {
      const db = snapshotInMemory();
      const { runs, state } = recordStatements(db);
      const app = createApp(db);
      // The first visit fills the page's own TTL memos; the second is a plain repeat visit.
      expect((await bodyOf(app, "/", host)).status).toBe(200);
      state.on = true;
      expect((await bodyOf(app, "/", host)).status).toBe(200);
      state.on = false;
      expect(runs.some((r) => ROSTER.test(r))).toBe(true);
      expect(repeated(runs, ROSTER)).toEqual([]);
      expect(repeated(runs, SOURCE_STATE)).toEqual([]);
      expect(repeated(runs, STATS)).toEqual([]);
    });
  }

  // CI once saw the stats read twice when a visit happened to cross a second
  // boundary. A clock that moves on every read makes each visit cross many.
  test(`${SITES.airline.canonicalHost}: a visit that crosses a second still reads stats once`, async () => {
    const db = snapshotInMemory();
    const { runs, state } = recordStatements(db);
    const app = createApp(db);
    expect((await bodyOf(app, "/", SITES.airline.canonicalHost)).status).toBe(200);
    const realNow = Date.now;
    let t = Math.ceil(realNow() / 1000) * 1000 - 1;
    Date.now = () => {
      t += 700;
      return t;
    };
    try {
      state.on = true;
      expect((await bodyOf(app, "/", SITES.airline.canonicalHost)).status).toBe(200);
    } finally {
      state.on = false;
      Date.now = realNow;
    }
    expect(runs.filter((r) => STATS.test(r)).length).toBeGreaterThan(0);
    expect(repeated(runs, STATS)).toEqual([]);
  });
});

// The anchor reads every route an airline has on record. The hub's comparison
// asked for it nine times on one route, most of the answer's time.
describe("a route comparison reads each airline's newest sighting once", () => {
  const hub = SITES.airline.canonicalHost;
  const recorded = () => {
    const db = snapshotInMemory();
    const inAnHour = Math.floor(Date.now() / 1000) + 3600;
    addFlight(db, "N37502", "UA123", "ORD", inAnHour, { arrivalAirport: "RIC" });
    const { runs, state } = recordStatements(db);
    const app = createApp(db);
    state.on = true;
    return { app, runs };
  };
  const readsOnce = (runs: string[]) => {
    const airlines = runs
      .filter((r) => r.includes("AS anchor"))
      .map((r) => JSON.parse(r.slice(r.lastIndexOf("AS anchor") + "AS anchor".length))[2]);
    expect(airlines).toContain("UA");
    expect(airlines).toEqual([...new Set(airlines)]);
  };

  test("on the hub's address", async () => {
    const { app, runs } = recorded();
    const path = "/api/compare-route?origin=ORD&destination=RIC";
    expect((await bodyOf(app, path, hub)).status).toBe(200);
    readsOnce(runs);
  });

  test("in the assistants' tool", async () => {
    const { app, runs } = recorded();
    await mcpTool(app, hub, "predict_route_starlink", { origin: "ORD", destination: "RIC" });
    readsOnce(runs);
  });
});

test("the home warm builds Alaska's own /fleet rows too, which its type links' gates read", async () => {
  const app = createApp(snapshotInMemory());
  const as = (await app.warmHome(30)).find((s) => s.scope === "AS");
  expect(as?.rebuilt).toEqual(expect.arrayContaining(["fleet", "fleetOwn"]));
});

describe("requestMemo", () => {
  test("computes once per owner and key inside a run, every time outside one", () => {
    const owner = {};
    let calls = 0;
    const read = () => requestMemo(owner, "k", () => ++calls);
    expect(withRequestMemo(() => [read(), read()])).toEqual([1, 1]);
    expect(withRequestMemo(() => read())).toBe(2);
    read();
    read();
    expect(calls).toBe(4);
    expect(withRequestMemo(() => [read(), requestMemo({}, "k", () => -1)])).toEqual([5, -1]);
  });

  test("an async handler keeps its run across awaits", async () => {
    let calls = 0;
    const owner = {};
    const values = await withRequestMemo(async () => {
      const a = requestMemo(owner, "k", () => ++calls);
      await new Promise((r) => setTimeout(r, 1));
      return [a, requestMemo(owner, "k", () => ++calls)];
    });
    expect(values).toEqual([1, 1]);
  });

  test("a roster row change shows on the next request", () => {
    const db = snapshotInMemory();
    const tail = (fleetRoster(db, "UA")[0] ?? { tail_number: "" }).tail_number;
    expect(tail).not.toBe("");
    const type = () => fleetRoster(db, "UA").find((t) => t.tail_number === tail)?.aircraft_type;
    withRequestMemo(() => {
      expect(type()).not.toBe("Test-Type");
      db.query("UPDATE united_fleet SET aircraft_type = 'Test-Type' WHERE tail_number = ?").run(
        tail
      );
      // Same request: the answer it already gave.
      expect(type()).not.toBe("Test-Type");
    });
    expect(withRequestMemo(type)).toBe("Test-Type");
  });

  test("a source that went quiet holds the stamp back from the next request on", () => {
    const db = snapshotInMemory();
    const stamp = new Date().toISOString();
    expect(withRequestMemo(() => capToQuietSources(db, "AS", stamp))).toBe(stamp);
    const since = Date.now() - 6 * 3600_000;
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      "AS:source_health.alaska_site",
      JSON.stringify({ firstSeenAt: since, lastSuccessAt: since, quietSince: since })
    );
    expect(withRequestMemo(() => capToQuietSources(db, "AS", stamp))).toBe(
      new Date(since).toISOString()
    );
  });
});
