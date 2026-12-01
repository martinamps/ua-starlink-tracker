/**
 * The sheet watch: a look at the summary tab between hourly reads, and a full
 * read as soon as it moves. Hermetic: no network, a fresh database, a fake
 * job clock.
 */

import { describe, expect, spyOn, test } from "bun:test";
import {
  SHEET_WATCH_INTERVAL_MS,
  SHEET_WATCH_MIN_READ_GAP_MS,
  lookAtSheet,
  startSheetWatch,
} from "../src/scripts/sheet-watch";
import type { JobClock, JobRunContext } from "../src/utils/job-runner";
import { makeFreshDb } from "./helpers";

// The tab as read on 29 Nov 2026, trimmed to three types.
const summary = (max8: number, max9: number) =>
  [
    ",,,,,,,,,,,,,,",
    ",United Fleet • Starlink In-Flight Connectivity Rollout Dashboard,,,,,,,,,,,,,",
    ",Fleet Aircraft Sub-Type,Oct 2026,Nov 2026,Dec 2026,Total Planned",
    `,Boeing 737 MAX 8,5,${max8},${max8},${max8}`,
    `,Boeing 737 MAX 9,46,${max9},${max9},${max9}`,
    ",Boeing 777 Family,5,7,7,7",
    `,Total Fleet Cumulative,320,${max8 + max9 + 7},${max8 + max9 + 7},${max8 + max9 + 7}`,
  ].join("\r\n");

