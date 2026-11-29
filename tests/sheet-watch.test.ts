/**
 * The sheet watch: a look at the summary tab between hourly reads, and a full
 * read as soon as it moves. Hermetic: no network, a fresh database, a fake
 * job clock.
 */

import { describe, expect, test } from "bun:test";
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

    const every = fc.intervals[0].ms;
    let pickedUpAt: number | null = null;
    while (pickedUpAt === null && fc.now() - editedAt < 2 * 3600 * 1000) {
      fc.advance(every);
      await job.tick();
      if (h.reads() > 0) pickedUpAt = fc.now();
    }
    job.stop();

    expect(every).toBe(SHEET_WATCH_INTERVAL_MS);
    expect(pickedUpAt).not.toBeNull();
    expect((pickedUpAt as number) - editedAt).toBeLessThanOrEqual(10 * 60 * 1000);
  });
});
