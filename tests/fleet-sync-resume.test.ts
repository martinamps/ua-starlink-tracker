/**
 * The daily fleet sync is stamped as it starts, so a crash-looping deploy
 * can't pull the fleet source at every restart. A deploy that cut a run
 * (5 Dec 2026: the merge fell 36 s into it, and it finished 37 s before the
 * old process stopped) lost the day's rosters. These hold the mend: a run a
 * restart cut is tried again once, within the hour; a run that ended by
 * itself, failed or not, is not pulled again before its day is out; and on
 * no day does the source see more than one run, or two after a cut.
 *
 * Every process here is the real scheduler (startFleetSync) on one shared
 * database and one replayed clock; only the sync itself is a stand-in that
 * counts the pages it would ask for and asks no host.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { enabledAirlines } from "../src/airlines/registry";
import { getMeta, setMeta } from "../src/database/database";
import {
  FLEET_SYNC_RESUME_MAX_AGE_MS,
  type FullFleetDeps,
  fleetSyncCut,
  rosterSources,
  startFleetSync,
  type syncFullFleet,
} from "../src/scripts/fleet-sync";
import type { JobClock } from "../src/utils/job-runner";
import { makeFreshDb } from "./helpers";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// The day's run as the 5 Dec deploy found it.
const S = Date.parse("2026-12-05T07:56:32Z");
const BOOT = S - 6 * MIN - 32 * SEC;

const ROSTER_AIRLINES = enabledAirlines().filter((a) => a.fr24Slug);
/** Pages one pass over every airline asks for. */
const PAGES_PER_PASS = ROSTER_AIRLINES.reduce((n, a) => n + rosterSources(a).length, 0);
/** syncFullFleet tries each airline once, and a failed one once more. */
const MOST_PAGES_PER_RUN = 2 * PAGES_PER_PASS;

function timelineClock(startMs: number) {
  let now = startMs;
  let seq = 0;
  const timers = new Map<number, { due: number; fn: () => void; every?: number }>();
  const clock: JobClock = {
    now: () => now,
    setInterval: (fn, ms) => {
      timers.set(++seq, { due: now + ms, fn, every: ms });
      return seq as unknown as ReturnType<typeof setInterval>;
    },
    setTimeout: (fn, ms) => {
      timers.set(++seq, { due: now + ms, fn });
      return seq as unknown as ReturnType<typeof setTimeout>;
    },
    clearInterval: (t) => void timers.delete(t as unknown as number),
    clearTimeout: (t) => void timers.delete(t as unknown as number),
  };
  const runUntil = async (endMs: number) => {
    for (;;) {
      let next: [number, { due: number; fn: () => void; every?: number }] | null = null;
      for (const entry of timers) if (!next || entry[1].due < next[1].due) next = entry;
      if (!next || next[1].due > endMs) break;
      const [id, t] = next;
      now = t.due;
      if (t.every) t.due += t.every;
      else timers.delete(id);
      t.fn();
      // One turn of the event loop drains every promise the timer set going.
      await new Promise((r) => setImmediate(r));
    }
    now = endMs;
  };
  return { clock, runUntil, now: () => now };
}

type Outcome = "ok" | "fail" | "throw";
interface Run {
  proc: number;
  startedAt: number;
  endedAt: number | null;
  pages: number;
}

/** One shared database and clock; processes boot, and die with whatever run
 * they hold (its sync never returns, as in a killed process). */
