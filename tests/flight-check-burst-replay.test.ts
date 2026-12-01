/**
 * The burst of 1 Dec 2026, 17:13:40 to 17:17:30 UTC, replayed.
 *
 * One address in the store extension's dress (a browser's agent, no referrer,
 * no origin) sent some 600 United flight checks in lumps. It stayed inside its
 * share of live lookups the whole time, and still a lookup from our own page
 * found no queue place at 17:13:50: each time one of the caller's two lookups
 * finished, it took the place at the far end of the queue again.
 *
 * The counts are Datadog's, in ten-second lumps
 * (starlink.http.request{tenant:ua,route:/api/check-flight} by status_code,
 * client_class:browser, visit_source:direct). Finer timing was never recorded,
 * so each lump is spread evenly over its ten seconds, and every call is a new
 * flight that needs a lookup: the worst the same counts could have been.
 *
 * FR24 is a stub behind the real queue rule (reserveFr24Slot) on a clock the
 * test owns. No outside host is reached.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  FR24_REQUEST_BUCKET_PER_MIN,
  FR24_REQUEST_MAX_QUEUE_MS,
  cachedFlightAssignments,
  setAssignmentFetcher,
} from "../src/api/flight-verdict";
import {
  FR24_QUEUE_SHED_MESSAGE,
  Fr24UnavailableError,
  MIN_REQUEST_INTERVAL,
  reserveFr24Slot,
  resetFr24SlotClock,
} from "../src/api/flightradar24-api";
import * as lookupBudget from "../src/api/lookup-budget";
import {
  FAN_OUT_ALLOWANCE,
  type LookupAsker,
  SINGLE_ALLOWANCE,
  asLookupAsker,
} from "../src/api/lookup-budget";
import { COUNTERS, metrics } from "../src/observability";
import { API_RATE_LIMIT, EXTENSION_RATE_LIMIT, createApp } from "../src/server/app";
import { makeSyntheticDb, utc } from "./helpers";

/** Seconds after 17:13:40Z, and the calls counted in the ten seconds from there. */
const BURST: readonly (readonly [number, number])[] = [
  [0, 62],
  [10, 15],
  [50, 25],
  [60, 82],
  [100, 99],
  [110, 58],
  [120, 87],
  [130, 56 + 71],
  [140, 19],
  [160, 27],
  [200, 12],
  [210, 11],
  [220, 11],
];
const BURST_CALLS = BURST.reduce((n, [, calls]) => n + calls, 0);
const BURST_SEC = 230;

const T0_MS = utc("2030-01-01T17:13:40Z") * 1000;
const TARGET = utc("2030-01-01T20:00:00Z");
// TEST-NET addresses (RFC 5737): nobody's.
const BURSTER = "203.0.113.7";
const PERSON = "198.51.100.23";
const QUEUE_PLACES = FR24_REQUEST_MAX_QUEUE_MS / MIN_REQUEST_INTERVAL + 1;
// FR24 answers a lookup in about a quarter of a second (the 50-500 ms group
// of reports/slow-flight-answers-2026-12-01.md).
const FETCH_MS = 250;
// The flight updater asks for one tail every 22.5 s, and waits as long as it
// must: it takes a queue place like anyone.
const UPDATER_EVERY_MS = 22_500;
// Read off the module so this file still loads on the rule before the mend,
// where the replays below fail on what they measure, not on an import.
const queueReachMs = (allowance: lookupBudget.LookupAllowance, inHand: number) =>
  lookupBudget.queueReachMs(allowance, inHand, FR24_REQUEST_MAX_QUEUE_MS, MIN_REQUEST_INTERVAL);

afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
});

type Outcome = "asked" | "budget" | "queue" | "bucket" | "breaker";

interface Call {
  atMs: number;
  asker: LookupAsker;
  flight: string;
}

interface Replayed {
  /** One outcome per call, in the order given. */
  outcomes: Outcome[];
  /** When FR24 was asked, in ms from the start: the request path's slots only. */
  askedAtMs: number[];
}

/** Lets every promise chain of the lookup run to its next real wait. */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Runs the calls through the real share, bucket and queue on a clock the
 * test owns. A lookup takes its place by the production rule at the instant
 * it is asked, is shed if none is in reach, and otherwise answers FETCH_MS
 * after its slot comes.
 */
