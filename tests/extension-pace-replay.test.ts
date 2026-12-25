/**
 * Our extension and assistants at their own pace, replayed against the hold
 * on a long run of refusals (lookup-budget.ts, REFUSED_RUN_SEC and
 * REFUSED_RUN_COUNT).
 *
 * The burst replay's calls come on a clock of their own. A real caller's come
 * on its answers: build 2.x asks three cards at once and each next card a
 * moment after one answers (CARD_CONCURRENCY, chrome-extension/content.js),
 * build 1.2.0 one card at a time, an assistant its flights together. A
 * refused card is answered at once and not asked again, so a pass burns
 * through what it cannot have and is over in seconds; that is why build 2.x's
 * lookups wait their turn (lookup-budget.ts, EXTENSION_ALLOWANCE). These
 * replays drive each card by its answer and hold three things: no ordinary
 * shape keeps one caller refused for a long run, each gets the lookups pinned
 * here, and build 2.x gets what 1.2.0 gets without costing a person more.
 *
 * FR24 is a stub behind the real queue rules (reserveFr24Slot,
 * claimFr24SlotInTurn) on a clock the test owns. No outside host is reached.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  FR24_REQUEST_DEADLINE_MS,
  cachedFlightAssignments,
  setAssignmentFetcher,
} from "../src/api/flight-verdict";
import {
  FR24_QUEUE_SHED_MESSAGE,
  Fr24UnavailableError,
  MIN_REQUEST_INTERVAL,
  claimFr24SlotInTurn,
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
// service worker, and the round trip to us. 100 ms is a near connection;
// another continent is 300 ms, satellite or a plane's wifi half a second to
// a second.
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
  run: () => void;
}

/** A caller's longest run of queue refusals, counted as the hold counts it (inLongRun). */
interface Run {
  sec: number;
  refusals: number;
  /** REFUSED_RUN_SEC or longer with more than REFUSED_RUN_COUNT refusals, at any point. */
  long: boolean;
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

class Replay {
  nowMs = T0_MS;
  readonly nextCardMs: number;
  private steps: Step[] = [];
  private flights = 0;
  /** Queue refusals by caller, in whole seconds. */
  private refusedSec = new Map<string, number[]>();
  /** The longest the updater waited for its slot. */
  updaterWaitMs = 0;
  /** When FR24 was asked for a caller, and the longest any of them waited for it. */
  readonly askedAtMs: number[] = [];
  longestWaitMs = 0;

  constructor(
    opts: {
      updater?: boolean;
      /** The updater's first slot and the last moment it may ask, from T0. */
      updaterFromMs?: number;
      updaterToMs?: number;
      slotsAtMs?: number[];
      nextCardMs?: number;
    } = {}
  ) {
    this.nextCardMs = opts.nextCardMs ?? NEXT_CARD_MS;
    resetFr24SlotClock();
    setAssignmentFetcher(async (_flight, _date, maxWaitMs, turnMs) => {
      const askedMs = this.nowMs;
      const wait = turnMs
        ? await claimFr24SlotInTurn(turnMs, maxWaitMs, {
            now: () => this.nowMs,
            sleep: (ms) =>
              new Promise((resolve) => this.at(this.nowMs + ms, ORDER.slot, () => resolve())),
          })
        : reserveFr24Slot(this.nowMs, maxWaitMs);
      if (wait === null) throw new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE);
      this.askedAtMs.push(this.nowMs + wait);
      this.longestWaitMs = Math.max(this.longestWaitMs, this.nowMs + wait - askedMs);
      return new Promise((resolve) =>
        this.at(this.nowMs + wait + FETCH_MS, ORDER.answer, () => resolve([]))
      );
    });
    if (opts.updater) {
      const to = opts.updaterToMs === undefined ? END_MS : T0_MS + opts.updaterToMs;
      for (let at = T0_MS + (opts.updaterFromMs ?? 1_000); at <= to; at += UPDATER_EVERY_MS) {
        this.at(at, ORDER.updater, () => {
          this.updaterWaitMs = Math.max(this.updaterWaitMs, reserveFr24Slot(this.nowMs) ?? 0);
        });
      }
    }
    for (const at of opts.slotsAtMs ?? []) {
      this.at(at, ORDER.slot, () => void reserveFr24Slot(this.nowMs));
    }
  }