function world(opts: { airlineMs: number; outcome?: () => Outcome; startMs?: number }) {
  const db = makeFreshDb();
  const tl = timelineClock(opts.startMs ?? BOOT);
  // The day before's run, finished, as production's stamp stands.
  setMeta(db, "fleetSyncStartedAt", new Date(S - DAY).toISOString(), "ALL");
  const runs: Run[] = [];
  const procs: Proc[] = [];

  const syncFor = (proc: Proc): typeof syncFullFleet =>
    (async (_db: Database, deps: FullFleetDeps = {}) => {
      const run: Run = { proc: proc.id, startedAt: tl.now(), endedAt: null, pages: 0 };
      runs.push(run);
      const outcome = opts.outcome?.() ?? "ok";
      const failed = new Set<string>();
      const step = async (code: string, pages: number) => {
        if (proc.dead) await new Promise(() => {});
        if (proc.browserGone) return void failed.add(code);
        await new Promise((r) => tl.clock.setTimeout(r, opts.airlineMs));
        if (proc.dead) await new Promise(() => {});
        if (proc.browserGone) return void failed.add(code);
        run.pages += pages;
      };
      // A failing run tries every airline twice, the most syncFullFleet asks.
      const passes = outcome === "ok" ? 1 : 2;
      for (let pass = 0; pass < passes; pass++) {
        for (const cfg of ROSTER_AIRLINES) {
          deps.onAttempt?.(cfg);
          await step(cfg.code, rosterSources(cfg).length);
        }
      }
      run.endedAt = tl.now();
      if (outcome === "throw") throw new Error("the sync failed by itself");
      return {
        fr24: ROSTER_AIRLINES.map((a) => {
          const ok = outcome === "ok" && !failed.has(a.code);
          return {
            airline: a.code,
            success: ok,
            total: ok ? 100 : 0,
            new: 0,
            updated: ok ? 100 : 0,
            rejected: 0,
            error: ok ? undefined : "stand-in failure",
          };
        }),
        spreadsheet: { success: true, synced: 0 },
      };
    }) as unknown as typeof syncFullFleet;

  const boot = () => {
    const proc: Proc = {
      id: procs.length + 1,
      dead: false,
      browserGone: false,
      bootAt: tl.now(),
      diedAt: null,
      stop: () => {},
    };
    const handle = startFleetSync(db, { clock: tl.clock, sync: syncFor(proc) });
    proc.stop = () => handle.stop();
    procs.push(proc);
    return proc;
  };
  const kill = (proc: Proc) => {
    proc.dead = true;
    proc.diedAt ??= tl.now();
    proc.stop();
  };
  /** SIGTERM's drain: the jobs are stopped and the run goes on, with its
   * browser killed beside it when `browserGone`. */
  const drain = (proc: Proc, browserGone: boolean) => {
    proc.browserGone = browserGone;
    proc.stop();
  };
  return { db, tl, runs, procs, boot, kill, drain };
}

interface Proc {
  id: number;
  dead: boolean;
  browserGone: boolean;
  bootAt: number;
  diedAt: number | null;
  stop(): void;
}

const starts = (runs: Run[], from: number, to: number) =>
  runs.filter((r) => r.startedAt >= from && r.startedAt < to);

describe("a fleet sync a restart cuts", () => {
  test("is tried again once, whole, within the hour, and the next day's run keeps its time", async () => {
    const w = world({ airlineMs: 30 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 47 * SEC);
    w.boot(); // the deploy's new process
    await w.tl.runUntil(S + 112 * SEC);
    kill(w, p1); // the old one, part way through its run
    await w.tl.runUntil(S + 30 * HOUR);

    const day = starts(w.runs, S, S + DAY);
    expect(day.length).toBe(2);
    expect(day[0].endedAt).toBeNull();
    const retry = day[1];
    expect(retry.proc).toBe(2);
    expect(retry.startedAt - (S + 112 * SEC)).toBeLessThan(HOUR);
    expect(retry.pages).toBe(PAGES_PER_PASS);
    expect(fleetSyncCut(w.db, w.tl.now())).toBe("none");
    // The retry kept the cut run's stamp, so the day's phase holds.
    expect(starts(w.runs, S + DAY, S + 30 * HOUR).map((r) => r.startedAt)).toEqual([S + DAY]);
  });

  test("is tried again only once, however often the process dies in it", async () => {
    const w = world({ airlineMs: 30 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, p1);
    const p2 = w.boot();
    // p2's retry begins once p1's record has lain quiet; it dies in that too.
    while (w.runs.length < 2 && w.tl.now() < S + HOUR) await w.tl.runUntil(w.tl.now() + 10 * SEC);
    await w.tl.runUntil(w.tl.now() + 40 * SEC);
    kill(w, p2);
    expect(w.runs.length).toBe(2);
    expect(w.runs[1].endedAt).toBeNull();
    for (let k = 0; k < 6; k++) {
      const p = w.boot();
      await w.tl.runUntil(w.tl.now() + 20 * MIN);
      kill(w, p);
    }
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(2);
  });

  test("waits while the old process is still at it, so two pulls never run at once", async () => {
    const w = world({ airlineMs: 2 * MIN });
    const p1 = w.boot();
    await w.tl.runUntil(S + 10 * SEC);
    w.boot();
    // p1 runs on, a touch every two minutes, past the new process's first ask.
    await w.tl.runUntil(S + 11 * MIN);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, p1);
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });

  test("is tried again when it ends short in the shutdown's drain, its browser gone", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    w.drain(p1, true);
    await w.tl.runUntil(S + 46 * SEC);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, p1);
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    const day = starts(w.runs, S, S + DAY);
    expect(day.length).toBe(2);
    expect(day[1].startedAt - (S + 46 * SEC)).toBeLessThan(HOUR);
  });

  test("is tried again when the new process booted just before it came due", async () => {
    // The new process fixed its first run at boot + 5 min from the stamp it
    // read, a day old then; the old process began the day's run meanwhile.
    const w = world({ airlineMs: 30 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S - 30 * SEC);
    w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, p1);
    await w.tl.runUntil(S + DAY - MIN);
    const day = starts(w.runs, S, S + DAY);
    expect(day.map((r) => r.proc)).toEqual([1, 2]);
    expect(day[1].startedAt - (S + 40 * SEC)).toBeLessThan(HOUR);
    expect(day[1].pages).toBe(PAGES_PER_PASS);
  });

  test("is left to the next day's run once it has lain cut too long", async () => {
    const w = world({ airlineMs: 30 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, p1);
    await w.tl.runUntil(S + FLEET_SYNC_RESUME_MAX_AGE_MS);
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });
});