async function replay(calls: Call[], opts: { updater?: boolean } = {}): Promise<Replayed> {
  resetFr24SlotClock();
  let nowMs = T0_MS;
  const due: { atMs: number; run: () => void }[] = [];
  const askedAtMs: number[] = [];
  setAssignmentFetcher((_flight, _date, maxWaitMs = FR24_REQUEST_MAX_QUEUE_MS) => {
    const wait = reserveFr24Slot(nowMs, maxWaitMs);
    if (wait === null) return Promise.reject(new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE));
    askedAtMs.push(nowMs + wait - T0_MS);
    return new Promise((resolve) => {
      due.push({ atMs: nowMs + wait + FETCH_MS, run: () => resolve([]) });
    });
  });

  const outcomes: Outcome[] = new Array(calls.length);
  const steps: { atMs: number; run: () => void }[] = calls.map((call, i) => ({
    atMs: call.atMs,
    run: () => {
      asLookupAsker(call.asker, () =>
        cachedFlightAssignments(call.flight, TARGET, Math.floor(nowMs / 1000))
      ).then(
        () => {
          outcomes[i] = "asked";
        },
        (err: Error) => {
          outcomes[i] = err.message.replace("shed: ", "") as Outcome;
        }
      );
    },
  }));
  if (opts.updater) {
    const last = Math.max(...calls.map((c) => c.atMs));
    for (let at = T0_MS + 1_000; at <= last; at += UPDATER_EVERY_MS) {
      steps.push({ atMs: at, run: () => void reserveFr24Slot(nowMs) });
    }
  }
  steps.sort((a, b) => a.atMs - b.atMs);

  for (const step of steps) {
    // Lookups that finish before this step free their caller's hand first.
    for (;;) {
      due.sort((a, b) => a.atMs - b.atMs);
      if (!due.length || due[0].atMs > step.atMs) break;
      const done = due.shift();
      if (!done) break;
      nowMs = done.atMs;
      done.run();
      await drain();
    }
    nowMs = step.atMs;
    step.run();
    await drain();
  }
  for (const done of due.sort((a, b) => a.atMs - b.atMs)) {
    nowMs = done.atMs;
    done.run();
    await drain();
  }
  await drain();
  return { outcomes, askedAtMs };
}

function burstCalls(asker: LookupAsker): Call[] {
  const calls: Call[] = [];
  for (const [fromSec, count] of BURST) {
    for (let i = 0; i < count; i++) {
      calls.push({
        atMs: T0_MS + fromSec * 1000 + Math.floor((i * 10_000) / count),
        asker,
        flight: `UA${1000 + calls.length}`,
      });
    }
  }
  return calls;
}

const burster: LookupAsker = { caller: "api", key: `api:${BURSTER}` };
const person: LookupAsker = { caller: "page", key: `api:${PERSON}` };

function tally(outcomes: Outcome[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o] = (counts[o] ?? 0) + 1;
  return counts;
}

/**
 * The burst, with one lookup from our own page at `second` seconds in. One
 * run per second of the burst: a person arrives when they arrive.
 */
async function personAtEachSecond(
  burstAsker: LookupAsker,
  opts: { updater?: boolean } = {}
): Promise<{ shedAt: number[]; reasons: Record<string, number> }> {
  const shedAt: number[] = [];
  const reasons: Record<string, number> = {};
  for (let second = 0; second < BURST_SEC; second++) {
    const calls = [
      ...burstCalls(burstAsker),
      { atMs: T0_MS + second * 1000 + 500, asker: person, flight: "UA7" },
    ];
    const { outcomes } = await replay(calls, opts);
    const got = outcomes[outcomes.length - 1];
    reasons[got] = (reasons[got] ?? 0) + 1;
    if (got !== "asked") shedAt.push(second);
  }
  return { shedAt, reasons };
}

