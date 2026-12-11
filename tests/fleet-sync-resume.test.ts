/**
 * The daily fleet sync is stamped as it starts, so a crash-looping deploy
 * can't pull the fleet source at every restart. A deploy that cut a run
 * (5 Dec 2026: the merge fell 36 s into it, and it finished 37 s before the
 * old process stopped) lost the day's rosters. These hold the mend: a run a
 * restart cut is tried again once, within the hour; a run that ended by
 * itself, failed or not, is not pulled again whole before its day is out;
 * and on no day does the source see more than one run, or two after a cut.
 * An airline a run failed to pull gets one late try, alone, two hours after
 * the run ended (8 Dec: Alaska failed twice a minute apart and waited a day).
 * That try survives restarts before it and is spent before its first call.
 *
 * Every process here is the real scheduler (startFleetSync) on one shared
 * database and one replayed clock; only the sync itself is a stand-in that
 * counts the pages it would ask for and asks no host.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enabledAirlines } from "../src/airlines/registry";
import { getMeta, setMeta } from "../src/database/database";
import {
  FLEET_SYNC_LATE_RETRY_GAP_MS,
  FLEET_SYNC_RESUME_MAX_AGE_MS,
  type FullFleetDeps,
  fleetSyncCut,
  rosterSources,
  spendFleetSyncLateRetry,
  spendFleetSyncRetry,
  startFleetSync,
  type syncFullFleet,
} from "../src/scripts/fleet-sync";
import type { JobClock } from "../src/utils/job-runner";
import { closeBrowser, makeFreshDb, openFileDb } from "./helpers";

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
  /** The late try of a run's failed airlines, not a whole run. */
  late: boolean;
  airlines: string[];
}

/** One shared database and clock; processes boot, and die with whatever run
 * they hold (its sync never returns, as in a killed process). */
