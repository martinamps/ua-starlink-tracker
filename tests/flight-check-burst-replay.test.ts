/**
 * The burst of 1 Dec 2026, 17:13:40 to 17:17:30 UTC, replayed.
 *
 * One address in the store extension's dress (a browser's agent, no referrer,
 * no origin) sent some 600 United flight checks in lumps. It stayed inside its
 * share of live lookups the whole time, and still a lookup from our own page
 * found no queue place at 17:13:50 (on the Alaska site: the queue is one for
 * every site): each time one of the caller's two lookups finished, it took the
 * place at the far end of the queue again.
 *
 * The second half of the file is the other side of the same rule: an address
 * that asks two or three flights together is no burst, and gets every lookup
 * it got before the rule. Between them, the same burst split over several
 * addresses, which one address's share cannot see (lookup-budget.ts,
 * REFUSED_HOLD_SEC).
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
  lookupShareKey,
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
const queueReachMs = (allowance: lookupBudget.LookupAllowance, inHand: number, taken: number) =>
  lookupBudget.queueReachMs(
    allowance,
    { inHand, taken },
    FR24_REQUEST_MAX_QUEUE_MS,
    MIN_REQUEST_INTERVAL
  );
// A burst's first three lookups are no different from three flights asked by
// one honest address, and get the same three places. Until the first of them
// has gone, a person's lookup at these seconds of the replay finds none.
const OPENING_SECONDS = [0, 1];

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
async function replay(
  calls: Call[],
  opts: { updater?: boolean; slotsAtMs?: number[] } = {}
): Promise<Replayed> {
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
  // Anyone else's slot (the updater, the verifier, another visitor), taken
  // before the calls that share its instant.
  for (const at of opts.slotsAtMs ?? []) {
    steps.unshift({ atMs: at, run: () => void reserveFr24Slot(nowMs) });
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

/** The burst's calls; `asker` is one caller, or who asks the n-th call. */
function burstCalls(asker: LookupAsker | ((n: number) => LookupAsker)): Call[] {
  const askerOf = typeof asker === "function" ? asker : () => asker;
  const calls: Call[] = [];
  for (const [fromSec, count] of BURST) {
    for (let i = 0; i < count; i++) {
      calls.push({
        atMs: T0_MS + fromSec * 1000 + Math.floor((i * 10_000) / count),
        asker: askerOf(calls.length),
        flight: `UA${1000 + calls.length}`,
      });
    }
  }
  return calls;
}

/** The burst dealt in turn over `count` addresses (TEST-NET-3), each in `caller`'s dress. */
const splitOver =
  (count: number, caller: LookupAsker["caller"] = "api") =>
  (n: number): LookupAsker => ({ caller, key: `api:203.0.113.${100 + (n % count)}` });

/**
 * A call every `everyMs` for `spurtMs`, then `quietMs` with none, over the
 * burst's 230 seconds: no lump of 1 Dec's, but kept up throughout.
 */
const pausing =
  (everyMs: number, spurtMs: number, quietMs: number) =>
  (asker: LookupAsker | ((n: number) => LookupAsker)): Call[] => {
    const askerOf = typeof asker === "function" ? asker : () => asker;
    const calls: Call[] = [];
    for (let from = 0; from < BURST_SEC * 1000; from += spurtMs + quietMs) {
      for (let at = from; at < Math.min(from + spurtMs, BURST_SEC * 1000); at += everyMs) {
        calls.push({
          atMs: T0_MS + at,
          asker: askerOf(calls.length),
          flight: `UA${1000 + calls.length}`,
        });
      }
    }
    return calls;
  };

