/**
 * MCP's route lookup by flight number (lookupFlightRoutes, L2) asks FR24 only
 * through the request-path guards the tail lookup keeps: the caller's share,
 * the shared bucket, the breaker and a bounded queue wait. When a guard says
 * no, FR24 is not asked and the tool answers exactly as it does when FR24 has
 * no route.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  FR24_BREAKER_BASE_SEC,
  FR24_REQUEST_BUCKET_PER_MIN,
  FR24_REQUEST_MAX_QUEUE_MS,
  cachedFlightAssignments,
  guardedFlightRoutes,
  setAssignmentFetcher,
  setRouteFetcher,
} from "../src/api/flight-verdict";
import {
  FR24_QUEUE_SHED_MESSAGE,
  FlightRadar24API,
  type FlightRoute,
  Fr24UnavailableError,
  MIN_REQUEST_INTERVAL,
  reserveFr24Slot,
  resetFr24SlotClock,
} from "../src/api/flightradar24-api";
import {
  FAN_OUT_ALLOWANCE,
  FULL_REACH_LOOKUPS,
  type LookupAsker,
  SHARED_RESERVE,
  asLookupAsker,
} from "../src/api/lookup-budget";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics } from "../src/observability";
import { makeSyntheticDb, mcpDirect, toolText } from "./helpers";

// TEST-NET address (RFC 5737): nobody's.
const ASSISTANT = { caller: "mcp" as const, key: "mcp:203.0.113.7" };

let db: Database;
let factory: ReturnType<typeof createReaderFactory>;
let asked: string[];
let next = 2000;

/** A mainline number with no history: its fleet prior is low enough to ask for the route. */
const freshNumber = () => `UA${next++}`;

function routeFetcher(answer: (fn: string) => Promise<FlightRoute[]>) {
  setRouteFetcher((fn) => {
    asked.push(fn);
    return answer(fn);
  });
}

/** predict_flight_starlink with no date: L0 is skipped, L1 is empty, so L2 is next. */
async function predict(fn: string, asker: LookupAsker | null = ASSISTANT) {
  const run = () =>
    mcpDirect("UA", factory, "tools/call", {
      name: "predict_flight_starlink",
      arguments: { flight_number: fn },
    });
  const json = asker ? await asLookupAsker(asker, run) : await run();
  return { json, ...toolText(json) };
}

/** The answer a flight gets when FR24 is asked and has no route for it. */
async function noRouteAnswer(asFn: string) {
  const fn = freshNumber();
  routeFetcher(async () => []);
  const before = asked.length;
  const { json } = await predict(fn, { caller: "mcp", key: `mcp:${fn}` });
  expect(asked.length).toBe(before + 1);
  return JSON.stringify(json).replaceAll(fn, asFn);
}

async function routeSheds(run: () => Promise<unknown>) {
  const seen: Record<string, string | number>[] = [];
  const original = metrics.increment;
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.VENDOR_REQUEST && tags?.status === "shed" && tags.type === "routes") {
      seen.push({ ...tags });
    }
  };
  try {
    await run();
  } finally {
    metrics.increment = original;
  }
  return seen;
}

beforeEach(() => {
  resetFr24SlotClock();
  db = makeSyntheticDb();
  factory = createReaderFactory(db);
  asked = [];
  setAssignmentFetcher(async () => []);
  routeFetcher(async () => []);
});

afterEach(() => {
  setSystemTime();
  setRouteFetcher(null);
  setAssignmentFetcher(null);
  db.close();
});