  at(atMs: number, order: number, run: () => void): void {
    const step = { atMs, order, run };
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

  longestRun(): Run {
    const longest: Run = { sec: 0, refusals: 0, long: false };
    for (const secs of this.refusedSec.values()) {
      let from = secs[0];
      let last = secs[0];
      let refusals = 0;
      for (const sec of secs) {
        if (sec - last > lookupBudget.REFUSED_RUN_GAP_SEC) {
          from = sec;
          refusals = 0;
        }
        last = sec;
        refusals++;
        longest.sec = Math.max(longest.sec, sec - from);
        longest.refusals = Math.max(longest.refusals, refusals);
        if (sec - from >= lookupBudget.REFUSED_RUN_SEC && refusals > lookupBudget.REFUSED_RUN_COUNT)
          longest.long = true;
      }
    }
    return longest;
  }
}

afterEach(() => setAssignmentFetcher(null));

/**
 * One pass: `cards` cards of `legs` lookups each, `lanes` at a time, each lane
 * asking its next card the replay's nextCardMs after its card's last answer.
 * `done` runs once every lane has nothing left.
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
        if (--open === 0) replay.at(replay.nowMs + replay.nextCardMs, ORDER.call, lane);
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
  opts: { slotsAtMs?: number[]; nextCardMs?: number } = {}
): Promise<{ lookups: string[]; run: Run }> {
  const lookups: string[] = [];
  const run: Run = { sec: 0, refusals: 0, long: false };
  for (const updater of [false, true]) {
    const replay = new Replay({ updater, ...opts });
    const outcomes: Outcome[] = [];
    setup(replay, outcomes);
    await replay.run();
    lookups.push(`${asked(outcomes)} of ${outcomes.length}`);
    const longest = replay.longestRun();
    run.sec = Math.max(run.sec, longest.sec);
    run.refusals = Math.max(run.refusals, longest.refusals);
    run.long ||= longest.long;
  }
  return { lookups, run };
}

const described = (run: Run) => `longest run ${run.sec} s, ${run.refusals} refusals`;

/** A pass, and `reruns` more as Chrome's pass runner starts them, each RERUN_MS after the last. */
function passAndReruns(
  replay: Replay,
  asker: LookupAsker,
  atMs: number,
  reruns: number,
  outcomes: Outcome[]
): void {
  const run = (at: number, left: number) =>
    pass(replay, asker, at, 40, outcomes, {
      done: () => left > 0 && run(replay.nowMs + RERUN_MS, left - 1),
    });
  run(atMs, reruns);
}

describe("our extension and assistants at their own pace", () => {
  // Each count is without and with the updater. An assistant's, a person's and
  // 1.2.0's are what the shape got on the rule before refusal runs counted
  // (pull request #597). A 2.x user's are from when its lookups began to wait
  // their turn. Before, in the order below: 42, 21, 35 and 21, 49 and 38, 54,
  // 30 and 25. It loses where it asked for more than sixteen in a row: 35 in
  // four minutes is what 1.2.0 gets too, and all of its own first cards'.
  // A shape marked `long` may run long: five 2.x users keep the line full, and a
  // hold costs a caller that waits its turn nothing but the bucket's reserve.
  const SHAPES: [
    string,
    (replay: Replay, outcomes: Outcome[]) => void,
    string[],
    { long: true }?,
  ][] = [
    [
      "a 2.x user, a six-card pass every 15 s",
      (r, o) => {
        for (const at of every(15_000)) pass(r, extension(), at, 6, o);
      },
      ["35 of 84", "35 of 84"],
    ],
    [
      "a 2.x user, four two-leg cards every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 4, o, { legs: 2 });
      },
      ["34 of 56", "34 of 56"],
    ],
    [
      "a 2.x user, a forty-card pass every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 40, o);
      },
      ["34 of 280", "34 of 280"],
    ],
    [
      "a 2.x user, a forty-card pass and two reruns, then six-card passes",
      (r, o) => {
        passAndReruns(r, extension(), T0_MS, 2, o);
        for (const at of every(15_000, T0_MS + 30_000)) pass(r, extension(), at, 6, o);
      },
      ["35 of 192", "35 of 192"],
    ],
    [
      "an assistant asking three flights together every 20 s",
      (r, o) => {
        for (const at of every(20_000)) together(r, assistant, at, 3, o);
      },
      ["33 of 33", "32 of 33"],
    ],
    [
      "an assistant's address shared by many, three flights together every 2 s for a minute",
      (r, o) => {
        for (let at = T0_MS; at < T0_MS + 60_000; at += 2_000) together(r, assistant, at, 3, o);
      },
      // Its share, not the queue, refuses the rest. Past its first three it
      // leaves the shared bucket's reserve (SHARED_RESERVE), which nobody
      // arrives to take: 29 before the reserve.
      ["27 of 90", "27 of 90"],
    ],
    [
      "a 1.2.0 user, ten cards one at a time every 15 s",
      (r, o) => {
        for (const at of every(15_000)) pass(r, store, at, 10, o, { lanes: 1 });
      },
      // Its share alone refuses the rest: 25 at six in a row.
      ["35 of 140", "35 of 140"],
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
      ["36 of 880", "36 of 880"],
      { long: true },
    ],
    [
      "two heavy 2.x users, six-card passes each every 15 s, 5 s apart",
      (r, o) => {
        for (let p = 0; p < 6; p++) {
          pass(r, extension(), T0_MS + p * 15_000, 6, o);
          pass(r, extension(NEIGHBOUR), T0_MS + 5_000 + p * 15_000, 6, o);
        }
      },
      ["33 of 72", "33 of 72"],
    ],
  ];