/** `count` calls `everyMs` apart from the start: a caller keeping a steady pace. */
const steady =
  (everyMs: number, count: number) =>
  (asker: LookupAsker | ((n: number) => LookupAsker)): Call[] => {
    const askerOf = typeof asker === "function" ? asker : () => asker;
    return Array.from({ length: count }, (_, n) => ({
      atMs: T0_MS + n * everyMs,
      asker: askerOf(n),
      flight: `UA${1000 + n}`,
    }));
  };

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
  burstAsker: LookupAsker | ((n: number) => LookupAsker),
  opts: {
    updater?: boolean;
    who?: LookupAsker;
    againMs?: number;
    /** Another burst's calls in place of 1 Dec's (burstCalls). */
    shape?: (asker: LookupAsker | ((n: number) => LookupAsker)) => Call[];
    /** How many seconds a person arrives at; the burst's 230 by default. */
    seconds?: number;
  } = {}
): Promise<{ shedAt: number[]; reasons: Record<string, number> }> {
  const shedAt: number[] = [];
  const reasons: Record<string, number> = {};
  const who = opts.who ?? person;
  const shape = opts.shape ?? burstCalls;
  for (let second = 0; second < (opts.seconds ?? BURST_SEC); second++) {
    const atMs = T0_MS + second * 1000 + 500;
    const calls = [...shape(burstAsker), { atMs, asker: who, flight: "UA7" }];
    // The same flight asked again, as our page's own re-check does: kept only
    // when the first was refused, since a lookup given is joined, not repeated.
    if (opts.againMs) calls.push({ atMs: atMs + opts.againMs, asker: who, flight: "UA7" });
    const { outcomes } = await replay(calls, opts);
    const mine = outcomes.slice(calls.length - (opts.againMs ? 2 : 1));
    const got = mine.includes("asked") ? "asked" : mine[0];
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

  test("a person on our page gets a live lookup at any second of the burst past its first three lookups", async () => {
    const { shedAt, reasons } = await personAtEachSecond(burster);
    console.log(
      `burst replay, page lookup at each of ${BURST_SEC} seconds: ${JSON.stringify(reasons)}; shed at seconds [${shedAt.join(",")}]`
    );
    // Before the rule this replay shed the person at 17 of the 230 seconds.
    expect(shedAt).toEqual(OPENING_SECONDS);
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

  test("the mechanism, alone: past its first three, a caller that asks again as each lookup ends leaves the far place", async () => {
    const calls: Call[] = [
      { atMs: T0_MS, asker: burster, flight: "UA1" },
      { atMs: T0_MS, asker: burster, flight: "UA2" },
      // UA1 has answered: the third of a run takes the third place, as three
      // flights from any one address do.
      { atMs: T0_MS + FETCH_MS + 50, asker: burster, flight: "UA3" },
      // UA2 has answered and UA3 still waits for its slot: one in hand, three
      // taken. Before the rule this took the far place again, 3.7 s out.
      { atMs: T0_MS + MIN_REQUEST_INTERVAL + FETCH_MS + 50, asker: burster, flight: "UA4" },
      { atMs: T0_MS + MIN_REQUEST_INTERVAL + FETCH_MS + 100, asker: person, flight: "UA7" },
      { atMs: T0_MS + 2 * MIN_REQUEST_INTERVAL + 100, asker: burster, flight: "UA5" },
      // With nothing in hand it was once asked again, behind the person; but
      // it was refused a moment ago, so it takes only a slot free now
      // (REFUSED_HOLD_SEC), and the person's place stays the last taken.
      { atMs: T0_MS + 2 * MIN_REQUEST_INTERVAL + FETCH_MS + 50, asker: burster, flight: "UA6" },
    ];
    const { outcomes, askedAtMs } = await replay(calls);
    expect(outcomes).toEqual(["asked", "asked", "asked", "queue", "asked", "queue", "queue"]);
    expect(askedAtMs).toEqual([0, 2000, 4000, 6000]);

    const full = FR24_REQUEST_MAX_QUEUE_MS;
    const held = FR24_REQUEST_MAX_QUEUE_MS - MIN_REQUEST_INTERVAL;
    expect(lookupBudget.FULL_REACH_LOOKUPS).toBe(3);
    // The second and third lookup of a run, each with one in hand.
    expect(queueReachMs(SINGLE_ALLOWANCE, 1, 1)).toBe(full);
    expect(queueReachMs(SINGLE_ALLOWANCE, 1, 2)).toBe(full);
    // The fourth and every later one, until the share has refilled.
    expect(queueReachMs(SINGLE_ALLOWANCE, 1, 2.1)).toBe(held);
    expect(queueReachMs(SINGLE_ALLOWANCE, 1, 3)).toBe(held);
    expect(queueReachMs(SINGLE_ALLOWANCE, 1, SINGLE_ALLOWANCE.burst)).toBe(held);
    // Nothing in hand: any place, however much it has taken.
    expect(queueReachMs(SINGLE_ALLOWANCE, 0, SINGLE_ALLOWANCE.burst)).toBe(full);
  });

  test("a caller asking one flight at a time, as the store extension does, is asked as before", async () => {
    // Build 1.2.0 awaits each card before the next, so it never holds two and
    // the reach never narrows: six flights, each asked 100 ms after the last
    // answer, all get a lookup, one place apart.
    const calls: Call[] = [];
    for (let i = 0, at = 0; i < SINGLE_ALLOWANCE.burst; i++) {
      calls.push({ atMs: T0_MS + at, asker: burster, flight: `UA${i + 1}` });
      at = Math.max(at, i * MIN_REQUEST_INTERVAL) + FETCH_MS + 100;
    }
    const { outcomes, askedAtMs } = await replay(calls);
    expect(outcomes).toEqual(calls.map(() => "asked"));
    expect(askedAtMs).toEqual(calls.map((_, i) => i * MIN_REQUEST_INTERVAL));
    expect(new lookupBudget.LookupBudget().standing("api:nobody", SINGLE_ALLOWANCE, 0)).toEqual({
      inHand: 0,
      taken: 0,
    });
  });

  test("the flight updater's own place is the one thing that can still shut a person out, briefly", async () => {
    const { shedAt, reasons } = await personAtEachSecond(burster, { updater: true });
    console.log(
      `burst replay with the updater, page lookup at each of ${BURST_SEC} seconds: ${JSON.stringify(reasons)}; shed at seconds [${shedAt.join(",")}]`
    );
    // The updater waits as long as it must, so its place lands behind the
    // burst caller's: at the opening behind its first three (seconds 0 to 5),
    // later behind its two, for at most one place's length.
    // Before the rule this replay shed the person at 22 of the 230 seconds.
    expect(shedAt.length).toBeLessThanOrEqual(7);
  }, 120_000);
});

describe("hostile shapes of the same burst", () => {
  test("a burst that names itself our page is held the same way", async () => {
    // `page` is a referrer anyone can write; the share and the reach go by
    // the address and by what it holds, not by the name.
    const dressed: LookupAsker = { caller: "page", key: `api:${BURSTER}` };
    const { shedAt } = await personAtEachSecond(dressed);
    expect(shedAt).toEqual(OPENING_SECONDS);
  }, 120_000);

  test("a second address in the same burst no longer takes the place a person would have had", async () => {
    // Once stated, not solved: with each address mostly refused, neither's
    // share came into play, and the two held all three places. Now an
    // address refused a place that others' lookups held takes only a slot
    // free now, and leaves the later places to a person arriving. Asked past OPENING_SECONDS, which
    // the first three lookups fill from one address as from two.
    const half = burstCalls(splitOver(2));
    const calls = [...half, { atMs: T0_MS + 2_500, asker: person, flight: "UA7" }];
    const { outcomes } = await replay(calls);
    expect(outcomes[outcomes.length - 1]).toBe("asked");
  });

  test("many addresses are stopped by the bucket everyone shares, and FR24 is asked no more", async () => {
    // A new IPv4 address for every call: each has a full share, none ever
    // holds two. (A new IPv6 address in one /64 is the same caller: see the
    // /64 replay below.) What stops them is the fifteen a minute all callers share. None
    // of them was ever refused before it asked, as a person arriving was not,
    // so the hold on a refused address never comes into play: this is the
    // shape it leaves as it found it.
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

  for (const updater of [false, true]) {
    test(`split over 2, 3 or 10 addresses, the burst sheds a person no more often than from one${updater ? ", with the updater" : ""}`, async () => {
      // The look of 7 Dec, before the hold: with the updater, 67, 117 and 121
      // seconds of 230 against 7 from one address; without, 55, 117 and 126
      // against 2.
      const one = (await personAtEachSecond(burster, { updater })).shedAt.length;
      const split: Record<number, number> = {};
      for (const count of [2, 3, 10]) {
        split[count] = (await personAtEachSecond(splitOver(count), { updater })).shedAt.length;
      }
      console.log(
        `burst replay, page lookup at each of ${BURST_SEC} seconds${updater ? " with the updater" : ""}: one address ${one}, split ${JSON.stringify(split)}`
      );
      for (const count of [2, 3, 10]) expect(split[count]).toBeLessThanOrEqual(one);
    }, 120_000);
  }

  test("a person of the burst's own kind is not held for it: a store extension user during an api burst", async () => {
    // The store extension (1.2.0) asks as `api`, in the same dress as 1 Dec's
    // burst. Holding every lookup of the kind shed such a user more often than
    // no rule at all; the hold goes by what each address has done.
    const extensionUser: LookupAsker = { caller: "api", key: `api:${PERSON}` };
    const one = (await personAtEachSecond(burster, { updater: true, who: extensionUser })).shedAt
      .length;
    for (const count of [2, 3, 10]) {
      const { shedAt } = await personAtEachSecond(splitOver(count), {
        updater: true,
        who: extensionUser,
      });
      expect(shedAt.length).toBeLessThanOrEqual(one);
    }
  }, 120_000);

  test("a person refused once who asks again fares no worse against a split burst than against one address", async () => {
    // Our page asks again once it is open; a refused person is held like any
    // refused address, so the second ask takes only a slot free now. Before
    // the hold, with the updater, such a person lost both at 49, 102 and 108
    // seconds of 230 against 5 from one address.
    const one = (await personAtEachSecond(burster, { updater: true, againMs: 1_000 })).shedAt
      .length;
    for (const count of [2, 3, 10]) {
      const { shedAt } = await personAtEachSecond(splitOver(count), {
        updater: true,
        againMs: 1_000,
      });
      expect(shedAt.length).toBeLessThanOrEqual(one);
    }
  }, 120_000);

  test("a split burst that names itself our page is held the same way", async () => {
    const { shedAt } = await personAtEachSecond(splitOver(3, "page"), { updater: true });
    const one = (await personAtEachSecond(burster, { updater: true })).shedAt.length;
    expect(shedAt.length).toBeLessThanOrEqual(one);
  }, 120_000);

  test("a burst in our extension's dress sheds a person at most a second more than 1 Dec's own, from one address or split", async () => {
    // `client=ext-` is a parameter anyone can send, and buys the fan-out
    // allowance: three at once and a burst of 34. Before the hold, with the
    // updater, such a burst shed a person at 95 seconds of 230 from one
    // address and at 121 split over two, three or ten. From one address it
    // fills the queue with its own lookups, which says nothing about a
    // caller, so it went unheld between the refusals the updater's slot
    // brought on (34 seconds); refused for a long run it is held whatever it
    // holds (REFUSED_RUN_SEC, REFUSED_RUN_COUNT). Split, each address is
    // refused behind the others' places. Either way 5 against 1 Dec's own 4:
    // the opening seconds both shed, and one where the updater's slot lands
    // behind the held burst's two places. Held, a single caller takes only a
    // slot free now, and leaves that one.
    const own = (await personAtEachSecond(burster, { updater: true })).shedAt.length;
    const dressed: LookupAsker = { caller: "extension", key: `ext:${BURSTER}` };
    const one = (await personAtEachSecond(dressed, { updater: true })).shedAt.length;
    const split: Record<number, number> = {};
    for (const count of [2, 3, 10]) {
      split[count] = (
        await personAtEachSecond(splitOver(count, "extension"), { updater: true })
      ).shedAt.length;
    }
    console.log(
      `burst replay in our extension's dress, page lookup at each of ${BURST_SEC} seconds with the updater: one address ${one}, split ${JSON.stringify(split)}, 1 Dec's own ${own}`
    );
    expect(one).toBeLessThanOrEqual(own + 1);
    for (const count of [2, 3, 10]) expect(split[count]).toBeLessThanOrEqual(own + 1);
  }, 120_000);

  test("with nothing else refusing it, a burst in our extension's dress is held by its own long run", async () => {
    // Without the updater only the person's slot ever refuses it: nearly every
    // refusal finds the queue full of its own lookups, and once held, behind
    // its own slot. Before the long run counted, it shed a person at 85
    // seconds of 230; now only until its opening run has lasted
    // REFUSED_RUN_SEC, by when it has been refused far more than
    // REFUSED_RUN_COUNT times.
    const dressed: LookupAsker = { caller: "extension", key: `ext:${BURSTER}` };
    const { shedAt } = await personAtEachSecond(dressed);
    console.log(
      `burst replay in our extension's dress, no updater: shed at seconds [${shedAt.join(",")}]`
    );
    expect(shedAt.length).toBeLessThanOrEqual(lookupBudget.REFUSED_RUN_SEC + 1);
    expect(shedAt.filter((second) => second > lookupBudget.REFUSED_RUN_SEC)).toEqual([]);
  }, 120_000);

  test("a burst that keeps asking, with pauses or without, never leaves a person refused by the shared bucket", async () => {
    // Held at the queue, such a burst still takes every slot free now, and
    // each is one of the fifteen a minute everyone shares (FR24_REQUEST_BUCKET_PER_MIN).
    // Kept up past what that bucket holds, it emptied it, and a person was
    // refused by the bucket however well the queue held the burst. With the
    // updater, before the reserve (lookup-budget.ts, SHARED_RESERVE), a person
    // was shed at these seconds of 230, split over three addresses / in our
    // extension's dress from one / split in that dress:
    //   a call every 150 ms for 12 s, then 3.5 s quiet: 124 / 70 / 144
    //   45 calls 150 ms apart, then 3.5 s quiet:         97 / 63 / 145
    //   a call every 150 ms throughout:                 166 / 72 / 172
    // 1 Dec's own lumps left the bucket time to refill.
    const shapes = {
      "a call every 150 ms for 12 s, then 3.5 s quiet": pausing(150, 12_000, 3_500),
      "45 calls 150 ms apart, then 3.5 s quiet": pausing(150, 45 * 150, 3_500),
      "a call every 150 ms throughout": pausing(150, BURST_SEC * 1000, 0),
    };
    const dressed: LookupAsker = { caller: "extension", key: `ext:${BURSTER}` };
    const askers: Record<string, LookupAsker | ((n: number) => LookupAsker)> = {
      "one address": burster,
      "split over three": splitOver(3),
      "one address in our extension's dress": dressed,
      "split over three in that dress": splitOver(3, "extension"),
    };
    for (const [who, asker] of Object.entries(askers)) {
      const own = (await personAtEachSecond(asker, { updater: true })).shedAt.length;
      for (const [name, shape] of Object.entries(shapes)) {
        const { shedAt, reasons } = await personAtEachSecond(asker, { updater: true, shape });
        console.log(
          `burst replay, ${name}, ${who}, with the updater: a person shed at ${shedAt.length} of ${BURST_SEC} seconds ${JSON.stringify(reasons)}; 1 Dec's own ${own}`
        );
        expect(reasons.bucket ?? 0).toBe(0);
        // At most a second more than 1 Dec's own: split over three, the
        // pausing burst's 69th, where the updater's slot lands behind the held
        // burst's places, as it did before the reserve.
        expect(shedAt.length).toBeLessThanOrEqual(own + 1);
      }
    }
  }, 240_000);

  test("a caller in our extension's dress asking a flight every 2 s from one address is held by its pace", async () => {
    // Never refused, it was never held: once the updater's slots pushed its
    // places to the far end of the queue, it kept all three, and a person was
    // shed at 30 of these 70 seconds (lookup-budget.ts, PACED_RUN_ASKS); at
    // 2.1 s apart, 12. Asking a little faster than the slots, at 1.9 s, it
    // walks to the far end behind its own lookups, which the pace hold leaves
    // alone: 10, as before. Logged, not held.
    const seconds = 70;
    const own = (await personAtEachSecond(burster, { updater: true })).shedAt.length;
    const dressed: LookupAsker = { caller: "extension", key: `ext:${BURSTER}` };
    const counts: Record<string, number> = {};
    for (const everyMs of [2_000, 2_100]) {
      const { shedAt } = await personAtEachSecond(dressed, {
        updater: true,
        shape: steady(everyMs, 30),
        seconds,
      });
      counts[`${everyMs} ms`] = shedAt.length;
    }
    const faster = await personAtEachSecond(dressed, {
      updater: true,
      shape: steady(1_900, 30),
      seconds,
    });
    // Split over three addresses, each asks a flight every 6 s with nothing in
    // hand: three people, to any one address's past. Logged, not held.
    const split = await personAtEachSecond(splitOver(3, "extension"), {
      updater: true,
      shape: steady(2_000, 30),
      seconds,
    });
    console.log(
      `steady caller in our extension's dress, with the updater: a person shed at ${JSON.stringify(counts)} of ${seconds} seconds; at 1.9 s, ${faster.shedAt.length}; split over three at 2 s, ${split.shedAt.length}; 1 Dec's own ${own} of ${BURST_SEC}`
    );
    for (const shed of Object.values(counts)) expect(shed).toBeLessThanOrEqual(own);
  }, 120_000);

  for (const updater of [false, true]) {
    test(`a burst walking one IPv6 /64, a new address per call, is one caller: one share, one hold${updater ? ", with the updater" : ""}`, async () => {
      // A host is handed a whole /64 (RFC 3849's documentation range here)
      // and can take a new address for every call. Keyed by the full address,
      // each call came with a full share and no past to hold; by its /64 the
      // burst is the one caller it is, and is held as one.
      const address = (n: number) =>
        `2001:db8:7:1:${(n >> 16).toString(16)}:${(n & 0xffff).toString(16)}::1`;
      const walking = (n: number): LookupAsker => ({
        caller: "api",
        key: lookupShareKey("api", address(n)),
      });
      const byAddress = (n: number): LookupAsker => ({ caller: "api", key: `api:${address(n)}` });
      const one = await personAtEachSecond(burster, { updater });
      const walked = await personAtEachSecond(walking, { updater });
      const before = await personAtEachSecond(byAddress, { updater });
      console.log(
        `burst replay, a new address per call in one /64${updater ? " with the updater" : ""}: a person shed at ${walked.shedAt.length} of ${BURST_SEC} seconds, ${before.shedAt.length} keyed by full address, ${one.shedAt.length} from one IPv4 address`
      );
      expect(walked.shedAt).toEqual(one.shedAt);
      expect(walked.shedAt.length).toBeLessThan(before.shedAt.length);

      // Its share is one share: FR24 is asked for it no more than for one address.
      const fromOne = tally((await replay(burstCalls(burster), { updater })).outcomes);
      const fromWalk = tally((await replay(burstCalls(walking), { updater })).outcomes);
      expect(fromWalk).toEqual(fromOne);
    }, 240_000);
  }

  test("split over ten addresses, the burst is asked for no faster, and within the bucket", async () => {
    const { outcomes, askedAtMs } = await replay(burstCalls(splitOver(10)), { updater: true });
    const counts = tally(outcomes);
    console.log(`burst replay, split over ten addresses: ${JSON.stringify(counts)}`);
    const most =
      FR24_REQUEST_BUCKET_PER_MIN + Math.ceil((BURST_SEC * FR24_REQUEST_BUCKET_PER_MIN) / 60);
    expect(counts.asked).toBeLessThanOrEqual(most);
    const sorted = [...askedAtMs].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(MIN_REQUEST_INTERVAL);
    }
    expect(sorted.length).toBe(counts.asked);
  });

  test("our own extension and an assistant keep the whole queue: three cards at once", () => {
    for (const inHand of [0, 1, 2]) {
      for (const taken of [0, 2, 3, FAN_OUT_ALLOWANCE.burst]) {
        expect(queueReachMs(FAN_OUT_ALLOWANCE, inHand, taken)).toBe(FR24_REQUEST_MAX_QUEUE_MS);
      }
    }
    expect(FAN_OUT_ALLOWANCE.atOnce).toBe(QUEUE_PLACES);
  });

  test("an extension pass refused by its own cards is not held: its next pass gets all three places", async () => {
    // Build 2.x asks three cards at once and the next as each answers. Its
    // fourth card, with the second and third still waiting, finds the queue
    // full of its own lookups (SELF_FILLED_PLACES). Half a minute on, the
    // next pass of three is asked as the first was.
    const ext: LookupAsker = { caller: "extension", key: `ext:${PERSON}` };
    const card = (atMs: number, n: number): Call => ({ atMs, asker: ext, flight: `UA${n}` });
    const calls = [
      card(T0_MS, 1),
      card(T0_MS, 2),
      card(T0_MS, 3),
      card(T0_MS + FETCH_MS + 100, 4),
      card(T0_MS + 30_000, 5),
      card(T0_MS + 30_000, 6),
      card(T0_MS + 30_000, 7),
    ];
    const { outcomes, askedAtMs } = await replay(calls);
    expect(outcomes).toEqual(["asked", "asked", "asked", "queue", "asked", "asked", "asked"]);
    expect(askedAtMs).toEqual([0, 2000, 4000, 30_000, 32_000, 34_000]);
  });

  test("a store build user refused once is not held by its own pace: its next pass is asked as before", async () => {
    // Three slots of others' fill the queue, and the user's card is refused.
    // Ten seconds on, the queue is quiet, and its next pass asks card after
    // card, each 100 ms after the last answer: every card waits only behind
    // the user's own last slot, and is asked as it was before the hold.
    const store: LookupAsker = { caller: "api", key: `api:${PERSON}` };
    const calls: Call[] = [{ atMs: T0_MS + 100, asker: store, flight: "UA1" }];
    const passMs = T0_MS + 10_000;
    let at = 0;
    for (let i = 0; i < 7; i++) {
      calls.push({ atMs: passMs + at, asker: store, flight: `UA${i + 11}` });
      at = Math.max(at, i * MIN_REQUEST_INTERVAL) + FETCH_MS + 100;
    }
    const { outcomes, askedAtMs } = await replay(calls, { slotsAtMs: [T0_MS, T0_MS, T0_MS] });
    expect(outcomes).toEqual(["queue", ...Array(7).fill("asked")]);
    expect(askedAtMs).toEqual(calls.slice(1).map((_, i) => 10_000 + i * MIN_REQUEST_INTERVAL));
  });

  // Refused once with the queue full of others', then a pass every 15 s, each
  // beginning 100 ms after a job's slot, as the flight updater's. A refusal
  // behind a slot no caller took, or behind the caller's own with fewer than
  // its allowance less one in hand, was the hold's own doing and renews
  // nothing: a minute after the first refusal, the passes are asked as
  // before. Renewed, the caller stayed held for as long as it kept asking.
  const PASSES_MS = [15_000, 30_000, 45_000, 60_000, 75_000];
  const passCalls = (asker: LookupAsker, cards: number): Call[] => [
    { atMs: T0_MS + 100, asker, flight: "UA1" },
    ...PASSES_MS.flatMap((passMs, p) =>
      Array.from({ length: cards }, (_, c) => ({
        atMs: T0_MS + passMs + 100,
        asker,
        flight: `UA${100 + p * 10 + c}`,
      }))
    ),
  ];
  const passSlots = [T0_MS, T0_MS, T0_MS, ...PASSES_MS.map((passMs) => T0_MS + passMs)];

  test("a store build user refused once is held for that minute, not for as long as it asks", async () => {
    const store: LookupAsker = { caller: "api", key: `api:${PERSON}` };
    const { outcomes, askedAtMs } = await replay(passCalls(store, 1), { slotsAtMs: passSlots });
    expect(outcomes).toEqual(["queue", "queue", "queue", "queue", "asked", "asked"]);
    expect(askedAtMs.slice(-2)).toEqual([62_000, 77_000]);
  });

  test("an assistant refused once is held to two places for that minute, then given three again", async () => {
    // Three flights at once: held, the first is asked and the other two find
    // its slot ahead; unheld, the second is asked too, as before the hold.
    const assistant: LookupAsker = { caller: "mcp", key: `mcp:${PERSON}` };
    const { outcomes } = await replay(passCalls(assistant, 3), { slotsAtMs: passSlots });
    const held = ["asked", "queue", "queue"];
    const unheld = ["asked", "asked", "queue"];
    expect(outcomes).toEqual(["queue", ...held, ...held, ...held, ...unheld, ...unheld]);
  });

  test("a person refused once who asks two flights together every half minute is held for that minute", async () => {
    // Held, a person on our page takes only a slot free now, so the second of
    // two flights asked together finds the first's slot ahead. That refusal
    // is the hold's own doing, half a minute after the one that started it,
    // and renews nothing: from the minute on, both flights are asked.
    const page: LookupAsker = { caller: "page", key: `api:${PERSON}` };
    const calls: Call[] = [{ atMs: T0_MS + 100, asker: page, flight: "UA1" }];
    for (const [p, atMs] of [30_000, 60_000, 90_000].entries()) {
      calls.push({ atMs: T0_MS + atMs, asker: page, flight: `UA${10 + p * 2}` });
      calls.push({ atMs: T0_MS + atMs, asker: page, flight: `UA${11 + p * 2}` });
    }
    const { outcomes, askedAtMs } = await replay(calls, { slotsAtMs: [T0_MS, T0_MS, T0_MS] });
    expect(outcomes).toEqual(["queue", "asked", "queue", "asked", "asked", "asked", "asked"]);
    expect(askedAtMs.slice(-5)).toEqual([30_000, 60_000, 62_000, 90_000, 92_000]);
  });

  test("a store build user past its own share is not held once its share refills", async () => {
    // Build 1.2.0 asks one card at a time, 100 ms after each answer. Its
    // seventh card empties its share and the rest of a long pass are refused
    // by the share, which holds that caller back already. Its next pass,
    // half a minute on, waits behind someone else's slot as before.
    const store: LookupAsker = { caller: "api", key: `api:${PERSON}` };
    const calls: Call[] = [];
    let at = 0;
    for (let i = 0; i < 7; i++) {
      calls.push({ atMs: T0_MS + at, asker: store, flight: `UA${i + 1}` });
      at = Math.max(at, i * MIN_REQUEST_INTERVAL) + FETCH_MS + 100;
    }
    for (let i = 0; i < 13; i++) {
      calls.push({ atMs: T0_MS + at + i * 100, asker: store, flight: `UA${i + 11}` });
    }
    const nextPassMs = T0_MS + 43_000;
    calls.push({ atMs: nextPassMs, asker: store, flight: "UA31" });
    const { outcomes, askedAtMs } = await replay(calls, { slotsAtMs: [nextPassMs] });
    expect(outcomes.slice(0, 7)).toEqual(Array(7).fill("asked"));
    expect(outcomes.slice(7, 20)).toEqual(Array(13).fill("budget"));
    expect(outcomes[20]).toBe("asked");
    expect(askedAtMs[askedAtMs.length - 1]).toBe(43_000 + MIN_REQUEST_INTERVAL);
  });
});

describe("one address asking two or three flights together is no burst", () => {
  // Both legs of a connection, out and back, two people behind one address,
  // two tabs: each page asks once and never again, so a refused lookup is an
  // estimate kept. Every lookup here was given before the rule.
  const START_MS = T0_MS + 30_000;
  const flights = (count: number, gapMs: number): Call[] =>
    Array.from({ length: count }, (_, k) => ({
      atMs: START_MS + k * gapMs,
      asker: person,
      flight: `UA${k + 1}`,
    }));
  // Somebody else's slot, taken from this long before the first flight to
  // the same instant.
  const SLOT_BEFORE_MS = [0, 100, 500, 1000, 1500, 1900, 2000];

  for (const gapMs of [0, 500, 1000]) {
    test(`two flights ${gapMs} ms apart, behind a slot taken just before, both get a lookup`, async () => {
      for (const before of SLOT_BEFORE_MS) {
        const { outcomes, askedAtMs } = await replay(flights(2, gapMs), {
          slotsAtMs: [START_MS - before],
        });
        expect({ before, outcomes }).toEqual({ before, outcomes: ["asked", "asked"] });
        const first = START_MS - before + MIN_REQUEST_INTERVAL - T0_MS;
        expect(askedAtMs).toEqual([first, first + MIN_REQUEST_INTERVAL]);
      }
    });
  }

  test("two flights at any gap get both lookups with the updater or a slot every six seconds behind them", async () => {
    for (const everyMs of [UPDATER_EVERY_MS, 6_000]) {
      const slotsAtMs: number[] = [];
      for (let at = T0_MS + 1_000; at <= START_MS + 50_000; at += everyMs) slotsAtMs.push(at);
      for (const gapMs of [0, 100, 500, 1000, 1900]) {
        const refused: number[] = [];
        for (let offset = 0; offset < 45_000; offset += 500) {
          const calls = flights(2, gapMs).map((c) => ({ ...c, atMs: c.atMs + offset }));
          const { outcomes } = await replay(calls, { slotsAtMs });
          if (outcomes.some((o) => o !== "asked")) refused.push(offset);
        }
        expect({ everyMs, gapMs, refused }).toEqual({ everyMs, gapMs, refused: [] });
      }
    }
  }, 60_000);

  test("three flights half a second apart all get a lookup, one place apart", async () => {
    const { outcomes, askedAtMs } = await replay(flights(3, 500));
    expect(outcomes).toEqual(["asked", "asked", "asked"]);
    const first = START_MS - T0_MS;
    expect(askedAtMs).toEqual([first, first + 2000, first + 4000]);
  });

  test("three flights a second apart, and three with the first two at once, all get a lookup", async () => {
    expect((await replay(flights(3, 1000))).outcomes).toEqual(["asked", "asked", "asked"]);
    const calls = flights(3, 0);
    // The third page loads once the first has its answer.
    calls[2].atMs += FETCH_MS + 50;
    expect((await replay(calls)).outcomes).toEqual(["asked", "asked", "asked"]);
  });

  test("an address that was quiet for a while is a quiet caller again", async () => {
    // Three, then three more a minute later: the share has refilled.
    const later = flights(3, 500).map((c, k) => ({
      ...c,
      atMs: c.atMs + 60_000,
      flight: `UA${k + 11}`,
    }));
    const { outcomes } = await replay([...flights(3, 500), ...later]);
    expect(outcomes).toEqual(["asked", "asked", "asked", "asked", "asked", "asked"]);
  });
});

describe("what a caller holds as its next lookup arrives", () => {
  test("lookups taken are counted until the share refills them", () => {
    const budget = new lookupBudget.LookupBudget();
    const key = "api:198.51.100.23";
    for (let i = 0; i < 3; i++) expect(budget.take(key, FAN_OUT_ALLOWANCE, 100)).toBe(true);
    expect(budget.standing(key, FAN_OUT_ALLOWANCE, 100)).toEqual({ inHand: 3, taken: 3 });
    // One comes back every ten seconds.
    expect(budget.standing(key, FAN_OUT_ALLOWANCE, 110).taken).toBeCloseTo(2, 9);
    expect(budget.standing(key, FAN_OUT_ALLOWANCE, 400).taken).toBe(0);
  });

  test("a lookup refused a queue place is given back, and no longer counts as taken", () => {
    const budget = new lookupBudget.LookupBudget();
    const key = "api:198.51.100.23";
    budget.take(key, SINGLE_ALLOWANCE, 100);
    budget.take(key, SINGLE_ALLOWANCE, 100);
    budget.settle(key, { asked: false });
    expect(budget.standing(key, SINGLE_ALLOWANCE, 100)).toEqual({ inHand: 1, taken: 1 });
  });

  test("a refusal holds back the address refused, and nobody else, for a minute", () => {
    const budget = new lookupBudget.LookupBudget();
    const [refused, other] = ["api:203.0.113.1", "api:198.51.100.23"];
    for (const key of [refused, other]) {
      budget.take(key, SINGLE_ALLOWANCE, 100);
      budget.settle(key, { asked: false });
    }
    budget.refused(refused, 100);
    const held = (key: string, at: number) => budget.held(key, at, false);
    expect(held(refused, 100)).toBe(true);
    expect(held(refused, 99 + lookupBudget.REFUSED_HOLD_SEC)).toBe(true);
    expect(held(refused, 100 + lookupBudget.REFUSED_HOLD_SEC)).toBe(false);
    expect(held(other, 100)).toBe(false);
    expect(held("api:192.0.2.1", 100)).toBe(false);
    // Held, a caller leaves one place more, whatever it holds: one asking a
    // flight at a time takes only a slot free now, one that fans out two
    // places. Not held, as before.
    const heldReach = new Map([
      [SINGLE_ALLOWANCE, 0],
      [FAN_OUT_ALLOWANCE, MIN_REQUEST_INTERVAL],
    ]);
    for (const allowance of [SINGLE_ALLOWANCE, FAN_OUT_ALLOWANCE]) {
      for (const [inHand, taken] of [
        [0, 0],
        [1, 1],
        [2, 5],
      ]) {
        const reach = (held: boolean) =>
          lookupBudget.queueReachMs(
            allowance,
            { inHand, taken, held },
            FR24_REQUEST_MAX_QUEUE_MS,
            MIN_REQUEST_INTERVAL
          );
        expect(reach(true)).toBe(heldReach.get(allowance));
        expect(reach(false)).toBe(queueReachMs(allowance, inHand, taken));
      }
    }
  });

  test("a refusal holds back the whole /64 refused, and no other /64 or IPv4 address", () => {
    const budget = new lookupBudget.LookupBudget();
    const refused = lookupShareKey("api", "2001:db8:7:1::a");
    const sameHost = lookupShareKey("api", "2001:db8:7:1:ffff::b");
    const nextDoor = lookupShareKey("api", "2001:db8:7:2::a");
    const v4 = lookupShareKey("api", "203.0.113.7");
    for (const key of [refused, nextDoor, v4]) {
      budget.take(key, SINGLE_ALLOWANCE, 100);
      budget.settle(key, { asked: false });
    }
    budget.refused(refused, 100);
    expect(sameHost).toBe(refused);
    expect(budget.held(sameHost, 100, false)).toBe(true);
    expect(budget.held(sameHost, 100 + lookupBudget.REFUSED_HOLD_SEC, false)).toBe(false);
    expect(budget.held(nextDoor, 100, false)).toBe(false);
    expect(budget.held(v4, 100, false)).toBe(false);
  });

  test("people behind one /64 fare as people behind one IPv4 address do", async () => {
    // A household behind one /64 now shares one share and one hold, as a
    // household behind one IPv4 address always has. A phone is handed a /64
    // of its own, so a carrier's users are not pooled.
    const household = (key: (who: number) => string): Call[] => {
      const calls: Call[] = [];
      for (let i = 0; i < 24; i++) {
        const who = i % 2;
        calls.push({
          atMs: T0_MS + i * 5_000 + who * 700,
          asker: { caller: "page", key: key(who) },
          flight: `UA${2000 + i}`,
        });
      }
      return calls;
    };
    for (const updater of [false, true]) {
      const v6 = await replay(
        household((who) => lookupShareKey("api", `2001:db8:9:1::${who + 1}`)),
        {
          updater,
        }
      );
      const v4 = await replay(
        household(() => lookupShareKey("api", "198.51.100.40")),
        { updater }
      );
      expect(v6.outcomes).toEqual(v4.outcomes);
      expect(v6.askedAtMs).toEqual(v4.askedAtMs);
    }
  });

  test("a refusal the address brought on itself, holding two places, does not count", () => {
    // An extension pass's fourth card finds the queue full of its own first
    // three; that says nothing about anyone else's lookups.
    const budget = new lookupBudget.LookupBudget();
    const key = "ext:198.51.100.23";
    for (let i = 0; i < 3; i++) budget.take(key, FAN_OUT_ALLOWANCE, 100);
    budget.settle(key, { asked: true });
    expect(budget.standing(key, FAN_OUT_ALLOWANCE, 100).inHand).toBe(
      lookupBudget.SELF_FILLED_PLACES
    );
    budget.refused(key, 100);
    expect(budget.held(key, 100, false)).toBe(false);
    // With one in hand, the rest of the queue was others'.
    budget.settle(key, { asked: true });
    budget.refused(key, 101);
    expect(budget.held(key, 101, false)).toBe(true);
  });

  test("a held caller does not wait on itself: behind its own last slot it queues as before", () => {
    const budget = new lookupBudget.LookupBudget();
    const key = "api:198.51.100.23";
    budget.take(key, SINGLE_ALLOWANCE, 100);
    budget.settle(key, { asked: false });
    budget.refused(key, 100);
    // Refused just now: held, whoever took the last slot.
    expect(budget.held(key, 101, true)).toBe(true);
    // Quiet for OWN_TURN_QUIET_SEC, nothing in hand, its own slot last: the
    // next slot is spaced from its own, as a store extension pass's next card.
    const quiet = 100 + lookupBudget.OWN_TURN_QUIET_SEC;
    expect(budget.held(key, quiet, true)).toBe(false);
    // Someone else's slot last: held.
    expect(budget.held(key, quiet, false)).toBe(true);
    // A lookup still in hand: held.
    budget.take(key, SINGLE_ALLOWANCE, quiet);
    expect(budget.held(key, quiet, true)).toBe(true);
  });

  test("a held caller is not held again for a refusal its hold alone brought on", () => {
    const budget = new lookupBudget.LookupBudget();
    const [single, fanOut, paired, again, crowded] = [
      "api:198.51.100.23",
      "mcp:198.51.100.24",
      "api:198.51.100.25",
      "api:198.51.100.26",
      "api:198.51.100.27",
    ];
    for (const key of [single, fanOut, paired, again, crowded]) {
      const allowance = key === fanOut ? FAN_OUT_ALLOWANCE : SINGLE_ALLOWANCE;
      budget.take(key, allowance, 100);
      budget.settle(key, { asked: false });
      budget.refused(key, 100);
    }
    const late = 99 + lookupBudget.REFUSED_HOLD_SEC;
    const soon = 99 + lookupBudget.BURST_PACE_SEC;
    // Behind a job's slot, or its own with nothing in hand: no renewal.
    budget.refused(single, late, { lastSlotOwner: null });
    budget.refused(single, late, { lastSlotOwner: single });
    // A fan-out caller with one in hand behind its own: its ordinary pace.
    budget.take(fanOut, FAN_OUT_ALLOWANCE, late);
    budget.refused(fanOut, late, { lastSlotOwner: fanOut });
    // A single caller asking a second with its first in hand, long after it
    // was refused: a person asking two flights together. No renewal.
    budget.take(paired, SINGLE_ALLOWANCE, late);
    budget.refused(paired, late, { lastSlotOwner: paired });
    // The same within seconds of being refused, at a burst's pace: held again.
    budget.take(again, SINGLE_ALLOWANCE, soon);
    budget.refused(again, soon, { lastSlotOwner: again });
    // Behind another caller's slot: held again.
    budget.refused(crowded, late, { lastSlotOwner: single });
    const end = 100 + lookupBudget.REFUSED_HOLD_SEC;
    expect(budget.held(single, end, false)).toBe(false);
    expect(budget.held(fanOut, end, false)).toBe(false);
    expect(budget.held(paired, end, false)).toBe(false);
    expect(budget.held(again, end, false)).toBe(true);
    expect(budget.held(crowded, end, false)).toBe(true);
  });

  /** Two of its own in hand from `at`, as a pass holds between refusals: each refusal alone is its own doing. */
  const twoInHand = (budget: lookupBudget.LookupBudget, key: string, at: number) => {
    const inHand = budget.standing(key, FAN_OUT_ALLOWANCE, at).inHand;
    for (let i = inHand; i < FAN_OUT_ALLOWANCE.atOnce; i++) {
      expect(budget.take(key, FAN_OUT_ALLOWANCE, at)).toBe(true);
    }
    budget.settle(key, { asked: false });
  };

  test("a caller refused again and again for a long run is held, whatever it holds and whoever's slot it was behind", () => {
    const budget = new lookupBudget.LookupBudget();
    const key = "ext:203.0.113.7";
    twoInHand(budget, key, 100);
    const run = lookupBudget.REFUSED_RUN_SEC;
    // Refused more often than one pass could be over the run.
    const perSec = Math.ceil(lookupBudget.REFUSED_RUN_COUNT / run);
    for (let at = 100; at < 100 + run; at++) {
      for (let i = 0; i < perSec; i++) {
        budget.refused(key, at);
        budget.refused(key, at, { lastSlotOwner: key });
        budget.refused(key, at, { lastSlotOwner: null });
      }
      expect(budget.held(key, at, false)).toBe(false);
    }
    budget.refused(key, 100 + run, { lastSlotOwner: null });
    expect(budget.held(key, 100 + run, false)).toBe(true);
    // Held, it stays held while the run goes on, behind its own slot too.
    budget.refused(key, 100 + run + lookupBudget.REFUSED_RUN_GAP_SEC, { lastSlotOwner: key });
    const renewed = 100 + run + lookupBudget.REFUSED_RUN_GAP_SEC;
    expect(budget.held(key, renewed + lookupBudget.REFUSED_HOLD_SEC - 1, false)).toBe(true);
  });

  test("a run no more refused than one pass can be is no long run, however long it lasts", () => {
    // A pass on a slow connection: two cards in hand, the third refused card
    // after card, once a second.
    const budget = new lookupBudget.LookupBudget();
    const key = "ext:198.51.100.25";
    const count = lookupBudget.REFUSED_RUN_COUNT;
    expect(count).toBeGreaterThan(lookupBudget.REFUSED_RUN_SEC);
    for (let n = 0; n < count; n++) {
      twoInHand(budget, key, 100 + n);
      budget.refused(key, 100 + n);
      expect(budget.held(key, 100 + n, false)).toBe(false);
    }
    twoInHand(budget, key, 100 + count);
    budget.refused(key, 100 + count);
    expect(budget.held(key, 100 + count, false)).toBe(true);
  });

  test("a pause of more than REFUSED_RUN_GAP_SEC whole seconds ends a run", () => {
    const budget = new lookupBudget.LookupBudget();
    const [paused, steady] = ["ext:198.51.100.23", "ext:198.51.100.24"];
    // Refused as often as a burst is, so only the run's length decides.
    const refuse = (key: string, at: number) => {
      twoInHand(budget, key, at);
      for (let i = 0; i < lookupBudget.REFUSED_RUN_COUNT; i++) budget.refused(key, at);
    };
    const run = lookupBudget.REFUSED_RUN_SEC;
    const gap = lookupBudget.REFUSED_RUN_GAP_SEC;
    // Refused every `gap` seconds: one run.
    let at = 100;
    for (; at < 100 + run; at += gap) refuse(steady, at);
    expect(budget.held(steady, at - gap, false)).toBe(false);
    refuse(steady, at);
    expect(budget.held(steady, at, false)).toBe(true);
    // Refused for most of a run, quiet a moment longer, and again: two runs.
    for (at = 100; at < 100 + run - 1; at++) refuse(paused, at);
    const next = at - 1 + gap + 1;
    for (at = next; at < next + run; at++) refuse(paused, at);
    expect(budget.held(paused, at - 1, false)).toBe(false);
    refuse(paused, at);
    expect(budget.held(paused, at, false)).toBe(true);
  });

  test("an address refused lately is kept past the sweep, so its hold is not forgotten", () => {
    const budget = new lookupBudget.LookupBudget();
    const [refused, idle] = ["api:203.0.113.1", "api:203.0.113.2"];
    for (const key of [refused, idle]) {
      budget.take(key, SINGLE_ALLOWANCE, 100);
      budget.settle(key, { asked: false });
    }
    budget.refused(refused, 101);
    // A new caller a minute on sweeps: the idle share goes, the refused stays.
    budget.take("api:198.51.100.23", SINGLE_ALLOWANCE, 160);
    expect(budget.size).toBe(2);
    expect(budget.held(refused, 160, false)).toBe(true);
  });

  test("at the cap, a share kept only for its refusal goes like any idle one", () => {
    const budget = new lookupBudget.LookupBudget(3);
    const keys = ["api:203.0.113.1", "api:203.0.113.2", "api:203.0.113.3"];
    for (const key of keys) {
      budget.take(key, SINGLE_ALLOWANCE, 100);
      budget.settle(key, { asked: false });
      budget.refused(key, 100);
    }
    budget.take("api:198.51.100.23", SINGLE_ALLOWANCE, 101);
    expect(budget.size).toBe(1);
    expect(budget.held(keys[0], 101, false)).toBe(false);
  });

  test("a lookup that never reported back is not in hand, read the way take() counts it", () => {
    const budget = new lookupBudget.LookupBudget();
    const key = "api:198.51.100.23";
    budget.take(key, SINGLE_ALLOWANCE, 100);
    const stale = 100 + lookupBudget.LOOKUP_IN_HAND_MAX_SEC;
    expect(budget.standing(key, SINGLE_ALLOWANCE, stale).inHand).toBe(1);
    expect(budget.standing(key, SINGLE_ALLOWANCE, stale + 1).inHand).toBe(0);
    // Reading changed nothing: the claim that follows sees the same share.
    expect(budget.take(key, SINGLE_ALLOWANCE, stale + 1)).toBe(true);
    expect(budget.standing(key, SINGLE_ALLOWANCE, stale + 1).inHand).toBe(1);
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