describe("MCP route lookup behind the live-lookup guards", () => {
  test("with the guards open it asks FR24 once and keeps the route", async () => {
    const fn = freshNumber();
    routeFetcher(async () => [
      { origin: "SFO", destination: "EWR", departure_time: 0, duration_sec: 18000 },
    ]);
    const { text } = await predict(fn);
    expect(asked).toEqual([fn]);
    expect(text).toContain("SFO");
    expect(factory("UA").getCachedFlightRoutes(fn, 0).length).toBe(1);
  });

  test("an assistant past its share makes no route call and gets the no-route answer", async () => {
    const fn = freshNumber();
    const expected = await noRouteAnswer(fn);
    asked = [];

    // The assistant's other calls hold every lookup its share allows at once,
    // as a batch of check_flight calls does while FR24 answers.
    const release: (() => void)[] = [];
    setAssignmentFetcher(() => new Promise((resolve) => release.push(() => resolve([]))));
    const held = asLookupAsker(ASSISTANT, () =>
      Array.from({ length: FAN_OUT_ALLOWANCE.atOnce }, (_, i) =>
        cachedFlightAssignments(`UA${9000 + i}`, Math.floor(Date.now() / 1000) + 3600)
      )
    );
    expect(release.length).toBe(FAN_OUT_ALLOWANCE.atOnce);

    let json: unknown;
    const seen = await routeSheds(async () => {
      json = (await predict(fn)).json;
    });
    for (const done of release) done();
    await Promise.all(held);
    expect(asked).toEqual([]);
    expect(seen.map((t) => [t.reason, t.caller])).toEqual([["budget", "mcp"]]);
    expect(JSON.stringify(json)).toBe(expected);
  });

  test("the shared bucket caps everyone's route calls, share or none", async () => {
    const tries = FR24_REQUEST_BUCKET_PER_MIN + 5;
    const seen = await routeSheds(async () => {
      for (let i = 0; i < tries; i++) await predict(freshNumber(), null);
    });
    expect(asked.length).toBe(FR24_REQUEST_BUCKET_PER_MIN);
    expect(seen.length).toBe(tries - FR24_REQUEST_BUCKET_PER_MIN);
    expect(new Set(seen.map((t) => t.reason))).toEqual(new Set(["bucket"]));
  });

  test("a throttle opens the breaker, and the next route lookups stay off FR24", async () => {
    routeFetcher(async () => {
      throw new Error("FR24 routes error: 402");
    });
    const first = await predict(freshNumber());
    expect(first.isError).toBe(false);
    expect(asked.length).toBe(1);

    const fn = freshNumber();
    const expected = await noRouteAnswer(fn);
    // noRouteAnswer swapped the fetcher, but the breaker it reset must be
    // opened again for the case under test.
    routeFetcher(async () => {
      throw new Error("FR24 routes error: 429");
    });
    await predict(freshNumber());
    asked = [];
    let json: unknown;
    const seen = await routeSheds(async () => {
      json = (await predict(fn)).json;
    });
    expect(asked).toEqual([]);
    expect(seen.map((t) => t.reason)).toEqual(["breaker"]);
    expect(JSON.stringify(json)).toBe(expected);
  });

  test("a queue shed gives its token back and answers like no route", async () => {
    const fn = freshNumber();
    const expected = await noRouteAnswer(fn);
    routeFetcher(async () => {
      throw new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE);
    });
    let json: unknown;
    const seen = await routeSheds(async () => {
      json = (await predict(fn)).json;
    });
    expect(seen.map((t) => t.reason)).toEqual(["queue"]);
    expect(JSON.stringify(json)).toBe(expected);

    // Every token came back: the bucket still holds a full minute.
    routeFetcher(async () => []);
    asked = [];
    for (let i = 0; i < FR24_REQUEST_BUCKET_PER_MIN; i++) await predict(freshNumber(), null);
    expect(asked.length).toBe(FR24_REQUEST_BUCKET_PER_MIN);
  });
});