  for (const [name, setup, before, may] of SHAPES) {
    test(`${name}: ${may ? "" : "no long run, and "}the lookups pinned here`, async () => {
      const { lookups, run } = await both(setup);
      console.log(`extension pace, ${name}: ${lookups.join(" / ")}, ${described(run)}`);
      if (!may) expect(run.long).toBe(false);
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
    ["a 2.x user", extension(), (r, at, o) => pass(r, extension(), at, 6, o), "24 of 37"],
    ["an assistant", assistant, (r, at, o) => together(r, assistant, at, 3, o), "15 of 19"],
    ["a 1.2.0 user", store, (r, at, o) => pass(r, store, at, 10, o, { lanes: 1 }), "23 of 61"],
  ];
  for (const [who, asker, onePass, before] of REFUSED_ONCE) {
    test(`${who} refused once: no long run, and the lookups it got before`, async () => {
      const { lookups, run } = await both(
        (r, o) => {
          r.at(T0_MS + 100, ORDER.call, () => r.ask(asker, (outcome) => o.push(outcome)));
          for (let p = 1; p <= 6; p++) onePass(r, T0_MS + p * 15_000, o);
        },
        { slotsAtMs: [T0_MS, T0_MS, T0_MS] }
      );
      console.log(`extension pace, ${who} refused once: ${lookups.join(" / ")}, ${described(run)}`);
      expect(run.long).toBe(false);
      expect(lookups).toEqual([before, before]);
    }, 60_000);
  }

  test("a person beside a 2.x user doing a forty-card pass every 30 s is never shed", async () => {
    // At each second of 230, with the updater. It was 12 seconds while a 2.x
    // user's own lookups filled the queue.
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
    expect(shed).toBe(0);
  }, 120_000);

  test("a pass that Google extends five times is no long run", async () => {
    // 240 cards in a row: Google appended forty more flights during each of
    // five passes. While its cards were refused a place, its refusals ran long
    // and it was held for a minute. Now its share alone ends it.
    const { lookups, run } = await both((r, o) => {
      passAndReruns(r, extension(), T0_MS, 5, o);
      for (const at of every(15_000, T0_MS + 30_000)) pass(r, extension(), at, 6, o);
    });
    console.log(
      `extension pace, a pass and five reruns: ${lookups.join(" / ")}, ${described(run)}`
    );
    expect(run.long).toBe(false);
    expect(lookups).toEqual(["35 of 312", "35 of 312"]);
  }, 60_000);
});

describe("callers that empty the shared bucket between them", () => {
  // Fifteen lookups a minute are shared by everyone, and callers past their
  // first three leave the last SHARED_RESERVE to a caller arriving. When
  // nobody arrives, those are lookups the heavy callers did not get: at most
  // SHARED_RESERVE between them. Before the reserve the three assistants got
  // 66, without and with the updater.
  const OTHER = "198.51.100.88";
  const SHAPES: [string, (replay: Replay, outcomes: Outcome[]) => void, string[]][] = [
    [
      "three heavy 2.x users, forty-card passes each every 30 s, 7 s apart",
      (r, o) => {
        for (const at of every(30_000)) {
          pass(r, extension(), at, 40, o);
          pass(r, extension(NEIGHBOUR), at + 7_000, 40, o);
          pass(r, extension(OTHER), at + 14_000, 40, o);
        }
      },
      ["61 of 840", "61 of 840"],
    ],
    [
      "three assistants, three flights together each every 5 s",
      (r, o) => {
        for (const at of every(5_000)) {
          together(r, { caller: "mcp", key: `mcp:${ME}` }, at, 3, o);
          together(r, { caller: "mcp", key: `mcp:${NEIGHBOUR}` }, at + 1_000, 3, o);
          together(r, { caller: "mcp", key: `mcp:${OTHER}` }, at + 2_000, 3, o);
        }
      },
      ["64 of 378", "64 of 378"],
    ],
  ];
  for (const [name, setup, after] of SHAPES) {
    test(`${name}: the reserve's lookups fewer between them at most`, async () => {
      const { lookups } = await both(setup);
      console.log(`extension pace, ${name}: ${lookups.join(" / ")}`);
      expect(lookups).toEqual(after);
    }, 60_000);
  }
});

describe("our extension on a slower connection", () => {
  // Each card waits on the round trip to us, so a pass lasts longer. When a 2.x
  // user's cards were refused a place, that decided how many it got: 36 to 53
  // of a forty-card pass a minute, 23 of them at half a second a card with the
  // updater. Now the wait is for its turn, and the pace hardly matters.
  // Each count is without and with the updater, at 300, 500 and 1000 ms a card.
  const LONE: [string, (replay: Replay, outcomes: Outcome[]) => void, string[][]][] = [
    [
      "a six-card pass every 15 s",
      (r, o) => {
        for (const at of every(15_000)) pass(r, extension(), at, 6, o);
      },
      [
        ["35 of 84", "35 of 84"],
        ["35 of 84", "35 of 84"],
        ["35 of 84", "35 of 84"],
      ],
    ],
    [
      "four two-leg cards every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 4, o, { legs: 2 });
      },
      [
        ["34 of 56", "34 of 56"],
        ["34 of 56", "34 of 56"],
        ["34 of 56", "34 of 56"],
      ],
    ],
    [
      "a forty-card pass every 60 s",
      (r, o) => {
        for (const at of every(60_000)) pass(r, extension(), at, 40, o);
      },
      [
        ["34 of 160", "35 of 160"],
        ["35 of 160", "35 of 160"],
        ["35 of 160", "35 of 160"],
      ],
    ],
    [
      "a forty-card pass every 30 s",
      (r, o) => {
        for (const at of every(30_000)) pass(r, extension(), at, 40, o);
      },
      [
        ["34 of 280", "34 of 280"],
        ["34 of 280", "34 of 280"],
        ["35 of 280", "35 of 280"],
      ],
    ],
  ];
  [300, 500, 1_000].forEach((nextCardMs, pace) => {
    for (const [name, setup, before] of LONE) {
      test(`a 2.x user at ${nextCardMs} ms a card, ${name}: no long run, and the same lookups at any pace`, async () => {
        const { lookups, run } = await both(setup, { nextCardMs });
        console.log(
          `extension at ${nextCardMs} ms a card, ${name}: ${lookups.join(" / ")}, ${described(run)}`
        );
        expect(run.long).toBe(false);
        expect(lookups).toEqual(before[pace]);
      }, 60_000);
    }
  });

  test("passes back to back from one address are no long run", async () => {
    // At half a second a card, a forty-card pass that Google extends once or
    // twice was refused a place for 20 seconds, 69 times. Now never.
    const extended = (reruns: number) => (r: Replay, o: Outcome[]) => {
      passAndReruns(r, extension(), T0_MS, reruns, o);
      for (const at of every(15_000, T0_MS + 60_000)) pass(r, extension(), at, 6, o);
    };
    const once = await both(extended(1), { nextCardMs: 500 });
    const twice = await both(extended(2), { nextCardMs: 500 });
    console.log(
      `extension at 500 ms a card, a pass extended once: ${once.lookups.join(" / ")}, ${described(once.run)}; twice: ${twice.lookups.join(" / ")}, ${described(twice.run)}`
    );
    expect(once.run.refusals).toBe(0);
    expect(twice.run.refusals).toBe(0);
    expect(once.lookups).toEqual(["35 of 140", "35 of 140"]);
    expect(twice.lookups).toEqual(["35 of 180", "35 of 180"]);
  }, 60_000);

  test("users behind one address that keep the line full get one address's share", async () => {
    // Held or not, one of them is always next in line: together they get what
    // one user with as many cards does.
    const together = await both(
      (r, o) => {
        pass(r, extension(), T0_MS, 40, o);
        pass(r, extension(), T0_MS + 300, 40, o);
        for (const at of every(15_000, T0_MS + 60_000)) {
          pass(r, extension(), at, 6, o);
          pass(r, extension(), at + 4_000, 6, o);
        }
      },
      { nextCardMs: 500 }
    );
    const five = await both(
      (r, o) => {
        for (let user = 0; user < 5; user++) {
          for (const at of every(12_000, T0_MS + user * 2_400)) pass(r, extension(), at, 10, o);
        }
      },
      { nextCardMs: 500 }
    );
    console.log(
      `extension at 500 ms a card, two users starting forty cards together: ${together.lookups.join(" / ")}, ${described(together.run)}; five users: ${five.lookups.join(" / ")}, ${described(five.run)}`
    );
    expect(together.lookups).toEqual(["35 of 200", "35 of 200"]);
    expect(five.lookups).toEqual(["36 of 880", "36 of 880"]);
  }, 60_000);
});

