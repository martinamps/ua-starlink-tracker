/**
 * Home is visited about once a minute, so most visits found one of its 60 s
 * memos (departures, ranked routes, /fleet's rows and in-air pulse) expired
 * and rebuilt it inside the request: on 29 Nov one United home visit in eight
 * took over 100 ms, about 60 queries and 100 ms of SQL, against 28 ms for the
 * rest. The home warm rebuilds those reads on a timer before they expire.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { HOME_WARM_INTERVAL_SEC, HOME_WARM_WITHIN_SEC, createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const HOSTS = [SITES.united.canonicalHost, SITES.alaska.canonicalHost, SITES.airline.canonicalHost];

afterEach(() => setSystemTime());

/** Logs the SQL of every statement run on this handle, memoised read or not. */
function loggedSnapshot(): { db: Database; log: string[] } {
  const db = openSnapshot();
  const log: string[] = [];
  const query = db.query.bind(db);
  const seen = new WeakSet<object>();
  db.query = ((sql: string) => {
    const stmt = query(sql);
    if (!seen.has(stmt)) {
      seen.add(stmt);
      for (const m of ["all", "get", "run", "values", "iterate"] as const) {
        const orig = stmt[m] as (...a: unknown[]) => unknown;
        (stmt as unknown as Record<string, unknown>)[m] = function (
          this: unknown,
          ...a: unknown[]
        ) {
          log.push(sql);
          return orig.apply(this, a);
        };
      }
    }
    return stmt;
  }) as typeof db.query;
  return { db, log };
}

async function home(app: ReturnType<typeof createApp>, host: string): Promise<string> {
  const res = await app.dispatch(req("/", host));
  expect(res.status).toBe(200);
  return res.text();
}

/** The SQL one call runs. */
async function sqlOf(log: string[], run: () => Promise<unknown>): Promise<Set<string>> {
  const from = log.length;
  await run();
  return new Set(log.slice(from));
}

describe("home warm", () => {
  test("no 60 s memo expires between two ticks", () => {
    expect(HOME_WARM_INTERVAL_SEC).toBeLessThan(HOME_WARM_WITHIN_SEC);
    expect(HOME_WARM_WITHIN_SEC).toBeLessThan(60);
  });

  for (const host of HOSTS) {
    test(`${host}: a visit past the memos' life runs none of the warm's rebuilds`, async () => {
      const t0 = Date.parse("2026-11-29T18:00:00Z");
      const { db, log } = loggedSnapshot();
      const app = createApp(db);
      setSystemTime(t0);
      const warm = await sqlOf(log, () => app.warmHome(HOME_WARM_WITHIN_SEC));
      // Some of the warm's SQL is also read fresh on every visit; the rest is
      // what only a rebuild runs.
      const everyVisit = await sqlOf(log, () => home(app, host));
      const rebuilds = new Set([...warm].filter((q) => !everyVisit.has(q)));
      expect(rebuilds.size).toBeGreaterThan(0);

      // Without the warm, the same visit 70 s on rebuilds expired memos inline.
      setSystemTime(t0 + 70_000);
      const unwarmed = await sqlOf(log, () => home(app, host));
      expect([...unwarmed].some((q) => rebuilds.has(q))).toBe(true);

      // With ticks every HOME_WARM_INTERVAL_SEC, the visit finds them alive.
      for (let t = 70 + HOME_WARM_INTERVAL_SEC; t <= 70 + 120; t += HOME_WARM_INTERVAL_SEC) {
        setSystemTime(t0 + t * 1000);
        await app.warmHome(HOME_WARM_WITHIN_SEC);
      }
      setSystemTime(t0 + (70 + 120 + HOME_WARM_INTERVAL_SEC - 1) * 1000);
      const warmed = await sqlOf(log, () => home(app, host));
      expect([...warmed].filter((q) => rebuilds.has(q))).toEqual([]);
    });
  }

  test("one site's failure leaves the other sites warmed in the same tick", async () => {
    const db = openSnapshot();
    const query = db.query.bind(db);
    // United's airport history is the only warm read that scans the flown
    // departures this way; make it fail.
    db.query = ((sql: string) => {
      const stmt = query(sql);
      if (!sql.includes("dl.departed_at AS departure_time")) return stmt;
      return new Proxy(stmt, {
        get: (target, key) =>
          key === "all" || key === "get" || key === "iterate" || key === "values"
            ? () => {
                throw new Error("disk I/O error");
              }
            : Reflect.get(target, key),
      });
    }) as typeof db.query;
    const app = createApp(db);
    setSystemTime(Date.parse("2026-11-29T18:00:00Z"));
    const tick = await app.warmHome(HOME_WARM_WITHIN_SEC);
    expect(tick.find((s) => s.scope === "UA")?.failed).toBe(true);
    for (const scope of ["ALL", "AS"]) {
      const site = tick.find((s) => s.scope === scope);
      expect(site?.failed).toBeUndefined();
      expect(site?.rebuilt).toContain("departures");
    }
  });

  test("an entry far from its end is not rebuilt", async () => {
    const app = createApp(openSnapshot());
    setSystemTime(Date.parse("2026-11-29T18:00:00Z"));
    const first = await app.warmHome(HOME_WARM_WITHIN_SEC);
    expect(first.find((s) => s.scope === "UA")?.rebuilt).toContain("departures");
    const again = await app.warmHome(HOME_WARM_WITHIN_SEC);
    expect(again.every((s) => s.rebuilt.length === 0)).toBe(true);
  });

  test("a warmed app serves the same home HTML as an unwarmed one", async () => {
    setSystemTime(Date.parse("2026-11-29T18:00:00Z"));
    const warmed = createApp(openSnapshot());
    const cold = createApp(openSnapshot());
    await warmed.warmHome(HOME_WARM_WITHIN_SEC);
    for (const host of HOSTS) {
      expect(await home(warmed, host)).toBe(await home(cold, host));
    }
  });
});