describe("the route lookup from an address refused lately", () => {
  // One fetcher throughout each test: swapping it would clear the guards under test.
  const waitsFor = (refuse: { now: boolean }) => {
    const waits: Record<string, number | undefined> = {};
    setRouteFetcher(async (fn, _date, maxWaitMs) => {
      if (refuse.now) throw new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE);
      waits[fn] = maxWaitMs;
      return [];
    });
    return waits;
  };
  const as = (key: string, fn: string, t: number) =>
    asLookupAsker({ caller: "mcp", key }, () => guardedFlightRoutes(fn, undefined, t));

  test("waits for two places, not three, for a minute; another address waits as before", async () => {
    // An assistant may ask three at once (FAN_OUT_ALLOWANCE); refused a place
    // by others' lookups, it leaves the third to whoever comes next.
    const t = Math.floor(Date.now() / 1000);
    const refuse = { now: true };
    const waits = waitsFor(refuse);
    expect(await as("mcp:203.0.113.7", "UA3001", t)).toBeNull();
    refuse.now = false;
    await as("mcp:203.0.113.7", "UA3002", t + 1);
    await as("mcp:198.51.100.23", "UA3003", t + 1);
    await as("mcp:203.0.113.7", "UA3004", t + 61);
    expect(waits).toEqual({
      UA3002: MIN_REQUEST_INTERVAL,
      UA3003: FR24_REQUEST_MAX_QUEUE_MS,
      UA3004: FR24_REQUEST_MAX_QUEUE_MS,
    });
  });

  test("refused again while held, behind a job's slot, it is held no longer than the minute", async () => {
    // A refusal behind a slot no caller took was the hold's own doing and
    // renews nothing; one behind another caller's slot renews the minute.
    const t = Math.floor(Date.now() / 1000);
    const refuse = { now: true };
    const waits: Record<string, number | undefined> = {};
    setRouteFetcher(async (fn, _date, maxWaitMs) => {
      waits[fn] = maxWaitMs;
      if (refuse.now) throw new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE);
      return [];
    });
    await as("mcp:203.0.113.7", "UA3301", t);
    await as("mcp:203.0.113.8", "UA3302", t);
    reserveFr24Slot(Date.now(), Number.POSITIVE_INFINITY, null);
    await as("mcp:203.0.113.7", "UA3303", t + 30);
    reserveFr24Slot(Date.now(), Number.POSITIVE_INFINITY, "mcp:198.51.100.23");
    await as("mcp:203.0.113.8", "UA3304", t + 30);
    refuse.now = false;
    await as("mcp:203.0.113.7", "UA3305", t + 61);
    await as("mcp:203.0.113.8", "UA3306", t + 61);
    expect(waits).toEqual({
      UA3301: FR24_REQUEST_MAX_QUEUE_MS,
      UA3302: FR24_REQUEST_MAX_QUEUE_MS,
      UA3303: MIN_REQUEST_INTERVAL,
      UA3304: MIN_REQUEST_INTERVAL,
      UA3305: FR24_REQUEST_MAX_QUEUE_MS,
      UA3306: MIN_REQUEST_INTERVAL,
    });
  });

  test("the shared bucket running dry holds nobody back once it refills", async () => {
    const t = Math.floor(Date.now() / 1000);
    const waits = waitsFor({ now: false });
    for (let i = 0; i < FR24_REQUEST_BUCKET_PER_MIN; i++) {
      await guardedFlightRoutes(`UA${3100 + i}`, undefined, t);
    }
    expect(await as("mcp:203.0.113.7", "UA3200", t)).toBeNull();
    // Eight seconds on, the bucket holds two again.
    await as("mcp:203.0.113.7", "UA3201", t + 8);
    expect(waits.UA3200).toBeUndefined();
    expect(waits.UA3201).toBe(FR24_REQUEST_MAX_QUEUE_MS);
  });
});