describe("one search with build 2.5.0 and with 1.2.0", () => {
  // Every flight on the page needs a live lookup, as in a search for the next
  // three days. Refused at the queue, 2.5.0 got three or four of ten.
  // The updater's slot falls anywhere in the search, so each is played at
  // eighteen points of its round.
  const ROUND = Array.from({ length: 18 }, (_, i) => i * 1_250);
  type Search = (replay: Replay, outcomes: Outcome[]) => void;
  const build250 =
    (cards: number, legs = 1): Search =>
    (r, o) =>
      pass(r, extension(), T0_MS, cards, o, { legs });
  // One flight a card, one card at a time, a connection's first flight only.
  const build120 =
    (cards: number): Search =>
    (r, o) =>
      pass(r, store, T0_MS, cards, o, { lanes: 1 });

  async function search(play: Search) {
    const got: number[] = [];
    let longestWaitMs = 0;
    let closestMs = Number.POSITIVE_INFINITY;
    for (const updaterFromMs of ROUND) {
      const replay = new Replay({ updater: true, updaterFromMs, updaterToMs: 60_000 });
      const outcomes: Outcome[] = [];
      play(replay, outcomes);
      await replay.run();
      got.push(asked(outcomes));
      longestWaitMs = Math.max(longestWaitMs, replay.longestWaitMs);
      replay.askedAtMs.forEach((at, i, all) => {
        if (i > 0) closestMs = Math.min(closestMs, at - all[i - 1]);
      });
    }
    return { fewest: Math.min(...got), most: Math.max(...got), longestWaitMs, closestMs };
  }

  for (const flights of [3, 6, 10, 13, 16]) {
    test(`${flights} flights: 2.5.0 gets them all, as 1.2.0 does, and FR24 is asked no faster`, async () => {
      const now = await search(build250(flights));
      const old = await search(build120(flights));
      console.log(
        `one search, ${flights} flights: 2.5.0 ${now.fewest} to ${now.most}, waits ${now.longestWaitMs} ms at most; 1.2.0 ${old.fewest} to ${old.most}`
      );
      expect([now.fewest, now.most]).toEqual([flights, flights]);
      expect(old.most).toBe(flights);
      expect(now.closestMs).toBeGreaterThanOrEqual(MIN_REQUEST_INTERVAL);
      // The wait and the fetch end inside the lookup's deadline.
      expect(now.longestWaitMs + FETCH_MS).toBeLessThan(FR24_REQUEST_DEADLINE_MS);
    }, 60_000);
  }

  for (const cards of [2, 3, 5, 8, 10]) {
    test(`${cards} connections: 2.5.0, which asks both flights together, gets as many answers as 1.2.0`, async () => {
      const now = await search(build250(cards, 2));
      const old = await search(build120(cards));
      console.log(
        `one search, ${cards} connections: 2.5.0 ${now.fewest} to ${now.most}, 1.2.0 ${old.fewest} to ${old.most}`
      );
      expect(now.fewest).toBeGreaterThanOrEqual(old.most);
    }, 60_000);
  }

  // Two people whose searches overlap. The second starts at an uneven moment of
  // the first's: slots are 2s apart, so a start a whole number of seconds
  // later falls in step with them and flatters the result.
  const OVERLAPS = Array.from({ length: 60 }, (_, i) => ({
    laterMs: 500 + ((i * 6_137) % 15_500),
    updaterFromMs: (i * 2_311) % 22_500,
    nextCardMs: 60 + ((i * 37) % 200),
  }));
  // Cards and flights a card, first and second person. In a line of five
  // places, first come first served, the second got 5.0, 0.9, 1.0 and 0.5.
  for (const [what, first, second, least] of [
    ["ten nonstops each", [10, 1], [10, 1], 6.5],
    ["ten nonstops, then five connections", [10, 1], [5, 2], 3],
    ["ten connections, then ten nonstops", [10, 2], [10, 1], 6],
    ["ten connections, then five connections", [10, 2], [5, 2], 2.5],
  ] as [string, [number, number], [number, number], number][]) {
    test(`two people search at once, ${what}: the second is not shut out`, async () => {
      const got: [number, number][] = [];
      for (const { laterMs, updaterFromMs, nextCardMs } of OVERLAPS) {
        const replay = new Replay({
          updater: true,
          updaterFromMs,
          updaterToMs: 60_000,
          nextCardMs,
        });
        const one: Outcome[] = [];
        const two: Outcome[] = [];
        pass(replay, extension(ME), T0_MS, first[0], one, { legs: first[1] });
        pass(replay, extension(NEIGHBOUR), T0_MS + laterMs, second[0], two, { legs: second[1] });
        await replay.run();
        got.push([asked(one), asked(two)]);
      }
      const mean = (of: number) => got.reduce((sum, g) => sum + g[of], 0) / got.length;
      const shutOut = got.filter(([, two]) => two <= 1).length;
      console.log(
        `two people, ${what}: ${mean(0).toFixed(1)} of ${first[0] * first[1]} and ${mean(1).toFixed(1)} of ${second[0] * second[1]}; the second got one or none in ${shutOut} of ${got.length}`
      );
      expect(mean(1)).toBeGreaterThan(least);
      expect(shutOut).toBeLessThanOrEqual(got.length * 0.05);
      // The first still gets far more than the three it got with no line.
      expect(mean(0)).toBeGreaterThan(6);
    }, 60_000);
  }

  test("a person who asks for a flight that a 2.5.0 card is waiting on is not refused with it", async () => {
    const passerBy: LookupAsker = { caller: "page", key: "api:198.51.100.200" };
    let refused = 0;
    let joined = 0;
    const moments = 120;
    for (let m = 0; m < moments; m++) {
      const replay = new Replay({
        updater: true,
        updaterFromMs: (m % 9) * 2_500,
        updaterToMs: 60_000,
      });
      const cards: Outcome[] = [];
      const mine: Outcome[] = [];
      const flight = `UA${m % 6}`;
      // Two connections searches fill the line; the person asks for one of
      // the first six flights while they wait.
      replay.at(T0_MS, ORDER.call, () => {
        for (let i = 0; i < 6; i++) replay.ask(extension(ME), (o) => cards.push(o), `UA${i}`);
      });
      pass(replay, extension(NEIGHBOUR), T0_MS + 300, 10, [], { legs: 2 });
      replay.at(T0_MS + 350 + ((m * 613) % 5_500), ORDER.call, () =>
        replay.ask(passerBy, (o) => mine.push(o), flight)
      );
      await replay.run();
      if (cards.includes("queue")) joined++;
      if (mine[0] !== "asked") refused++;
    }
    console.log(`a person asking for a flight in line: refused ${refused} of ${moments}`);
    expect(joined).toBeGreaterThan(moments / 2);
    expect(refused).toBeLessThanOrEqual(moments * 0.03);
  }, 60_000);

  test("a person on our page beside one, two or three users of 2.5.0 is never refused, and the users ask for as much as with 1.2.0", async () => {
    const people = [ME, NEIGHBOUR, "198.51.100.88"];
    const passerBy: LookupAsker = { caller: "page", key: "api:198.51.100.200" };
    const beside = async (build: "2.5.0" | "1.2.0", users: number) => {
      let shed = 0;
      let lookups = 0;
      const moments = 72;
      for (let m = 0; m < moments; m++) {
        const replay = new Replay({ updater: true, updaterFromMs: (m % 9) * 2_500 });
        const outcomes: Outcome[] = [];
        for (let user = 0; user < users; user++) {
          for (const at of every(30_000, T0_MS + user * 7_000)) {
            if (build === "2.5.0") pass(replay, extension(people[user]), at, 10, outcomes);
            else
              pass(replay, { caller: "api", key: `api:${people[user]}` }, at, 10, outcomes, {
                lanes: 1,
              });
          }
        }
        const mine: Outcome[] = [];
        replay.at(T0_MS + 500 + m * 2_700, ORDER.call, () =>
          replay.ask(passerBy, (outcome) => mine.push(outcome), "UA7")
        );
        await replay.run();
        if (!mine.includes("asked")) shed++;
        lookups += asked(outcomes) / moments;
      }
      return { shed, lookups };
    };
    for (const users of [1, 2, 3]) {
      const now = await beside("2.5.0", users);
      const old = await beside("1.2.0", users);
      console.log(
        `a person beside ${users}: refused ${now.shed} of 72 beside 2.5.0, ${old.shed} beside 1.2.0; the users' lookups ${now.lookups.toFixed(1)} and ${old.lookups.toFixed(1)}`
      );
      expect(now.shed).toBe(0);
      // The same people ask FR24 for as much with either build.
      expect(now.lookups).toBeLessThanOrEqual(old.lookups * 1.05);
    }
  }, 60_000);
});

