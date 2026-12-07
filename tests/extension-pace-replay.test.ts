/**
 * Our extension and assistants at their own pace, replayed against the hold
 * on a long run of refusals (lookup-budget.ts, REFUSED_RUN_SEC).
 *
 * The burst replay's calls come on a clock of their own. A real caller's come
 * on its answers: build 2.x asks three cards at once and each next card a
 * moment after one answers (CARD_CONCURRENCY, chrome-extension/content.js),
 * build 1.2.0 one card at a time, an assistant its flights together. A
 * refused card is answered at once, so a pass burns through what it cannot
 * have in seconds and is over. These replays drive each card by its answer
 * and hold two things: no ordinary shape keeps one caller refused for a long
 * run, and each gets the lookups it got before the run counted.
 *
 * FR24 is a stub behind the real queue rule (reserveFr24Slot) on a clock the
 * test owns. No outside host is reached.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  FR24_REQUEST_MAX_QUEUE_MS,
  cachedFlightAssignments,
  setAssignmentFetcher,
} from "../src/api/flight-verdict";
import {
  FR24_QUEUE_SHED_MESSAGE,
  Fr24UnavailableError,
  reserveFr24Slot,
  resetFr24SlotClock,
} from "../src/api/flightradar24-api";
import * as lookupBudget from "../src/api/lookup-budget";
import { type LookupAsker, asLookupAsker } from "../src/api/lookup-budget";
import { utc } from "./helpers";

const T0_MS = utc("2030-01-01T17:13:40Z") * 1000;
const TARGET = utc("2030-01-01T20:00:00Z");
// As the burst replay: FR24 answers in about a quarter of a second, and the
// flight updater asks for a tail every 22.5 s, waiting as long as it must.
const FETCH_MS = 250;
const UPDATER_EVERY_MS = 22_500;
// From one card's answer to the next card's ask: the content script, the
// service worker and back.
const NEXT_CARD_MS = 100;
// Chrome's pass runner starts a rerun this long after a pass that Google
// extended mid-pass (RERUN_DELAY_MS, chrome-extension/lib.js).
const RERUN_MS = 250;
const END_MS = T0_MS + 240_000;

type Outcome = "asked" | "budget" | "queue" | "bucket" | "breaker";
// At one instant: answers first, then others' slots, then callers, then the
// updater, as the burst replay orders them.
const ORDER = { answer: 0, slot: 1, call: 2, updater: 3 } as const;

interface Step {
  atMs: number;
  order: number;
  seq: number;
  run: () => void;
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

class Replay {
  nowMs = T0_MS;
  private steps: Step[] = [];
  private seq = 0;
  private flights = 0;
  /** Queue refusals by caller, in whole seconds. */
  private refusedSec = new Map<string, number[]>();

  constructor(opts: { updater?: boolean; slotsAtMs?: number[] } = {}) {
    resetFr24SlotClock();
    setAssignmentFetcher((_flight, _date, maxWaitMs = FR24_REQUEST_MAX_QUEUE_MS) => {
      const wait = reserveFr24Slot(this.nowMs, maxWaitMs);
      if (wait === null) return Promise.reject(new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE));
      return new Promise((resolve) =>
        this.at(this.nowMs + wait + FETCH_MS, ORDER.answer, () => resolve([]))
      );
    });
    if (opts.updater) {
      for (let at = T0_MS + 1_000; at <= END_MS; at += UPDATER_EVERY_MS) {
        this.at(at, ORDER.updater, () => void reserveFr24Slot(this.nowMs));
      }
    }
    for (const at of opts.slotsAtMs ?? []) {
      this.at(at, ORDER.slot, () => void reserveFr24Slot(this.nowMs));
    }
  }

  at(atMs: number, order: number, run: () => void): void {
    const step = { atMs, order, seq: this.seq++, run };
    let lo = 0;
    let hi = this.steps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const s = this.steps[mid];
      if (s.atMs < atMs || (s.atMs === atMs && s.order <= order)) lo = mid + 1;
      else hi = mid;
    }
    this.steps.splice(lo, 0, step);
  }

  /** One lookup asked now, for a flight nobody else asks. */
  ask(asker: LookupAsker, then: (outcome: Outcome) => void, flight?: string): void {
    const number = flight ?? `UA${1000 + this.flights++}`;
    asLookupAsker(asker, () =>
      cachedFlightAssignments(number, TARGET, Math.floor(this.nowMs / 1000))
    ).then(
      () => then("asked"),
      (err: Error) => {
        const outcome = err.message.replace("shed: ", "") as Outcome;
        if (outcome === "queue" && asker.key) {
          const secs = this.refusedSec.get(asker.key) ?? [];
          secs.push(Math.floor(this.nowMs / 1000));
          this.refusedSec.set(asker.key, secs);
        }
        then(outcome);
      }
    );
  }

  async run(): Promise<void> {
    for (let step = this.steps.shift(); step; step = this.steps.shift()) {
      this.nowMs = step.atMs;
      step.run();
      await drain();
    }
    await drain();
  }

  /** The longest run of queue refusals of any one caller, counted as the hold counts it. */
  longestRunSec(): number {
    let longest = 0;
    for (const secs of this.refusedSec.values()) {
      let from = secs[0];
      let last = secs[0];
      for (const sec of secs) {
        if (sec - last > lookupBudget.REFUSED_RUN_GAP_SEC) from = sec;
        last = sec;
        longest = Math.max(longest, sec - from);
      }
    }
    return longest;
  }
}