describe("the route lookup and the shared bucket's last lookups", () => {
  test("an assistant past its first three leaves them to an address arriving", async () => {
    const t = Math.floor(Date.now() / 1000);
    const asked: string[] = [];
    setRouteFetcher(async (fn) => {
      asked.push(fn);
      return [];
    });
    const as = (key: string, fn: string) =>
      asLookupAsker({ caller: "mcp", key }, () => guardedFlightRoutes(fn, undefined, t));
    for (let i = 0; i < FULL_REACH_LOOKUPS; i++) await as(ASSISTANT.key, `UA${3400 + i}`);
    const left = FR24_REQUEST_BUCKET_PER_MIN - FULL_REACH_LOOKUPS - SHARED_RESERVE;
    for (let i = 0; i < left; i++) await guardedFlightRoutes(`UA${3500 + i}`, undefined, t);
    expect(await as(ASSISTANT.key, "UA3600")).toBeNull();
    expect(await as("mcp:198.51.100.23", "UA3601")).toEqual([]);
    expect(asked).not.toContain("UA3600");
    expect(asked).toContain("UA3601");
  });
});

describe("the route lookup reads the clock when it asks", () => {
  test("a route lookup holding an older clock gives nobody extra lookups", async () => {
    const t = Math.floor(Date.now() / 1000);
    let fetched = 0;
    setAssignmentFetcher(async () => {
      fetched++;
      return [];
    });
    for (let i = 0; i < FR24_REQUEST_BUCKET_PER_MIN; i++) {
      await cachedFlightAssignments(`UA${8000 + i}`, t + 86400, t);
    }
    expect(fetched).toBe(FR24_REQUEST_BUCKET_PER_MIN);

    // A route lookup whose clock was read before a 9s wait, refused by the
    // empty bucket, must not wind the bucket's clock back.
    expect(await guardedFlightRoutes(freshNumber(), undefined, t - 9)).toBeNull();
    for (let i = 0; i < 3; i++) {
      await cachedFlightAssignments(`UA${8100 + i}`, t + 86400, t).catch(() => {});
    }
    expect(fetched).toBe(FR24_REQUEST_BUCKET_PER_MIN);
  });

  test("after a slow tail lookup, a route throttle holds the breaker for its full span", async () => {
    const t0 = Math.floor(Date.now() / 1000);
    setSystemTime(new Date(t0 * 1000));
    const slow = 9;
    // L0's tail lookup takes its whole deadline and finds nothing.
    setAssignmentFetcher(async () => {
      setSystemTime(new Date((t0 + slow) * 1000));
      return [];
    });
    routeFetcher(async () => {
      throw new Error("FR24 routes error: 429");
    });
    const tomorrow = new Date((t0 + 86400) * 1000).toISOString().slice(0, 10);
    const dated = await asLookupAsker(ASSISTANT, () =>
      mcpDirect("UA", factory, "tools/call", {
        name: "predict_flight_starlink",
        arguments: { flight_number: freshNumber(), date: tomorrow },
      })
    );
    expect(toolText(dated).isError).toBe(false);
    expect(asked.length).toBe(1);

    // One second before the breaker, opened at the refusal, closes.
    setSystemTime(new Date((t0 + slow + FR24_BREAKER_BASE_SEC - 1) * 1000));
    const seen = await routeSheds(() => predict(freshNumber()));
    expect(asked.length).toBe(1);
    expect(seen.map((t) => t.reason)).toEqual(["breaker"]);
  });
});

describe("FlightRadar24API.getFlightRoutes on the request path", () => {
  test("a queue longer than the wait it may take is shed before FR24 is asked", async () => {
    let fetched = 0;
    const api = new FlightRadar24API(async () => {
      fetched++;
      return { ok: true, status: 200, body: "{}" } as never;
    });
    const now = Date.now();
    for (let i = 0; i < 5; i++) reserveFr24Slot(now);
    await expect(
      api.getFlightRoutes("UA1", undefined, { maxWaitMs: FR24_REQUEST_MAX_QUEUE_MS })
    ).rejects.toThrow(FR24_QUEUE_SHED_MESSAGE);
    expect(fetched).toBe(0);
  });

  test("an FR24 refusal throws with its status, so the breaker can see a throttle", async () => {
    const api = new FlightRadar24API(async () => ({ ok: false, status: 402, body: "" }) as never);
    await expect(api.getFlightRoutes("UA1")).rejects.toThrow(/error: 402$/);
  });
});