describe("a fleet sync that ended by itself", () => {
  test("is not pulled again that day, whatever restarts follow (5 Dec's deploy among them)", async () => {
    const w = world({ airlineMs: 15 * SEC });
    let live = w.boot();
    await w.tl.runUntil(S + 47 * SEC);
    const next = w.boot();
    await w.tl.runUntil(S + 112 * SEC);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, live);
    live = next;
    for (const at of [S + 10 * MIN, S + 2 * HOUR, S + 5 * HOUR, S + 23 * HOUR]) {
      await w.tl.runUntil(at);
      kill(w, live);
      live = w.boot();
    }
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });

  for (const outcome of ["fail", "throw"] as const) {
    test(`is not tried again at each restart when it failed (${outcome})`, async () => {
      const w = world({ airlineMs: 15 * SEC, outcome: () => outcome });
      let live = w.boot();
      await w.tl.runUntil(S + 4 * MIN);
      expect(w.runs[0].endedAt).not.toBeNull();
      for (const at of [S + 10 * MIN, S + HOUR, S + 3 * HOUR]) {
        await w.tl.runUntil(at);
        kill(w, live);
        live = w.boot();
      }
      await w.tl.runUntil(S + DAY - MIN);
      expect(starts(w.runs, S, S + DAY).length).toBe(1);
    });
  }

  test("is not pulled again when the new process booted just before it came due", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S - 30 * SEC);
    w.boot();
    await w.tl.runUntil(S + 80 * SEC);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, p1);
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });

  test("is not tried again when it ended whole in the shutdown's drain", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 70 * SEC);
    w.drain(p1, false);
    await w.tl.runUntil(S + 76 * SEC);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, p1);
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });

  test("a stamp the database refuses means no pull, at any restart", async () => {
    const w = world({ airlineMs: 15 * SEC });
    w.db.exec(`CREATE TRIGGER refuse_stamp BEFORE INSERT ON meta
      WHEN NEW.key = 'ALL:fleetSyncStartedAt'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    let live = w.boot();
    for (const at of [S + 10 * MIN, S + 2 * HOUR, S + 9 * HOUR]) {
      await w.tl.runUntil(at);
      kill(w, live);
      live = w.boot();
    }
    await w.tl.runUntil(S + DAY);
    expect(w.runs.length).toBe(0);
  });

  test("a process up for days runs it once a day, not again at the hour it booted", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 4 * HOUR);
    kill(w, p1);
    w.boot();
    await w.tl.runUntil(S + 3 * DAY - MIN);
    expect(w.runs.map((r) => r.startedAt)).toEqual([S, S + DAY, S + 2 * DAY]);
  });
});

/** A seeded generator, so a failing history can be replayed. */
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("calls to the fleet source", () => {
  test(`a day holds one run (${MOST_PAGES_PER_RUN} pages at most), or two after a cut (${2 * MOST_PAGES_PER_RUN}), in 300 restart histories`, async () => {
    let cutDays = 0;
    let retried = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = mulberry32(seed);
      const w = world({
        airlineMs: (5 + Math.floor(rnd() * 115)) * SEC,
        outcome: () => (["ok", "ok", "fail", "throw"] as const)[Math.floor(rnd() * 4)],
      });
      let live = w.boot();
      const end = S + 3 * DAY;
      // Deploys and crashes: a new process up to 70 s before the old one dies
      // or up to 20 min after it, at any minute of the day, often in the run.
      for (;;) {
        const gap = rnd() < 0.5 ? rnd() * 40 * MIN : rnd() * 6 * HOUR;
        const at = w.tl.now() + gap;
        if (at > end) break;
        await w.tl.runUntil(at);
        const overlap = rnd() < 0.5;
        const next = overlap ? w.boot() : null;
        await w.tl.runUntil(w.tl.now() + (overlap ? rnd() * 70 * SEC : 0));
        kill(w, live);
        if (!next) await w.tl.runUntil(w.tl.now() + rnd() * 20 * MIN);
        live = next ?? w.boot();
      }
      await w.tl.runUntil(end);

      // Scheduled runs are a day apart at least, and a retry comes within
      // FLEET_SYNC_RESUME_MAX_AGE_MS of its own: a gap over half a day opens a day.
      const dayStarts = w.runs
        .filter((r, i) => i === 0 || r.startedAt - w.runs[i - 1].startedAt >= 12 * HOUR)
        .map((r) => r.startedAt);
      for (const d of dayStarts) {
        const day = starts(w.runs, d, d + DAY - MIN);
        const pages = day.reduce((n, r) => n + r.pages, 0);
        const cut = day[0].endedAt === null;
        expect(day.length).toBeLessThanOrEqual(cut ? 2 : 1);
        expect(pages).toBeLessThanOrEqual((cut ? 2 : 1) * MOST_PAGES_PER_RUN);
        if (!cut) continue;
        cutDays++;
        if (day.length === 2) retried++;
        // A process up from soon after the cut until well past it retries it.
        const cutAt = w.procs[day[0].proc - 1].diedAt as number;
        const keeper = w.procs.find(
          (p) =>
            p.bootAt <= cutAt + 30 * MIN &&
            (p.diedAt ?? end) >= Math.max(p.bootAt, cutAt) + 12 * MIN
        );
        if (keeper) {
          expect(day.length).toBe(2);
          expect(day[1].startedAt - cutAt).toBeLessThan(HOUR);
        }
      }
      // Never two pulls at once, across processes.
      const sorted = [...w.runs].sort((a, b) => a.startedAt - b.startedAt);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        if (prev.endedAt !== null) expect(sorted[i].startedAt).toBeGreaterThanOrEqual(prev.endedAt);
      }
    }
    // The histories did reach the case they are for.
    expect(cutDays).toBeGreaterThan(20);
    expect(retried).toBeGreaterThan(10);
  }, 120_000);
});

function kill(w: ReturnType<typeof world>, proc: Proc) {
  w.kill(proc);
}

test("the stamp keeps its meta key, so this release's first boot doesn't run the sync again", async () => {
  const w = world({ airlineMs: 15 * SEC, startMs: S + 3 * HOUR });
  setMeta(w.db, "fleetSyncStartedAt", new Date(S).toISOString(), "ALL");
  w.boot();
  await w.tl.runUntil(S + DAY - MIN);
  expect(w.runs.length).toBe(0);
  await w.tl.runUntil(S + DAY + MIN);
  expect(w.runs.map((r) => r.startedAt)).toEqual([S + DAY]);
  expect(getMeta(w.db, "fleetSyncStartedAt", "ALL")).toBe(new Date(S + DAY).toISOString());
});