afterEach(() => setAssignmentFetcher(null));

/**
 * One pass: `cards` cards of `legs` lookups each, `lanes` at a time, each lane
 * asking its next card NEXT_CARD_MS after its card's last answer. `done` runs
 * once every lane has nothing left.
 */
function pass(
  replay: Replay,
  asker: LookupAsker,
  atMs: number,
  cards: number,
  outcomes: Outcome[],
  opts: { lanes?: number; legs?: number; done?: () => void } = {}
): void {
  const lanes = opts.lanes ?? 3;
  const legs = opts.legs ?? 1;
  let next = 0;
  let idle = 0;
  const lane = () => {
    if (next >= cards) {
      if (++idle === lanes) opts.done?.();
      return;
    }
    next++;
    let open = legs;
    for (let leg = 0; leg < legs; leg++) {
      replay.ask(asker, (outcome) => {
        outcomes.push(outcome);
        if (--open === 0) replay.at(replay.nowMs + NEXT_CARD_MS, ORDER.call, lane);
      });
    }
  };
  replay.at(atMs, ORDER.call, () => {
    for (let i = 0; i < lanes; i++) lane();
  });
}

/** `count` flights asked at one instant: an assistant's, or a person's tabs. */
function together(
  replay: Replay,
  asker: LookupAsker,
  atMs: number,
  count: number,
  outcomes: Outcome[]
): void {
  replay.at(atMs, ORDER.call, () => {
    for (let i = 0; i < count; i++) replay.ask(asker, (outcome) => outcomes.push(outcome));
  });
}

const every = (gapMs: number, fromMs = T0_MS) => {
  const out: number[] = [];
  for (let at = fromMs; at < END_MS - 30_000; at += gapMs) out.push(at);
  return out;
};

// TEST-NET addresses (RFC 5737): nobody's.
const ME = "198.51.100.23";
const NEIGHBOUR = "198.51.100.77";
const extension = (ip = ME): LookupAsker => ({ caller: "extension", key: `ext:${ip}` });
const store: LookupAsker = { caller: "api", key: `api:${ME}` };
const assistant: LookupAsker = { caller: "mcp", key: `mcp:${ME}` };
const page: LookupAsker = { caller: "page", key: `api:${ME}` };

const asked = (outcomes: Outcome[]) => outcomes.filter((o) => o === "asked").length;

/** Lookups asked of all asked, and the longest run, without and with the updater. */
async function both(
  setup: (replay: Replay, outcomes: Outcome[]) => void,
  slotsAtMs?: number[]
): Promise<{ lookups: string[]; longestRunSec: number }> {
  const lookups: string[] = [];
  let longestRunSec = 0;
  for (const updater of [false, true]) {
    const replay = new Replay({ updater, slotsAtMs });
    const outcomes: Outcome[] = [];
    setup(replay, outcomes);
    await replay.run();
    lookups.push(`${asked(outcomes)} of ${outcomes.length}`);
    longestRunSec = Math.max(longestRunSec, replay.longestRunSec());
  }
  return { lookups, longestRunSec };
}