function world(opts: {
  /** Each airline's try; a function gives it per run (in start order) and step. */
  airlineMs: number | ((run: number, step: number) => number);
  outcome?: () => Outcome;
  /** Airlines whose every try fails, per run (in start order). */
  failing?: (run: number) => string[];
  startMs?: number;
}) {
  const db = makeFreshDb();
  const tl = timelineClock(opts.startMs ?? BOOT);
  // The day before's run, finished, as production's stamp stands.
  setMeta(db, "fleetSyncStartedAt", new Date(S - DAY).toISOString(), "ALL");
  const runs: Run[] = [];
  const procs: Proc[] = [];

  const syncFor = (proc: Proc): typeof syncFullFleet =>
    (async (_db: Database, deps: FullFleetDeps = {}) => {
      // Only the late try names its airlines.
      const late = deps.airlines !== undefined;
      const list = deps.airlines ?? ROSTER_AIRLINES;
      const run: Run = {
        proc: proc.id,
        startedAt: tl.now(),
        endedAt: null,
        pages: 0,
        late,
        airlines: list.map((a) => a.code),
      };
      const index = runs.length;
      let steps = 0;
      runs.push(run);
      const outcome = opts.outcome?.() ?? "ok";
      const failing = new Set(opts.failing?.(index) ?? []);
      const failed = new Set<string>();
      const step = async (code: string, pages: number) => {
        if (proc.dead) await new Promise(() => {});
        if (proc.browserGone) return void failed.add(code);
        const ms =
          typeof opts.airlineMs === "number" ? opts.airlineMs : opts.airlineMs(index, steps++);
        await new Promise((r) => tl.clock.setTimeout(r, ms));
        if (proc.dead) await new Promise(() => {});
        if (proc.browserGone) return void failed.add(code);
        run.pages += pages;
      };
      // A failing run tries every airline twice, the most syncFullFleet asks;
      // the late try, with its in-run retry off, once.
      const passes = (outcome === "ok" && failing.size === 0) || deps.retryGapMs === 0 ? 1 : 2;
      for (let pass = 0; pass < passes; pass++) {
        for (const cfg of list) {
          deps.onAttempt?.(cfg);
          await step(cfg.code, rosterSources(cfg).length);
        }
      }
      run.endedAt = tl.now();
      if (outcome === "throw") throw new Error("the sync failed by itself");
      return {
        fr24: list.map((a) => {
          const ok = outcome === "ok" && !failing.has(a.code) && !failed.has(a.code);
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

/** Whole runs (scheduled, or a cut run's retry) begun in [from, to). */
const starts = (runs: Run[], from: number, to: number) =>
  runs.filter((r) => !r.late && r.startedAt >= from && r.startedAt < to);
const lateStarts = (runs: Run[], from: number, to: number) =>
  runs.filter((r) => r.late && r.startedAt >= from && r.startedAt < to);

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

  test("is not tried again 6 h 10 min on, so a retry keeps to its own day", async () => {
    // Pinned here, not read from the module: the retry must stay well clear
    // of the next day's run whatever the constant is changed to.
    const w = world({ airlineMs: 30 * SEC });
    const p1 = w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, p1);
    await w.tl.runUntil(S + 6 * HOUR + 10 * MIN);
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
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
      // Failed airlines get their one late try, one page each; a sync that
      // threw named none.
      const late = lateStarts(w.runs, S, S + DAY);
      if (outcome === "throw") {
        expect(late).toEqual([]);
      } else {
        expect(late.length).toBe(1);
        expect(late[0].airlines).toEqual(ROSTER_AIRLINES.map((a) => a.code));
        expect(late[0].pages).toBe(PAGES_PER_PASS);
      }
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

describe("a run another process opened", () => {
  // The scheduler writes the stamp and the record in the tick that starts the
  // run. A process that ticks a moment after another's stamp has no run of
  // its own; it took any record opened within 60 s as its own once, so both
  // pulled, and a second deploy that cut the new one earned it a retry too.
  test("is never this tick's own: a 4.5 min deploy overlap, then a second deploy, pulls twice at most", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const old = w.boot(); // ticks at S
    await w.tl.runUntil(S - 4 * MIN - 30 * SEC);
    const p2 = w.boot(); // first tick at boot + 5 min = S + 30 s
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, old); // the deploy stops the old one, part way through its run
    await w.tl.runUntil(S + 50 * SEC);
    w.boot(); // a second deploy
    await w.tl.runUntil(S + 60 * SEC);
    kill(w, p2);
    await w.tl.runUntil(S + DAY - MIN);

    const day = starts(w.runs, S, S + DAY);
    expect(day.length).toBe(2);
    expect(day[0].endedAt).toBeNull();
    expect(day[1].proc).toBe(3);
    expect(day[1].endedAt).not.toBeNull();
    expect(day[1].pages).toBe(PAGES_PER_PASS);
  });

  test("is left to the process at it: the same overlap with no cut is one pull, never two at once", async () => {
    const w = world({ airlineMs: 15 * SEC });
    const old = w.boot();
    await w.tl.runUntil(S - 4 * MIN - 30 * SEC);
    w.boot();
    await w.tl.runUntil(S + 4 * MIN);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, old);
    await w.tl.runUntil(S + DAY - MIN);
    expect(w.runs.map((r) => r.proc)).toEqual([1]);
  });

  test("two processes due in the same instant pull once between them, day after day", async () => {
    const w = world({ airlineMs: 15 * SEC });
    w.boot();
    w.boot();
    await w.tl.runUntil(S + 3 * DAY - MIN);
    expect(w.runs.map((r) => r.startedAt)).toEqual([S, S + DAY, S + 2 * DAY]);
  });

  test("a run stuck past its day is not taken up again when the next day's stamp is refused", async () => {
    // The scheduler gives up on the stuck run and tries to open day two's;
    // the database refuses it. The stuck run is still open in the record, and
    // was this process's own a day ago: that is no claim on today.
    const w = world({ airlineMs: (run) => (run === 0 ? 2 * DAY : MIN) });
    w.boot();
    await w.tl.runUntil(S + HOUR);
    w.db.exec(`CREATE TRIGGER refuse_stamp BEFORE INSERT ON meta
      WHEN NEW.key = 'ALL:fleetSyncStartedAt'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await w.tl.runUntil(S + 2 * DAY - MIN);
    expect(w.runs.map((r) => r.startedAt)).toEqual([S]);
  });

  test("a run stuck past its day marks nothing of the next day's run when it ends", async () => {
    // Day one's first try hangs a day and two minutes; the scheduler gives up
    // on it and opens day two's run, which a restart then cuts. The stuck
    // run's late end is not day two's, which still gets its retry.
    const w = world({
      airlineMs: (run, step) => (run === 0 ? (step === 0 ? DAY + 2 * MIN : 0) : MIN),
    });
    const p1 = w.boot();
    await w.tl.runUntil(S + DAY + 150 * SEC);
    expect(w.runs[0].endedAt).toBe(S + DAY + 2 * MIN);
    expect(w.runs[1].startedAt).toBe(S + DAY);
    expect(w.runs[1].endedAt).toBeNull();
    kill(w, p1);
    w.boot();
    await w.tl.runUntil(S + 2 * DAY - MIN);
    const day2 = starts(w.runs, S + DAY, S + 2 * DAY);
    expect(day2.length).toBe(2);
    expect(day2[1].proc).toBe(2);
    expect(day2[1].startedAt - (S + DAY + 150 * SEC)).toBeLessThan(HOUR);
  });
});

describe("the retry's own record", () => {
  const record = (db: Database, run: Record<string, unknown>) => {
    setMeta(db, "fleetSyncStartedAt", new Date(S).toISOString(), "ALL");
    setMeta(db, "fleetSyncRun", JSON.stringify(run), "ALL");
  };

  test("touched ahead of now (the clock was ahead when it was written) is not tried again", () => {
    const db = makeFreshDb();
    record(db, { startedAt: S, touchedAt: S + 10 * MIN, finished: false, resumed: false });
    expect(fleetSyncCut(db, S + 2 * MIN)).toBe("none");
    expect(fleetSyncCut(db, S + 30 * MIN)).toBe("resume");
  });

  test("is spent once, and only while it is due", () => {
    const db = makeFreshDb();
    record(db, { startedAt: S, touchedAt: S + 40 * SEC, finished: false, resumed: false });
    expect(spendFleetSyncRetry(db, S + 2 * MIN)).toBeNull(); // still quiet for too short
    expect(spendFleetSyncRetry(db, S + 10 * MIN)).toBe(S);
    expect(spendFleetSyncRetry(db, S + 11 * MIN)).toBeNull();
    expect(JSON.parse(getMeta(db, "fleetSyncRun", "ALL") as string)).toMatchObject({
      startedAt: S,
      resumed: true,
      finished: false,
    });
  });

  // One JavaScript thread can only play two processes in turn, so this takes
  // a second OS process: it spends the retry and holds its write lock, still
  // uncommitted, while this process asks. Checked outside the transaction,
  // this process read the retry still due, waited out the lock and spent it
  // again.
  test("is spent once when two processes ask in the same instant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-sync-retry-"));
    const dbPath = join(dir, "db.sqlite");
    const log = join(dir, "child.log");
    const db = openFileDb(dbPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 20000");
    record(db, { startedAt: S, touchedAt: S + 40 * SEC, finished: false, resumed: false });
    const at = S + 10 * MIN;

    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        join(import.meta.dir, "fixtures/fleet-sync-retry-child.ts"),
        dbPath,
        log,
        String(at),
        "1500",
      ],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const until = Date.now() + 20_000;
    while (!existsSync(`${log}.held`) && Date.now() < until) {
      if (proc.exitCode !== null) break;
      await Bun.sleep(5);
    }
    expect(existsSync(`${log}.held`)).toBe(true);

    const mine = spendFleetSyncRetry(db, at);
    const exit = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    await closeBrowser(undefined);
    expect({ exit, stderr: exit === 0 ? "" : stderr }).toEqual({ exit: 0, stderr: "" });
    expect(readFileSync(log, "utf8").trim()).toBe(String(S));
    expect(mine).toBeNull();
    db.close();
  }, 30_000);
});

describe("an airline a run failed to pull", () => {
  // 8 Dec 2026: Alaska's page timed out, and again in the in-run retry a
  // minute later; its roster waited a day. Each run here fails AS alone.
  const failAS = (run: number) => (run === 0 ? ["AS"] : []);

  test("is tried once more, alone, two hours after the run ended, then not again", async () => {
    const w = world({ airlineMs: 15 * SEC, failing: failAS });
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(JSON.parse(getMeta(w.db, "fleetSyncRun", "ALL") as string)).toMatchObject({
      finished: true,
      failed: ["AS"],
      lateRetried: true,
    });
    await w.tl.runUntil(S + DAY + HOUR);
    const run = w.runs[0];
    expect(run.late).toBe(false);
    expect(run.endedAt).not.toBeNull();
    const late = lateStarts(w.runs, S, S + DAY);
    expect(late.length).toBe(1);
    expect(late[0].airlines).toEqual(["AS"]);
    expect(late[0].pages).toBe(1);
    expect(late[0].startedAt).toBe((run.endedAt as number) + FLEET_SYNC_LATE_RETRY_GAP_MS);
    // The next day's run keeps its time, whole.
    expect(starts(w.runs, S + DAY, S + DAY + HOUR).map((r) => r.startedAt)).toEqual([S + DAY]);
    expect(lateStarts(w.runs, S + DAY, S + DAY + HOUR)).toEqual([]);
  });

  test("is not tried again when every airline passed", async () => {
    const w = world({ airlineMs: 15 * SEC });
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(w.runs.length).toBe(1);
    expect(lateStarts(w.runs, S, S + DAY)).toEqual([]);
  });

  test("keeps its late try across restarts between the run and the try, and gets it once", async () => {
    const w = world({ airlineMs: 15 * SEC, failing: failAS });
    let live = w.boot();
    await w.tl.runUntil(S + 10 * MIN);
    expect(w.runs[0].endedAt).not.toBeNull();
    for (const at of [S + 30 * MIN, S + 90 * MIN, S + 3 * HOUR, S + 5 * HOUR]) {
      await w.tl.runUntil(at);
      kill(w, live);
      live = w.boot();
    }
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
    const late = lateStarts(w.runs, S, S + DAY);
    expect(late.length).toBe(1);
    expect(late[0].airlines).toEqual(["AS"]);
    expect(late[0].proc).toBe(3); // the process booted at S + 90 min
    expect(late[0].startedAt).toBe((w.runs[0].endedAt as number) + FLEET_SYNC_LATE_RETRY_GAP_MS);
  });

  test("is taken up by a process that booted before another process's run ended", async () => {
    // The new process read yesterday's record at boot; the old one ran the
    // day's pull, failed AS, and stopped soon after.
    const w = world({ airlineMs: 15 * SEC, failing: failAS });
    const p1 = w.boot();
    await w.tl.runUntil(S - 30 * SEC);
    w.boot();
    await w.tl.runUntil(S + 3 * MIN);
    expect(w.runs[0].endedAt).not.toBeNull();
    kill(w, p1);
    await w.tl.runUntil(S + DAY - MIN);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
    const late = lateStarts(w.runs, S, S + DAY);
    expect(late.map((r) => [r.proc, r.airlines])).toEqual([[2, ["AS"]]]);
  });

  test("a restart in the late try loses it rather than pulling again", async () => {
    const w = world({ airlineMs: 15 * SEC, failing: failAS });
    const p1 = w.boot();
    await w.tl.runUntil(S + 10 * MIN);
    await w.tl.runUntil((w.runs[0].endedAt as number) + FLEET_SYNC_LATE_RETRY_GAP_MS + 5 * SEC);
    expect(w.runs.length).toBe(2);
    expect(w.runs[1].endedAt).toBeNull();
    kill(w, p1);
    for (let k = 0; k < 4; k++) {
      const p = w.boot();
      await w.tl.runUntil(w.tl.now() + 40 * MIN);
      kill(w, p);
    }
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(lateStarts(w.runs, S, S + DAY).length).toBe(1);
    expect(starts(w.runs, S, S + DAY).length).toBe(1);
  });

  test("failing again in the late try, waits for the next day's run", async () => {
    const w = world({ airlineMs: 15 * SEC, failing: (run) => (run <= 1 ? ["AS"] : []) });
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    expect(w.runs.map((r) => r.late)).toEqual([false, true]);
  });

  test("a cut run's retry that fails an airline earns it a late try after the retry ends", async () => {
    const w = world({ airlineMs: 30 * SEC, failing: (run) => (run === 1 ? ["AS"] : []) });
    const p1 = w.boot();
    await w.tl.runUntil(S + 40 * SEC);
    kill(w, p1);
    w.boot();
    await w.tl.runUntil(S + DAY - MIN);
    const [cut, retry, ...rest] = w.runs;
    expect(cut.endedAt).toBeNull();
    expect(retry.late).toBe(false);
    expect(retry.endedAt).not.toBeNull();
    expect(rest.map((r) => [r.late, r.airlines, r.startedAt])).toEqual([
      [true, ["AS"], (retry.endedAt as number) + FLEET_SYNC_LATE_RETRY_GAP_MS],
    ]);
  });
});

describe("the late try's own record", () => {
  const record = (db: Database, run: Record<string, unknown>) => {
    setMeta(db, "fleetSyncStartedAt", new Date(S).toISOString(), "ALL");
    setMeta(db, "fleetSyncRun", JSON.stringify(run), "ALL");
  };
  const ended = { startedAt: S, touchedAt: S + 2 * MIN, finished: true, resumed: false };
  const due = S + 2 * MIN + FLEET_SYNC_LATE_RETRY_GAP_MS;

  test("is spent once, only for the failed airlines, and only once due", () => {
    const db = makeFreshDb();
    record(db, { ...ended, endedAt: S + 2 * MIN, failed: ["AS", "QR"] });
    expect(spendFleetSyncLateRetry(db, due - MIN)).toBeNull();
    expect(spendFleetSyncLateRetry(db, due)).toEqual({ startedAt: S, airlines: ["AS", "QR"] });
    expect(spendFleetSyncLateRetry(db, due + MIN)).toBeNull();
    // Spending it leaves the run finished, so no restart pulls it whole.
    expect(fleetSyncCut(db, due + 10 * MIN)).toBe("none");
  });

  test("a record from before the late try, or with a malformed late part, owes none", () => {
    for (const run of [
      ended,
      { ...ended, endedAt: S + 2 * MIN, failed: "AS" },
      { ...ended, endedAt: "soon", failed: ["AS"] },
      { ...ended, endedAt: S + 2 * MIN, failed: ["AS"], lateRetried: "no" },
      { ...ended, endedAt: S + 2 * MIN, failed: [] },
    ]) {
      const db = makeFreshDb();
      record(db, run);
      expect(spendFleetSyncLateRetry(db, due + MIN)).toBeNull();
    }
  });

  test("is not taken up past half a day after its run began", () => {
    const db = makeFreshDb();
    record(db, { ...ended, endedAt: S + 2 * MIN, failed: ["AS"] });
    expect(spendFleetSyncLateRetry(db, S + 12 * HOUR + MIN)).toBeNull();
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
  test(`a day holds one run (${MOST_PAGES_PER_RUN} pages at most), or two after a cut (${2 * MOST_PAGES_PER_RUN}), and one late try at most, in 300 restart histories`, async () => {
    let cutDays = 0;
    let retried = 0;
    let lateDays = 0;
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
      const whole = w.runs.filter((r) => !r.late);
      const dayStarts = whole
        .filter((r, i) => i === 0 || r.startedAt - whole[i - 1].startedAt >= 12 * HOUR)
        .map((r) => r.startedAt);
      for (const d of dayStarts) {
        const day = starts(w.runs, d, d + DAY - MIN);
        const pages = day.reduce((n, r) => n + r.pages, 0);
        const cut = day[0].endedAt === null;
        expect(day.length).toBeLessThanOrEqual(cut ? 2 : 1);
        expect(pages).toBeLessThanOrEqual((cut ? 2 : 1) * MOST_PAGES_PER_RUN);
        // At most one late try a day, one page per airline, and only two
        // hours or more after a whole run of that day ended by itself.
        const late = lateStarts(w.runs, d, d + DAY - MIN);
        expect(late.length).toBeLessThanOrEqual(1);
        if (late.length === 1) {
          lateDays++;
          expect(late[0].pages).toBeLessThanOrEqual(PAGES_PER_PASS);
          const ended = day.filter((r) => r.endedAt !== null && r.endedAt <= late[0].startedAt);
          expect(ended.length).toBeGreaterThan(0);
          const lastEnd = Math.max(...ended.map((r) => r.endedAt as number));
          expect(late[0].startedAt - lastEnd).toBeGreaterThanOrEqual(FLEET_SYNC_LATE_RETRY_GAP_MS);
        }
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
    expect(lateDays).toBeGreaterThan(20);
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