describe("the store extension's busy sittings, 20 to 22 Dec 2026", () => {
  // Every sitting of build 1.2.0 whose share refused a lookup, and one more
  // whose queue did, from Datadog's ten-second counts
  // (starlink.http.request{route:/api/check-flight,client_class:browser,
  // visit_source:direct}, starlink.vendor.request{vendor:fr24} by status and
  // reason). Each row is one results page: seconds into the sitting, its cards,
  // and how many of them wanted a live lookup (given, or refused by share or
  // queue). A page ends at a gap of more than ten seconds or past 35 cards;
  // which cards wanted a lookup was not counted, so they are spread evenly.
  //
  // First, how many checks the caller had open at once. One tab of 1.2.0 has
  // one, but sampled traces show checks starting while another was open in
  // most of these sittings: two tabs, two people behind one address, or
  // another program. A trace names no caller, so each count is the one whose
  // refusals at six in a row come nearest to those counted.
  type Page = [sec: number, cards: number, lookups: number];
  const SITTINGS: [number, Page[]][] = [
    // biome-ignore format: one sitting a line
    [2, [[0,22,14],[60,23,14],[100,25,15],[150,35,8],[190,12,0],[230,19,2]]],
    // biome-ignore format: one sitting a line
    [1, [[0,27,14],[90,32,10],[110,19,14],[160,27,13],[220,2,0]]],
    // biome-ignore format: one sitting a line
    [1, [[0,8,3],[20,35,8],[40,19,5]]],
    // biome-ignore format: one sitting a line
    [1, [[0,30,28],[50,34,13],[80,30,16]]],
    // biome-ignore format: one sitting a line
    [1, [[0,26,15]]],
    // biome-ignore format: one sitting a line
    [2, [[0,31,9],[10,31,7],[70,30,13],[80,32,6],[110,6,3],[140,4,2],[210,4,2],[230,34,11],[260,31,3],[270,28,20],[280,57,0],[300,5,0]]],
    // biome-ignore format: one sitting a line
    [4, [[0,29,0],[30,28,0],[100,29,20],[160,31,11],[230,32,0],[260,35,27],[290,29,20],[370,33,15],[420,3,3],[470,29,0],[520,36,14],[530,1,1],[550,28,6],[580,25,9]]],
    // biome-ignore format: one sitting a line
    [1, [[0,26,19],[150,31,10]]],
    // biome-ignore format: one sitting a line
    [4, [[0,22,18]]],
    // biome-ignore format: one sitting a line
    [4, [[0,31,9]]],
    // biome-ignore format: one sitting a line
    [1, [[0,18,18],[30,6,6],[50,3,3],[90,2,2],[110,2,2],[130,2,2]]],
  ];
  const PAGE_READ_SEC = 60;

  interface Seen {
    /** Answers in before the next page's search (or PAGE_READ_SEC): from FR24, and from our own data. */
    live: number;
    stored: number;
    refused: number;
    updaterWaitMs: number;
  }

  /**
   * One sitting as 1.2.0 plays it (content.js at 1.2.0): cards in page order,
   * `open` at a time, and no pass for a page searched while another still runs.
   */
  async function sitting(
    open: number,
    pages: Page[],
    asker: LookupAsker,
    updaterFromMs: number
  ): Promise<Seen> {
    const lastSec = pages[pages.length - 1][0];
    const replay = new Replay({
      updater: true,
      updaterFromMs,
      updaterToMs: (lastSec + 2 * PAGE_READ_SEC) * 1000,
    });
    const seen: Seen = { live: 0, stored: 0, refused: 0, updaterWaitMs: 0 };
    let passing = false;
    pages.forEach(([sec, cards, lookups], p) => {
      const startMs = T0_MS + sec * 1000;
      const untilMs = T0_MS + (pages[p + 1]?.[0] ?? sec + PAGE_READ_SEC) * 1000;
      const wanted = (n: number) => Math.floor((n * lookups) / cards);
      let dealt = 0;
      let idle = 0;
      const lane = () => {
        if (dealt === cards) {
          if (++idle === open) passing = false;
          return;
        }
        const n = dealt++;
        const next = () => replay.at(replay.nowMs + replay.nextCardMs, ORDER.call, lane);
        const inTime = () => (replay.nowMs <= untilMs ? 1 : 0);
        if (wanted(n + 1) === wanted(n)) {
          seen.stored += inTime();
          next();
          return;
        }
        replay.ask(asker, (outcome) => {
          if (outcome === "asked") seen.live += inTime();
          else seen.refused++;
          next();
        });
      };
      replay.at(startMs, ORDER.call, () => {
        if (passing) return;
        passing = true;
        for (let i = 0; i < open; i++) lane();
      });
    });
    await replay.run();
    seen.updaterWaitMs = replay.updaterWaitMs;
    return seen;
  }

  async function allSittings(asker: LookupAsker): Promise<Seen> {
    const sum: Seen = { live: 0, stored: 0, refused: 0, updaterWaitMs: 0 };
    const starts = Array.from({ length: 8 }, (_, i) => 1_000 + i * 3_000);
    for (const from of starts) {
      for (const [open, pages] of SITTINGS) {
        const one = await sitting(open, pages, asker, from);
        sum.live += one.live / starts.length;
        sum.stored += one.stored / starts.length;
        sum.refused += one.refused / starts.length;
        sum.updaterWaitMs = Math.max(sum.updaterWaitMs, one.updaterWaitMs);
      }
    }
    return sum;
  }

  test("sixteen in a row gives them over a third more live answers, and costs the updater no longer a wait", async () => {
    const now = await allSittings(store);
    // `other` still has the six in a row that 1.2.0 had.
    const before = await allSittings({ caller: "other", key: `api:${ME}` });
    const said = (s: Seen) =>
      `${Math.round(s.live)} live, ${Math.round(s.stored)} stored, ${Math.round(s.refused)} refused, updater waits ${s.updaterWaitMs} ms at most`;
    console.log(`store sittings, 20 to 22 Dec: before ${said(before)}; now ${said(now)}`);
    // The gain is the one-at-a-time sittings'. With two or more open, the
    // queue refuses a caller before its share does, and a longer share gives
    // it nothing.
    expect(now.live).toBeGreaterThan(1.35 * before.live);
    expect(now.refused).toBeLessThan(0.8 * before.refused);
    // A longer pass can outlast the next search, which 1.2.0 then skips:
    // at twenty in a row and more, stored answers go missing that way.
    expect(now.stored).toBeGreaterThan(0.99 * before.stored);
    expect(now.updaterWaitMs).toBeLessThanOrEqual(before.updaterWaitMs);
  }, 60_000);
});