describe("our extension and assistants at their own pace", () => {
  // Each count is what the shape got on the rule before refusal runs counted
  // (pull request #597), without and with the updater.
  const SHAPES: [string, (replay: Replay, outcomes: Outcome[]) => void, string[]][] = [
    [
      "a 2.x user, a six-card pass every 15 s",
      (r, o) => {
        for (const at of every(15_000)) pass(r, extension(), at, 6, o);
      },
      ["42 of 84", "42 of 84"],
    ],
    [
      "a 2.x user, four two-leg cards every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 4, o, { legs: 2 });
      },
      ["21 of 56", "21 of 56"],
    ],
    [
      "a 2.x user, a forty-card pass every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 40, o);
      },
      ["35 of 280", "21 of 280"],
    ],
    [
      "a 2.x user, a forty-card pass and two reruns, then six-card passes",
      (r, o) => {
        const run = (at: number, left: number) =>
          pass(r, extension(), at, 40, o, {
            done: () => left > 0 && run(r.nowMs + RERUN_MS, left - 1),
          });
        run(T0_MS, 2);
        for (const at of every(15_000, T0_MS + 30_000)) pass(r, extension(), at, 6, o);
      },
      ["49 of 192", "38 of 192"],
    ],
    [
      "an assistant asking three flights together every 20 s",
      (r, o) => {
        for (const at of every(20_000)) together(r, assistant, at, 3, o);
      },
      ["33 of 33", "32 of 33"],
    ],
    [
      "a 1.2.0 user, ten cards one at a time every 15 s",
      (r, o) => {
        for (const at of every(15_000)) pass(r, store, at, 10, o, { lanes: 1 });
      },
      ["25 of 140", "25 of 140"],
    ],
    [
      "a person with three tabs every 30 s",
      (r, o) => {
        for (const at of every(30_000)) together(r, page, at, 3, o);
      },
      ["14 of 21", "14 of 21"],
    ],
    [
      "five 2.x users behind one address, ten-card passes each every 12 s",
      (r, o) => {
        for (let user = 0; user < 5; user++) {
          for (const at of every(12_000, T0_MS + user * 2_400)) pass(r, extension(), at, 10, o);
        }
      },
      ["54 of 880", "54 of 880"],
    ],
    [
      "two heavy 2.x users, six-card passes each every 15 s, 5 s apart",
      (r, o) => {
        for (let p = 0; p < 6; p++) {
          pass(r, extension(), T0_MS + p * 15_000, 6, o);
          pass(r, extension(NEIGHBOUR), T0_MS + 5_000 + p * 15_000, 6, o);
        }
      },
      ["30 of 72", "25 of 72"],
    ],
  ];

  for (const [name, setup, before] of SHAPES) {
    test(`${name}: no long run, and the lookups it got before`, async () => {
      const { lookups, longestRunSec } = await both(setup);
      console.log(
        `extension pace, ${name}: ${lookups.join(" / ")}, longest run ${longestRunSec} s`
      );
      expect(longestRunSec).toBeLessThan(lookupBudget.REFUSED_RUN_SEC);
      expect(lookups).toEqual(before);
    }, 60_000);
  }

  // Refused once with the queue full of others' slots, then a pass every 15 s.
  const REFUSED_ONCE: [
    string,
    LookupAsker,
    (r: Replay, at: number, o: Outcome[]) => void,
    string,
  ][] = [
    ["a 2.x user", extension(), (r, at, o) => pass(r, extension(), at, 6, o), "15 of 37"],
    ["an assistant", assistant, (r, at, o) => together(r, assistant, at, 3, o), "15 of 19"],
    ["a 1.2.0 user", store, (r, at, o) => pass(r, store, at, 10, o, { lanes: 1 }), "13 of 61"],
  ];
  for (const [who, asker, onePass, before] of REFUSED_ONCE) {
    test(`${who} refused once is held for its minute as before`, async () => {
      const { lookups, longestRunSec } = await both(
        (r, o) => {
          r.at(T0_MS + 100, ORDER.call, () => r.ask(asker, (outcome) => o.push(outcome)));
          for (let p = 1; p <= 6; p++) onePass(r, T0_MS + p * 15_000, o);
        },
        [T0_MS, T0_MS, T0_MS]
      );
      console.log(
        `extension pace, ${who} refused once: ${lookups.join(" / ")}, longest run ${longestRunSec} s`
      );
      expect(longestRunSec).toBeLessThan(lookupBudget.REFUSED_RUN_SEC);
      expect(lookups).toEqual([before, before]);
    }, 60_000);
  }

  test("a person beside a 2.x user doing a forty-card pass every 30 s is shed as before", async () => {
    // At each second of 230, with the updater: 12 seconds shed, 42 before the
    // hold on a refused address.
    let shed = 0;
    for (let second = 0; second < 230; second++) {
      const replay = new Replay({ updater: true });
      for (const at of every(30_000)) pass(replay, extension(NEIGHBOUR), at, 40, []);
      const mine: Outcome[] = [];
      replay.at(T0_MS + second * 1000 + 500, ORDER.call, () =>
        replay.ask(page, (outcome) => mine.push(outcome), "UA7")
      );
      await replay.run();
      if (!mine.includes("asked")) shed++;
    }
    console.log(`extension pace, a person beside a heavy 2.x user: shed ${shed}`);
    expect(shed).toBe(12);
  }, 120_000);

  test("a pass that Google extends five times is the one shape that runs long, and it pays one lookup", async () => {
    // 240 cards in a row: Google appended forty more flights during each of
    // five passes. With the updater its refusals run past REFUSED_RUN_SEC,
    // so it is held for a minute and a later pass loses a card: 43 lookups
    // where it got 44. Without the updater it gets what it got before.
    const { lookups, longestRunSec } = await both((r, o) => {
      const run = (at: number, left: number) =>
        pass(r, extension(), at, 40, o, {
          done: () => left > 0 && run(r.nowMs + RERUN_MS, left - 1),
        });
      run(T0_MS, 5);
      for (const at of every(15_000, T0_MS + 30_000)) pass(r, extension(), at, 6, o);
    });
    console.log(
      `extension pace, a pass and five reruns: ${lookups.join(" / ")}, longest run ${longestRunSec} s`
    );
    expect(longestRunSec).toBeGreaterThanOrEqual(lookupBudget.REFUSED_RUN_SEC);
    expect(lookups).toEqual(["53 of 312", "43 of 312"]);
  }, 60_000);
});