describe("the 1 Dec burst and the lookup queue", () => {
  test("the replay holds the calls Datadog counted", () => {
    // 601 in the burst proper (484 answered and 117 refused) and the 34 that
    // followed at 17:17:00.
    expect(BURST_CALLS).toBe(601 + 34);
  });

  test("a person on our page gets a live lookup at any second of the burst", async () => {
    const { shedAt, reasons } = await personAtEachSecond(burster);
    console.log(
      `burst replay, page lookup at each of ${BURST_SEC} seconds: ${JSON.stringify(reasons)}; shed at seconds [${shedAt.join(",")}]`
    );
    expect(shedAt).toEqual([]);
  }, 120_000);

  test("the burst caller is asked for as often as before: its share, not the queue, is its limit", async () => {
    const { outcomes, askedAtMs } = await replay(burstCalls(burster));
    const counts = tally(outcomes);
    console.log(`burst replay, the burst caller alone: ${JSON.stringify(counts)}`);
    // Its burst of six, then six a minute for the 230 seconds: 6 + 23 = 29 at
    // the very most. The queue rule may cost it a lookup that had to wait, and
    // never gives it one.
    const share = SINGLE_ALLOWANCE.burst + Math.floor((BURST_SEC * SINGLE_ALLOWANCE.perMin) / 60);
    expect(counts.asked).toBeLessThanOrEqual(share);
    expect(counts.asked).toBeGreaterThanOrEqual(share - 6);
    expect(counts.bucket ?? 0).toBe(0);
    // FR24 is asked no faster: slots stay one interval apart.
    const sorted = [...askedAtMs].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(MIN_REQUEST_INTERVAL);
    }
    expect(sorted.length).toBe(counts.asked);
  });

  test("the mechanism, alone: a caller that asks again as each lookup ends leaves the far place", async () => {
    const calls: Call[] = [
      { atMs: T0_MS, asker: burster, flight: "UA1" },
      { atMs: T0_MS, asker: burster, flight: "UA2" },
      // UA1 has answered (FETCH_MS), UA2 still waits for its slot: one in
      // hand. Before the mend this took the third place, 3.7 s out.
      { atMs: T0_MS + FETCH_MS + 50, asker: burster, flight: "UA3" },
      { atMs: T0_MS + FETCH_MS + 100, asker: person, flight: "UA7" },
      // Once its slot is one place away the same caller is asked again.
      { atMs: T0_MS + 2 * MIN_REQUEST_INTERVAL + 100, asker: burster, flight: "UA4" },
    ];
    const { outcomes, askedAtMs } = await replay(calls);
    expect(outcomes).toEqual(["asked", "asked", "queue", "asked", "asked"]);
    expect(askedAtMs).toEqual([0, 2000, 4000, 6000]);

    expect(queueReachMs(SINGLE_ALLOWANCE, 0)).toBe(FR24_REQUEST_MAX_QUEUE_MS);
    expect(queueReachMs(SINGLE_ALLOWANCE, 1)).toBe(
      FR24_REQUEST_MAX_QUEUE_MS - MIN_REQUEST_INTERVAL
    );
  });

  test("a caller asking one flight at a time, as the store extension does, is asked as before", async () => {
    // Build 1.2.0 awaits each card before the next, so it never holds two and
    // the reach never applies: six flights, each asked 100 ms after the last
    // answer, all get a lookup, one place apart.
    const calls: Call[] = [];
    for (let i = 0, at = 0; i < SINGLE_ALLOWANCE.burst; i++) {
      calls.push({ atMs: T0_MS + at, asker: burster, flight: `UA${i + 1}` });
      at = Math.max(at, i * MIN_REQUEST_INTERVAL) + FETCH_MS + 100;
    }
    const { outcomes, askedAtMs } = await replay(calls);
    expect(outcomes).toEqual(calls.map(() => "asked"));
    expect(askedAtMs).toEqual(calls.map((_, i) => i * MIN_REQUEST_INTERVAL));
    expect(new lookupBudget.LookupBudget().inHand("api:nobody")).toBe(0);
  });

  test("the flight updater's own place is the one thing that can still shut a person out, briefly", async () => {
    const { shedAt, reasons } = await personAtEachSecond(burster, { updater: true });
    console.log(
      `burst replay with the updater, page lookup at each of ${BURST_SEC} seconds: ${JSON.stringify(reasons)}; shed at seconds [${shedAt.join(",")}]`
    );
    // The updater waits as long as it must, so its place lands behind the
    // burst caller's two: three taken, for at most one place's length.
    // Before the mend this replay shed the person at 22 of the 230 seconds.
    expect(shedAt.length).toBeLessThanOrEqual(5);
  }, 120_000);
});