function harness(first = summary(15, 69)) {
  const db = makeFreshDb();
  let text = first;
  let fail: Error | null = null;
  let running = false;
  let reads = 0;
  let now = Date.UTC(2026, 10, 29, 12);
  const ctxs: Array<{ ctx?: JobRunContext; current?: boolean }> = [];
  const deps = {
    fetchSummary: async () => {
      if (fail) throw fail;
      return text;
    },
    scrape: async (ctx?: JobRunContext) => {
      reads++;
      ctxs.push({ ctx, current: ctx?.isCurrent() });
    },
    scrapeRunning: () => running,
    now: () => now,
  };
  return {
    db,
    deps,
    look: () => lookAtSheet(db, deps),
    set: (t: string) => {
      text = t;
    },
    failWith: (e: Error | null) => {
      fail = e;
    },
    setRunning: (r: boolean) => {
      running = r;
    },
    reads: () => reads,
    ctxs,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("lookAtSheet", () => {
  test("the first look only records the summary", async () => {
    const h = harness();
    expect(await h.look()).toBe("first_look");
    expect(h.reads()).toBe(0);
  });

  test("an unchanged summary starts no read", async () => {
    const h = harness();
    await h.look();
    expect(await h.look()).toBe("unchanged");
    expect(h.reads()).toBe(0);
  });

  test("a new Starlink row moves the summary and starts one read", async () => {
    const h = harness();
    await h.look();
    h.set(summary(16, 69));
    expect(await h.look()).toBe("changed");
    expect(await h.look()).toBe("unchanged");
    expect(h.reads()).toBe(1);
  });

  test("a row taken back starts a read too", async () => {
    const h = harness();
    await h.look();
    h.set(summary(15, 68));
    expect(await h.look()).toBe("changed");
    expect(h.reads()).toBe(1);
  });

  test("line endings and blank rows are not a change", async () => {
    const h = harness();
    await h.look();
    h.set(`${summary(15, 69).replace(/\r\n/g, "\n")}\n,,,,\n`);
    expect(await h.look()).toBe("unchanged");
    expect(h.reads()).toBe(0);
  });

  test("a page that is not the summary starts nothing and keeps the last print", async () => {
    const h = harness();
    await h.look();
    h.set("<!DOCTYPE html><html><body>Sign in</body></html>");
    expect(await h.look()).toBe("unreadable");
    h.set(summary(15, 69));
    expect(await h.look()).toBe("unchanged");
    expect(h.reads()).toBe(0);
  });

  test("a failed fetch starts nothing", async () => {
    const h = harness();
    await h.look();
    h.failWith(new Error("HTTP error! Status: 500"));
    h.set(summary(16, 69));
    expect(await h.look()).toBe("unreadable");
    expect(h.reads()).toBe(0);
    h.failWith(null);
    expect(await h.look()).toBe("changed");
    expect(h.reads()).toBe(1);
  });

  test("while a read runs, the change waits for the next look", async () => {
    const h = harness();
    await h.look();
    h.set(summary(16, 69));
    h.setRunning(true);
    expect(await h.look()).toBe("busy");
    h.setRunning(false);
    expect(await h.look()).toBe("changed");
    expect(h.reads()).toBe(1);
  });

  // A cell that changes on every look (a NOW() stamp, say): one day of looks
  // used to start 144 full reads.
  test("a cell that changes every look starts at most one read per gap", async () => {
    const h = harness();
    const looksPerDay = (24 * 3600 * 1000) / SHEET_WATCH_INTERVAL_MS;
    for (let k = 0; k <= looksPerDay; k++) {
      h.set(`${summary(15, 69)}\r\n,stamp ${k}`);
      await h.look();
      h.advance(SHEET_WATCH_INTERVAL_MS);
    }
    const cap = Math.ceil((24 * 3600 * 1000) / SHEET_WATCH_MIN_READ_GAP_MS);
    expect(h.reads()).toBeGreaterThan(0);
    expect(h.reads()).toBeLessThanOrEqual(cap);
  });

  test("a change inside the gap is held, then read once the gap has passed", async () => {
    const h = harness();
    await h.look();
    h.set(summary(16, 69));
    expect(await h.look()).toBe("changed");
    h.advance(SHEET_WATCH_INTERVAL_MS);
    h.set(summary(17, 69));
    expect(await h.look()).toBe("held");
    expect(h.reads()).toBe(1);
    h.advance(SHEET_WATCH_MIN_READ_GAP_MS - SHEET_WATCH_INTERVAL_MS);
    expect(await h.look()).toBe("changed");
    expect(h.reads()).toBe(2);
  });

  test("the last print outlives a restart", async () => {
    const h = harness();
    await h.look();
    // A new process: same database, a fresh watch.
    expect(await lookAtSheet(h.db, h.deps)).toBe("unchanged");
    h.set(summary(16, 69));
    expect(await lookAtSheet(h.db, h.deps)).toBe("changed");
    expect(h.reads()).toBe(1);
  });
});

describe("startSheetWatch", () => {
  // The hourly read drops an abandoned run's results through the job context;
  // the watch's read must get the same context, not none.
  test("the full read gets the watch job's context", async () => {
    const h = harness();
    const fc = fakeClock();
    const job = startSheetWatch(h.db, { ...h.deps, clock: fc.clock });
    await job.tick();
    h.set(summary(16, 69));
    fc.advance(SHEET_WATCH_INTERVAL_MS);
    await job.tick();
    job.stop();
    expect(h.reads()).toBe(1);
    expect(typeof h.ctxs[0]?.ctx?.isCurrent).toBe("function");
    expect(h.ctxs[0]?.current).toBe(true);
  });

  function fakeClock() {
    let now = 0;
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    const timeouts: Array<{ fn: () => void; ms: number }> = [];
    const clock: JobClock = {
      now: () => now,
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
        return intervals.length as unknown as ReturnType<typeof setInterval>;
      },
      setTimeout: (fn, ms) => {
        timeouts.push({ fn, ms });
        return timeouts.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearInterval: () => {},
      clearTimeout: () => {},
    };
    return {
      clock,
      intervals,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
  }

  // The sheet gains a row one minute after an hourly read. Hourly alone, the
  // row reached us 59 minutes later; the watch has it inside one look.
  test("a row added just after an hourly read is read within ten minutes", async () => {
    const h = harness();
    const fc = fakeClock();
    const job = startSheetWatch(h.db, { ...h.deps, clock: fc.clock });
    await job.tick(); // the look that records the summary as the hourly read left it
    fc.advance(60 * 1000);
    h.set(summary(16, 69));
    const editedAt = fc.now();

    const every = SHEET_WATCH_INTERVAL_MS;
    let pickedUpAt: number | null = null;
    while (pickedUpAt === null && fc.now() - editedAt < 2 * 3600 * 1000) {
      fc.advance(every);
      await job.tick();
      if (h.reads() > 0) pickedUpAt = fc.now();
    }
    job.stop();

    expect(pickedUpAt).not.toBeNull();
    expect((pickedUpAt as number) - editedAt).toBeLessThanOrEqual(10 * 60 * 1000);
  });
});

// ── The watch's pace across restarts ────────────────────────────────────────

/**
 * A clock whose timers fire in time order as it is walked forward. Timers due
 * at the same moment fire back to back with no await between them, as two
 * real timers for one instant do; awaits settle between distinct moments.
 */
function runningClock(startMs: number) {
  let now = startMs;
  let seq = 0;
  const timers = new Map<number, { at: number; every: number | null; fn: () => void }>();
  const arm = (fn: () => void, ms: number, every: number | null) => {
    const id = ++seq;
    timers.set(id, { at: now + ms, every, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clear = (id: unknown) => {
    timers.delete(id as number);
  };
  const clock: JobClock = {
    now: () => now,
    setTimeout: (fn, ms) => arm(fn, ms, null),
    setInterval: (fn, ms) => arm(fn, ms, ms),
    clearTimeout: clear,
    clearInterval: clear,
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    clock,
    now: () => now,
    async walkTo(ms: number) {
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= ms)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (due.length === 0) break;
        const at = due[0][1].at;
        now = at;
        for (const [id, t] of due.filter(([, x]) => x.at === at)) {
          if (t.every === null) timers.delete(id);
          else t.at += t.every;
          t.fn();
        }
        await settle();
      }
      now = ms;
    },
  };
}

describe("the sheet watch's pace", () => {
  const MIN = 60 * 1000;
  const BOOT = Date.UTC(2026, 10, 30, 23, 38, 27);

  /** Looks made (summary fetches) and skipped-tick warnings, over a run of boots. */
  function watched() {
    const h = harness();
    const rc = runningClock(BOOT);
    const looks: number[] = [];
    const skipped: string[] = [];
    const deps = {
      ...h.deps,
      fetchSummary: async () => {
        looks.push(rc.now());
        // A look takes a moment: still running when a second timer for the
        // same instant fires.
        await Promise.resolve();
        return summary(15, 69);
      },
      now: () => rc.now(),
    };
    const quiet = spyOn(console, "error").mockImplementation((line: unknown) => {
      if (String(line).includes("skipping tick")) skipped.push(String(line));
    });
    let job: ReturnType<typeof startSheetWatch> | null = null;
    return {
      db: h.db,
      looks,
      skipped,
      rc,
      boot(extra: Partial<Parameters<typeof startSheetWatch>[1]> = {}) {
        job?.stop();
        job = startSheetWatch(h.db, { ...deps, clock: rc.clock, ...extra });
      },
      halt() {
        job?.stop();
        job = null;
      },
      done() {
        job?.stop();
        quiet.mockRestore();
      },
    };
  }

  const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - xs[i]);

  test("after a boot, each moment starts one look and no tick is reported skipped", async () => {
    const w = watched();
    w.boot();
    await w.rc.walkTo(BOOT + 60 * MIN);
    w.done();
    expect(w.skipped).toEqual([]);
    expect(w.looks.length).toBeGreaterThan(0);
    for (const g of gaps(w.looks)) expect(g).toBe(SHEET_WATCH_INTERVAL_MS);
  });

  test("a restart keeps the ten-minute pace from the last look", async () => {
    const w = watched();
    w.boot();
    await w.rc.walkTo(BOOT + 23 * MIN);
    const before = w.looks.length;
    expect(before).toBeGreaterThan(0);
    const lastLook = w.looks[before - 1];
    w.boot();
    await w.rc.walkTo(BOOT + 60 * MIN);
    w.done();
    expect(w.looks.length).toBeGreaterThan(before);
    expect(w.looks[before] - lastLook).toBe(SHEET_WATCH_INTERVAL_MS);
    expect(w.skipped).toEqual([]);
  });

  test("restarts every few minutes neither stop the looks nor bring them closer than ten minutes", async () => {
    // A crash loop, or a run of deploys: a boot every three minutes for two
    // hours, after a process that made its first look.
    const w = watched();
    w.boot();
    await w.rc.walkTo(BOOT + 12 * MIN);
    for (let t = 12; t < 120; t += 3) {
      await w.rc.walkTo(BOOT + t * MIN);
      w.boot();
    }
    await w.rc.walkTo(BOOT + 120 * MIN);
    w.done();
    for (const g of gaps(w.looks)) expect(g).toBeGreaterThanOrEqual(SHEET_WATCH_INTERVAL_MS);
    // About one look in every ten minutes, as without the restarts.
    expect(w.looks.length).toBeGreaterThanOrEqual(10);
  });

  test("a long stop is followed by a look at once; a stamp it cannot use waits a whole interval", async () => {
    const w = watched();
    w.boot();
    await w.rc.walkTo(BOOT + 15 * MIN);
    // Down for an hour: the next boot looks without waiting.
    w.halt();
    await w.rc.walkTo(BOOT + 75 * MIN);
    w.looks.length = 0;
    w.boot();
    await w.rc.walkTo(BOOT + 75 * MIN);
    expect(w.looks).toEqual([BOOT + 75 * MIN]);

    // No stamp it can read: as before this change, ten minutes after boot.
    w.looks.length = 0;
    w.boot({
      stamps: {
        read: () => {
          throw new Error("meta unreadable");
        },
        write: () => {},
      },
    });
    await w.rc.walkTo(BOOT + 95 * MIN);
    w.done();
    expect(w.looks[0]).toBe(BOOT + 85 * MIN);
  });
});