describe("hostile shapes of the same burst", () => {
  test("a burst that names itself our page is held the same way", async () => {
    // `page` is a referrer anyone can write; the share and the reach go by
    // the address and by what it holds, not by the name.
    const dressed: LookupAsker = { caller: "page", key: `api:${BURSTER}` };
    const { shedAt } = await personAtEachSecond(dressed);
    expect(shedAt).toEqual([]);
  }, 120_000);

  test("a second address in the same burst takes the place a person would have had", async () => {
    // Stated, not solved: the queue has three places, so two greedy addresses
    // hold all of them. Each is still held to its own share and the bucket.
    const half = burstCalls(burster).map((call, i) =>
      i % 2 ? { ...call, asker: { caller: "api" as const, key: "api:203.0.113.8" } } : call
    );
    const calls = [...half, { atMs: T0_MS + 1_500, asker: person, flight: "UA7" }];
    const { outcomes } = await replay(calls);
    expect(outcomes[outcomes.length - 1]).toBe("queue");
  });

  test("many addresses are stopped by the bucket everyone shares, and FR24 is asked no more", async () => {
    // A new address for every call: each has a full share, none ever holds
    // two. What stops them is the fifteen a minute all callers share.
    const calls = burstCalls(burster).map((call, i) => ({
      ...call,
      asker: { caller: "api" as const, key: `api:198.18.${i >> 8}.${i & 255}` },
    }));
    const { outcomes, askedAtMs } = await replay(calls);
    const counts = tally(outcomes);
    console.log(`burst replay, a new address per call: ${JSON.stringify(counts)}`);
    const most =
      FR24_REQUEST_BUCKET_PER_MIN + Math.ceil((BURST_SEC * FR24_REQUEST_BUCKET_PER_MIN) / 60);
    expect(counts.asked).toBeLessThanOrEqual(most);
    expect(askedAtMs.length).toBe(counts.asked);
  });

  test("our own extension and an assistant keep the whole queue: three cards at once", () => {
    for (const inHand of [0, 1, 2]) {
      expect(queueReachMs(FAN_OUT_ALLOWANCE, inHand)).toBe(FR24_REQUEST_MAX_QUEUE_MS);
    }
    expect(FAN_OUT_ALLOWANCE.atOnce).toBe(QUEUE_PLACES);
  });
});

describe("the 1 Dec burst and the ceiling", () => {
  const HOST = "unitedstarlinktracker.com";
  const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/141.0 Safari/537.36";
  const dateOf = (ms: number) => new Date(ms + 3600_000).toISOString().slice(0, 10);

  function checkFlight(flight: string, address: string, atMs: number, own = false): Request {
    return new Request(`http://x/api/check-flight?flight_number=${flight}&date=${dateOf(atMs)}`, {
      headers: {
        Host: HOST,
        "user-agent": CHROME,
        "cf-connecting-ip": address,
        // The store extension's worker asks from no page; our page's script
        // asks from its own.
        "sec-fetch-site": own ? "same-origin" : "none",
      },
    });
  }

  test("the burst caller is refused past 300 in a minute, and nobody else is", async () => {
    const db = makeSyntheticDb();
    const app = createApp(db);
    // FR24 answers at once: this test reads the ceiling, not the queue.
    setAssignmentFetcher(async () => []);
    const rateLimited: Record<string, string | number>[] = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.HTTP_RATE_LIMITED) rateLimited.push({ ...tags });
    };

    const statuses: number[] = [];
    const personStatuses: number[] = [];
    try {
      let nextPerson = 0;
      for (const call of burstCalls(burster)) {
        // A person on our page checks a flight every ten seconds throughout.
        while (T0_MS + nextPerson * 10_000 <= call.atMs) {
          const at = T0_MS + nextPerson * 10_000;
          setSystemTime(new Date(at));
          const res = await app.dispatch(checkFlight(`UA${7000 + nextPerson}`, PERSON, at, true));
          personStatuses.push(res.status);
          nextPerson++;
        }
        setSystemTime(new Date(call.atMs));
        const res = await app.dispatch(checkFlight(call.flight, BURSTER, call.atMs));
        statuses.push(res.status);
      }
    } finally {
      metrics.increment = original;
      db.close();
    }

    const refused = statuses.filter((s) => s === 429).length;
    const answered = statuses.filter((s) => s === 200).length;
    console.log(
      `burst replay, the ceiling: ${answered} answered, ${refused} refused of ${statuses.length}; the page caller ${personStatuses.filter((s) => s === 200).length} answered of ${personStatuses.length}`
    );
    expect(answered + refused).toBe(BURST_CALLS);
    // The ceiling stays where #446 put it. Datadog counted 117 refused: 71
    // and 19, which the replay refuses too, and 27 at 17:16:20 that the even
    // spread places just past the minute.
    expect(EXTENSION_RATE_LIMIT).toBe(300);
    expect(refused).toBe(71 + 19);
    // Up to the ceiling the store extension's dress is answered: the old 100
    // would have refused far more.
    expect(answered).toBeGreaterThan(3 * API_RATE_LIMIT);
    expect(personStatuses.every((s) => s === 200)).toBe(true);
    expect(rateLimited.length).toBe(refused);
    for (const tags of rateLimited) {
      expect(tags.bucket).toBe("ext");
      expect(tags.route).toBe("/api/check-flight");
    }
  }, 60_000);
});
