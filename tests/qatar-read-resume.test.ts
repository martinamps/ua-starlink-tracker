/**
 * A deploy inside the hourly Qatar read stops it part way (1 Dec 2026: 137
 * and 181 of 411 calls, two hours running), and the new process's boot used
 * to count the read as done. These hold the mend: the new process makes the
 * calls still missing, within minutes, and no route and date is asked twice,
 * however often the read is cut. A whole read is never taken up again.
 */

import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QatarFlight, fetchByRoute } from "../src/api/qatar-status";
import {
  getMeta,
  metaJobStamps,
  openDatabase,
  recordQatarFetchCoverage,
  setMeta,
} from "../src/database/database";
import { readSourceState } from "../src/database/source-health";
import { MAX_CALLS_PER_READ } from "../src/scripts/qatar-read-plan";
import {
  ROUTES,
  ingestQatarSchedule,
  qatarReadCut,
  qatarReadResumable,
  startQatarScheduleIngester,
} from "../src/scripts/qatar-schedule-ingester";
import {
  type JobClock,
  type JobRunContext,
  type JobStampStore,
  type ResumeVerdict,
  startJob,
} from "../src/utils/job-runner";
import { addQatarRow, closeBrowser, makeSyntheticDb, openFileDb } from "./helpers";

const MIN = 60_000;
const HOUR = 60 * MIN;
// What a read asks on an empty database, where every page is due; the reads of
// the next hours are as long, until each page has been read once.
const WHOLE_READ = MAX_CALLS_PER_READ;

type Answer = QatarFlight[] | null;
type Call = { key: string; at: number };

const live: JobRunContext = { isCurrent: () => true };
const resuming: JobRunContext = { isCurrent: () => true, resuming: true };

/** A process's own view of Qatar: counts every call it makes, and stops
 * answering (for good, like a killed process) at `dieAtCall`. */
function process_(opts: { dieAtCall?: number; answer?: () => Answer; now?: () => number } = {}) {
  const calls: Call[] = [];
  let hung: ((a: Answer) => void) | null = null;
  let reachedDeath!: () => void;
  const died = new Promise<void>((r) => {
    reachedDeath = r;
  });
  const fetch = ((o: string, d: string, date: string) => {
    calls.push({ key: `${o}-${d}-${date}`, at: opts.now?.() ?? 0 });
    if (opts.dieAtCall !== undefined && calls.length === opts.dieAtCall) {
      reachedDeath();
      return new Promise<Answer>((r) => {
        hung = r;
      });
    }
    return Promise.resolve(opts.answer ? opts.answer() : []);
  }) as unknown as typeof fetchByRoute;
  return { fetch, calls, died, answerHungCall: (a: Answer) => hung?.(a) };
}

const keys = (calls: Call[]) => calls.map((c) => c.key);
const coverageRows = (db: Database) =>
  (db.query("SELECT COUNT(*) AS n FROM qatar_fetch_coverage").get() as { n: number }).n;
const storedRead = (db: Database) => JSON.parse(getMeta(db, "qatarReadProgress", "QR") as string);
/** A read's close stamps this over: put it down, and a later close shows. */
const UNSTAMPED = "2026-01-01T00:00:00.000Z";
const unstamp = (db: Database) => setMeta(db, "lastUpdated", UNSTAMPED, "QR");
const stamped = (db: Database) => getMeta(db, "lastUpdated", "QR") !== UNSTAMPED;

/** The most calls any one rolling hour holds. */
function busiestHour(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let most = 0;
  for (let i = 0, from = 0; i < sorted.length; i++) {
    while (sorted[i] - sorted[from] >= HOUR) from++;
    most = Math.max(most, i - from + 1);
  }
  return most;
}

/** A wait the test steps through: each step moves the clock on by the
 * wait's length and lets the waiting run look again. */
function steppedWait(advance: (ms: number) => void) {
  let release: (() => void) | null = null;
  let waiting!: () => void;
  let isWaiting = new Promise<void>((r) => {
    waiting = r;
  });
  let waits = 0;
  const wait = (ms: number) =>
    new Promise<void>((r) => {
      waits++;
      release = () => {
        advance(ms);
        isWaiting = new Promise<void>((again) => {
          waiting = again;
        });
        r();
      };
      waiting();
    });
  const step = async () => {
    await isWaiting;
    release?.();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { wait, step, waits: () => waits, isWaiting: () => isWaiting };
}

/** A read Qatar slowed from its first call: cut at call 137, 39 min in, or
 * as far in as 136 answers of `callMs` each take. */
async function cutLateInItsHour(
  db: Database,
  clock: () => number,
  pass: (ms: number) => void,
  callMs = 17_400
) {
  const old = process_({ dieAtCall: 137 });
  const slowFetch = ((o: string, d: string, date: string) => {
    const answer = old.fetch(o, d, date);
    if (old.calls.length < 137) pass(callMs);
    return answer;
  }) as unknown as typeof fetchByRoute;
  void ingestQatarSchedule(db, slowFetch, live, { clock, delayMs: 0 });
  await old.died;
}

describe("a Qatar read a restart cut is finished by the next process", () => {
  // 1 Dec: the read began 19:49:55Z and the deploy cut it after 137 calls.
  const START = Date.parse("2026-12-01T19:49:55Z");

  test("the new process makes only the missing calls, and none is made twice", async () => {
    const db = makeSyntheticDb();
    unstamp(db);
    let now = START;
    const clock = () => now;

    const old = process_({ dieAtCall: 137 });
    const oldRun = ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;
    expect(old.calls).toHaveLength(137);
    // Cut: no prune, no stamp.
    expect(stamped(db)).toBe(false);

    // The old process may still be reading: nobody takes it over yet.
    expect(qatarReadCut(db, START + 10_000)).toBe("wait");
    expect(qatarReadCut(db, START + 31_000)).toBe("resume");

    now = START + 90_000;
    const next = process_();
    const stats = await ingestQatarSchedule(db, next.fetch, resuming, { clock, delayMs: 0 });

    expect(stats.resumed_at).toBe(137);
    expect(next.calls).toHaveLength(WHOLE_READ - 137);
    const asked = [...keys(old.calls), ...keys(next.calls)];
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked).toHaveLength(WHOLE_READ);
    // In the order the read began with.
    expect(asked).toEqual(storedRead(db).calls);

    // Closed: stamped, nothing left to finish.
    expect(stats.outcome).toBe("partial"); // the call in flight at the cut was lost
    expect(stats.routes_attempted).toBe(WHOLE_READ);
    expect(stamped(db)).toBe(true);
    unstamp(db);
    expect(qatarReadCut(db, now + 60_000)).toBe("none");
    expect(coverageRows(db)).toBe(WHOLE_READ - 1);

    // The old process turns out to be alive: its hung call answers. It keeps
    // that answer, takes no further call, and closes nothing a second time.
    old.answerHungCall([]);
    const oldStats = await oldRun;
    expect(oldStats.outcome).toBe("yielded");
    expect(old.calls).toHaveLength(137);
    expect(coverageRows(db)).toBe(WHOLE_READ);
    expect(stamped(db)).toBe(false);
    db.close();
  });

  test("a read cut three times is still one whole read's calls", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    // Every tenth call of the first two processes fails.
    let n = 0;
    const answer = (): Answer => (n++ % 10 === 0 ? null : []);
    const procs = [
      process_({ dieAtCall: 50, answer }),
      process_({ dieAtCall: 70, answer }),
      process_(),
    ];

    void ingestQatarSchedule(db, procs[0].fetch, live, { clock, delayMs: 0 });
    await procs[0].died;
    now += 40_000;
    void ingestQatarSchedule(db, procs[1].fetch, resuming, { clock, delayMs: 0 });
    await procs[1].died;
    now += 40_000;
    const last = await ingestQatarSchedule(db, procs[2].fetch, resuming, { clock, delayMs: 0 });

    const asked = procs.flatMap((p) => keys(p.calls));
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    expect(last.resumed_at).toBe(120);
    // 118 calls were answered before the cuts (two were in flight), 12 of them
    // with a failure; the whole read's counts carry over.
    expect(last.routes_failed).toBe(12);
    expect(last.routes_attempted).toBe(WHOLE_READ);
    expect(last.outcome).toBe("partial");
    // 40 s lain before each of the two takeovers, failed calls between them.
    expect(storedRead(db).behindMs).toBe(80_000);
    expect(storedRead(db).done).toBe(true);
    expect(qatarReadCut(db, now + MIN)).toBe("none");
    db.close();
  });

  test("resumed after Doha's midnight, it asks the pages the read began with", async () => {
    const db = makeSyntheticDb();
    // 23:59:30 in Doha; the resume lands at 00:00:30 the next day.
    const start = Date.parse("2026-12-01T20:59:30Z");
    let now = start;
    const clock = () => now;
    const old = process_({ dieAtCall: 60 });
    void ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;

    now = start + MIN;
    const next = process_();
    await ingestQatarSchedule(db, next.fetch, resuming, { clock, delayMs: 0 });

    // A read begun now would leave out what Doha has by now called yesterday.
    expect(keys(next.calls).some((k) => /^DOH-...-2026-12-01$/.test(k))).toBe(true);
    const asked = [...keys(old.calls), ...keys(next.calls)];
    expect(asked).toEqual(storedRead(db).calls);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    db.close();
  });

  test("two connections on one database file, as two processes are", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qatar-read-resume-"));
    const path = join(dir, "db.sqlite");
    const oldDb = openFileDb(path);
    // The new process opens the file the way the server does.
    const newDb = openDatabase(path);
    // Two commits a call: synced ones would be the slowest thing in the suite.
    newDb.exec("PRAGMA synchronous = OFF");
    try {
      let now = START;
      const clock = () => now;
      const old = process_({ dieAtCall: 181 });
      const oldRun = ingestQatarSchedule(oldDb, old.fetch, live, { clock, delayMs: 0 });
      await old.died;

      expect(qatarReadCut(newDb, START + 5_000)).toBe("wait");
      now = START + MIN;
      expect(qatarReadCut(newDb, now)).toBe("resume");
      const next = process_();
      const stats = await ingestQatarSchedule(newDb, next.fetch, resuming, { clock, delayMs: 0 });
      expect(stats.resumed_at).toBe(181);

      // The old process was alive after all, and finds the read taken.
      old.answerHungCall([]);
      expect((await oldRun).outcome).toBe("yielded");

      const asked = [...keys(old.calls), ...keys(next.calls)];
      expect(asked).toHaveLength(WHOLE_READ);
      expect(new Set(asked).size).toBe(WHOLE_READ);
      expect(coverageRows(oldDb)).toBe(WHOLE_READ);
      expect(qatarReadCut(oldDb, now + MIN)).toBe("none");
    } finally {
      oldDb.close();
      newDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an old process that outlives the takeover takes no further call", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: 100 });
    const oldRun = ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;

    // The new process is mid-read when the old one's stalled call answers.
    now = START + MIN;
    const next = process_({ dieAtCall: 50 });
    void ingestQatarSchedule(db, next.fetch, resuming, { clock, delayMs: 0 });
    await next.died;
    old.answerHungCall([]);

    expect((await oldRun).outcome).toBe("yielded");
    expect(old.calls).toHaveLength(100);
    expect(next.calls).toHaveLength(50);
    const asked = [...keys(old.calls), ...keys(next.calls)];
    expect(new Set(asked).size).toBe(150);
    db.close();
  });

  test("relieved by a taker that stops before its first call, the old process takes no call back", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: 100 });
    const oldRun = ingestQatarSchedule(db, old.fetch, live, {
      clock,
      delayMs: 0,
      processId: "old",
    });
    await old.died;

    // The taker takes the read over and is stopped before it takes a call, so
    // the stored place is still the old process's next call: the one case in
    // which the place alone would let the old process read on.
    now = START + 40_000;
    const taker = process_();
    const takerStats = await ingestQatarSchedule(
      db,
      taker.fetch,
      { isCurrent: () => false, resuming: true },
      { clock, delayMs: 0, processId: "taker" }
    );
    expect(takerStats.outcome).toBe("abandoned");
    expect(taker.calls).toHaveLength(0);
    expect(storedRead(db).owner).toStartWith("taker/");
    expect(storedRead(db).next).toBe(100);

    // The old process's stalled call answers: the read is no longer its own.
    old.answerHungCall([]);
    expect((await oldRun).outcome).toBe("yielded");
    expect(old.calls).toHaveLength(100);
    // Nor does it count its late answer into a read another run holds.
    expect(storedRead(db).ok).toBe(99);

    now += 31_000;
    const last = process_();
    const stats = await ingestQatarSchedule(db, last.fetch, resuming, {
      clock,
      delayMs: 0,
      processId: "last",
    });
    expect(stats.resumed_at).toBe(100);
    const asked = [...keys(old.calls), ...keys(last.calls)];
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    expect(storedRead(db).ok).toBe(WHOLE_READ - 1);
    db.close();
  });

  test("two runs can't both take a cut read: the second waits on the first", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: 100 });
    void ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;

    now = START + 40_000;
    const first = process_({ dieAtCall: 1 });
    void ingestQatarSchedule(db, first.fetch, resuming, { clock, delayMs: 0 });
    await first.died;
    expect(qatarReadCut(db, now)).toBe("wait");

    const waiter = steppedWait((ms) => {
      now += ms;
    });
    const second = process_();
    const run = ingestQatarSchedule(db, second.fetch, resuming, {
      clock,
      delayMs: 0,
      wait: waiter.wait,
    });
    await waiter.step();
    expect(second.calls).toHaveLength(0);
    // The first never answers again; half a minute quiet, the second has it.
    await waiter.step();
    const stats = await run;
    expect(stats.resumed_at).toBe(101);
    const asked = [...keys(old.calls), ...keys(first.calls), ...keys(second.calls)];
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    db.close();
  });

  test("cut after its last call, the read is only closed, and only once", async () => {
    const db = makeSyntheticDb();
    unstamp(db);
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: WHOLE_READ });
    const oldRun = ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;
    expect(stamped(db)).toBe(false);

    now = START + MIN;
    const next = process_();
    const stats = await ingestQatarSchedule(db, next.fetch, resuming, { clock, delayMs: 0 });

    expect(next.calls).toHaveLength(0);
    expect(stats.outcome).toBe("partial");
    expect(qatarReadCut(db, now + MIN)).toBe("none");
    expect(stamped(db)).toBe(true);
    unstamp(db);

    // The old process's last call answers after all: it reaches the close
    // itself, finds the read closed, and closes nothing again.
    old.answerHungCall([]);
    expect((await oldRun).outcome).toBe("yielded");
    expect(stamped(db)).toBe(false);
    db.close();
  });

  test("a close that fails half way closes nothing: the next process can still finish", async () => {
    const db = makeSyntheticDb();
    unstamp(db);
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: WHOLE_READ });
    void ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;

    // The close prunes this table after it has pruned the schedule.
    const ddl = db
      .query("SELECT sql FROM sqlite_master WHERE name = 'qatar_equipment_history'")
      .get() as { sql: string };
    db.exec("DROP TABLE qatar_equipment_history");
    now = START + 40_000;
    const failing = ingestQatarSchedule(db, process_().fetch, resuming, { clock, delayMs: 0 });
    await expect(failing).rejects.toThrow();
    expect(storedRead(db).done).toBe(false);
    expect(stamped(db)).toBe(false);

    db.exec(ddl.sql);
    now += 40_000;
    expect(qatarReadCut(db, now)).toBe("resume");
    const stats = await ingestQatarSchedule(db, process_().fetch, resuming, { clock, delayMs: 0 });
    expect(stats.outcome).toBe("partial");
    expect(storedRead(db).done).toBe(true);
    expect(stamped(db)).toBe(true);
    db.close();
  });

  test("a resumed read stops for the next whole read when its hour runs out", async () => {
    const db = makeSyntheticDb();
    let now = START;
    await cutLateInItsHour(
      db,
      () => now,
      (ms) => {
        now += ms;
      }
    );
    expect(now).toBeGreaterThan(START + 39 * MIN);

    // Slower still: every call of the resume takes a minute.
    now = START + 40 * MIN;
    const slow = process_({ now: () => now });
    const slowFetch = ((o: string, d: string, date: string) => {
      const answer = slow.fetch(o, d, date);
      now += MIN;
      return answer;
    }) as unknown as typeof fetchByRoute;
    const stats = await ingestQatarSchedule(db, slowFetch, resuming, {
      clock: () => now,
      delayMs: 0,
    });

    // 40 min in, a call a minute, none within a minute of the hour's end.
    expect(slow.calls).toHaveLength(19);
    expect((slow.calls.at(-1) as Call).at).toBeLessThan(START + HOUR - MIN);
    expect(stats.outcome).toBe("partial");
    // Closed, so the whole read that follows starts clean.
    expect(qatarReadCut(db, now)).toBe("none");
    db.close();
  });

  test("a resumed read stops before the runner's next run, when that comes first", async () => {
    const db = makeSyntheticDb();
    let now = START;
    await cutLateInItsHour(
      db,
      () => now,
      (ms) => {
        now += ms;
      }
    );
    expect(now).toBeGreaterThan(START + 39 * MIN);

    now = START + 40 * MIN;
    const slow = process_();
    const slowFetch = ((o: string, d: string, date: string) => {
      const answer = slow.fetch(o, d, date);
      now += MIN;
      return answer;
    }) as unknown as typeof fetchByRoute;
    const stats = await ingestQatarSchedule(
      db,
      slowFetch,
      { isCurrent: () => true, resuming: true, nextRunAt: START + 45 * MIN },
      { clock: () => now, delayMs: 0 }
    );
    expect(slow.calls).toHaveLength(4);
    expect(stats.outcome).toBe("partial");
    db.close();
  });

  test("the close prunes the routes read before the cut too", async () => {
    const db = makeSyntheticDb();
    const startSec = START / 1000;
    // Departed 10 h before the read. DOH-JFK is the first route, read before
    // the cut; DOH-LHR is read by the resume.
    addQatarRow(db, "QR701", startSec - 10 * 3600, "Starlink", { arrivalAirport: "JFK" });
    addQatarRow(db, "QR1", startSec - 10 * 3600, "Starlink");
    let now = START;
    const clock = () => now;
    const old = process_({ dieAtCall: 10 });
    void ingestQatarSchedule(db, old.fetch, live, { clock, delayMs: 0 });
    await old.died;
    expect(db.query("SELECT COUNT(*) AS n FROM qatar_schedule").get()).toEqual({ n: 2 });

    now = START + MIN;
    const stats = await ingestQatarSchedule(db, process_().fetch, resuming, {
      clock,
      delayMs: 0,
    });
    expect(stats.pruned).toBe(2);
    expect(db.query("SELECT COUNT(*) AS n FROM qatar_schedule").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("what a resumed read's close may prune", () => {
  const START = Date.parse("2026-12-01T19:49:55Z");

  test("a route that failed before the cut keeps its rows, whatever an earlier read covered", async () => {
    const db = makeSyntheticDb();
    const startSec = START / 1000;
    addQatarRow(db, "QR701", startSec - 10 * 3600, "Starlink", { arrivalAirport: "JFK" });
    addQatarRow(db, "QR725", startSec - 10 * 3600, "Starlink", { arrivalAirport: "ORD" });
    // An hour ago every page was read and showed no flight, so none is due,
    // but for these three: their last read is over a day old.
    const due = ["DOH-JFK-2026-12-01", "DOH-ORD-2026-12-01", "DOH-SEA-2026-12-01"];
    for (const [o, d] of ROUTES) {
      for (let day = 1; day <= 7; day++) {
        const date = `2026-12-0${day}`;
        const hoursAgo = due.includes(`${o}-${d}-${date}`) ? 25 : 1;
        recordQatarFetchCoverage(db, o, d, date, startSec - hoursAgo * 3600);
      }
    }

    // DOH-JFK fails, DOH-ORD answers, and the read is cut in its last call.
    const asked: string[] = [];
    let reached!: () => void;
    const died = new Promise<void>((r) => {
      reached = r;
    });
    const oldFetch = ((o: string, d: string, date: string) => {
      asked.push(`${o}-${d}-${date}`);
      if (asked.length === due.length) {
        reached();
        return new Promise<Answer>(() => {});
      }
      return Promise.resolve(d === "JFK" ? null : []);
    }) as unknown as typeof fetchByRoute;
    void ingestQatarSchedule(db, oldFetch, live, { now: START, delayMs: 0 });
    await died;
    expect(asked).toEqual(due);

    const stats = await ingestQatarSchedule(db, process_().fetch, resuming, {
      now: START + MIN,
      delayMs: 0,
    });
    expect(stats.outcome).toBe("partial");
    const left = db.query("SELECT flight_number FROM qatar_schedule").all();
    expect(left).toEqual([{ flight_number: "QR701" }]);
    db.close();
  });
});

describe("a boot finishes a cut read only while it is not far behind", () => {
  const START = Date.parse("2026-12-01T19:49:55Z");

  test("within a minute and a half of its last call, and not after", async () => {
    const db = makeSyntheticDb();
    const old = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, old.fetch, live, { now: START, delayMs: 0, processId: "old" });
    await old.died;

    expect(qatarReadResumable(db, START + 29_999)).toBe("wait");
    expect(qatarReadResumable(db, START + 30_000)).toBe("resume");
    expect(qatarReadResumable(db, START + 90_000)).toBe("resume");
    // A minute and a half old, where a read 40 minutes old is finished above:
    // what counts is how long it lay, not how old it is.
    expect(qatarReadResumable(db, START + 90_001)).toBe("none");
    expect(qatarReadResumable(db, START + 20 * MIN)).toBe("none");
    // The stored read is a cut one all the same, as a scheduled run sees it.
    expect(qatarReadCut(db, START + 90_001)).toBe("resume");

    const before = getMeta(db, "qatarReadProgress", "QR") as string;
    const late = process_();
    const stats = await ingestQatarSchedule(db, late.fetch, resuming, {
      now: START + 90_001,
      delayMs: 0,
      processId: "new",
    });
    expect(stats.outcome).toBe("yielded");
    expect(late.calls).toHaveLength(0);
    expect(getMeta(db, "qatarReadProgress", "QR")).toBe(before);

    const inTime = process_();
    const finished = await ingestQatarSchedule(db, inTime.fetch, resuming, {
      now: START + 90_000,
      delayMs: 0,
      processId: "new",
    });
    expect(finished.resumed_at).toBe(137);
    expect(inTime.calls).toHaveLength(WHOLE_READ - 137);
    expect(storedRead(db).behindMs).toBe(90_000);
    db.close();
  });

  test("the time it lay cut adds up over every cut", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const first = process_({ dieAtCall: 50 });
    void ingestQatarSchedule(db, first.fetch, live, { clock, delayMs: 0 });
    await first.died;
    expect(storedRead(db).behindMs).toBe(0);

    now += 50_000;
    const second = process_({ dieAtCall: 70 });
    void ingestQatarSchedule(db, second.fetch, resuming, { clock, delayMs: 0 });
    await second.died;
    expect(storedRead(db).behindMs).toBe(50_000);

    // Cut again: 40 s more is a minute and a half in all, 41 s is over it.
    expect(qatarReadResumable(db, now + 40_000)).toBe("resume");
    expect(qatarReadResumable(db, now + 41_000)).toBe("none");
    now += 41_000;
    const third = process_();
    const stats = await ingestQatarSchedule(db, third.fetch, resuming, { clock, delayMs: 0 });
    expect(stats.outcome).toBe("yielded");
    expect(third.calls).toHaveLength(0);
    expect(storedRead(db).done).toBe(false);
    db.close();
  });

  test("a scheduled run that joins a read is not held to it: it finishes the part, and reads no whole one on top", async () => {
    const db = makeSyntheticDb();
    const first = process_({ dieAtCall: 15 });
    void ingestQatarSchedule(db, first.fetch, live, { now: START, delayMs: 0, processId: "old" });
    await first.died;

    const second = process_();
    const stats = await ingestQatarSchedule(db, second.fetch, live, {
      now: START + 5 * MIN,
      delayMs: 0,
      processId: "new",
    });
    expect(stats.resumed_at).toBe(15);
    const asked = [...keys(first.calls), ...keys(second.calls)];
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    expect(storedRead(db).behindMs).toBe(5 * MIN);
    db.close();
  });

  test("a read stored before the count existed starts it from nothing", async () => {
    const db = makeSyntheticDb();
    const old = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, old.fetch, live, { now: START, delayMs: 0 });
    await old.died;
    const { behindMs, ...asStoredBefore } = storedRead(db);
    expect(behindMs).toBe(0);
    setMeta(db, "qatarReadProgress", JSON.stringify(asStoredBefore), "QR");

    expect(qatarReadResumable(db, START + MIN)).toBe("resume");
    const next = process_();
    const stats = await ingestQatarSchedule(db, next.fetch, resuming, {
      now: START + MIN,
      delayMs: 0,
    });
    expect(stats.resumed_at).toBe(137);
    expect(next.calls).toHaveLength(WHOLE_READ - 137);
    expect(storedRead(db).behindMs).toBe(MIN);
    db.close();
  });
});

describe("the hour comes due in two processes at once", () => {
  const START = Date.parse("2026-12-01T19:49:55Z");

  test("the second starts no read of its own; it finishes the first's when that one is stopped", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const first = process_({ dieAtCall: 90 });
    void ingestQatarSchedule(db, first.fetch, live, { clock, delayMs: 0, processId: "old" });
    await first.died;

    // One second later the same hour comes due in the new process.
    now = START + 1_000;
    const follower = steppedWait((ms) => {
      now += ms;
    });
    const second = process_();
    const run = ingestQatarSchedule(db, second.fetch, live, {
      clock,
      delayMs: 0,
      processId: "new",
      wait: follower.wait,
    });
    await follower.step(); // +15 s: the first read is 16 s quiet, not yet given up
    expect(second.calls).toHaveLength(0);
    await follower.step(); // +30 s: 31 s quiet, taken over
    const stats = await run;

    expect(follower.waits()).toBe(2);
    expect(stats.resumed_at).toBe(90);
    expect(second.calls).toHaveLength(WHOLE_READ - 90);
    const asked = [...keys(first.calls), ...keys(second.calls)];
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    expect(qatarReadCut(db, now + MIN)).toBe("none");
    db.close();
  });

  test("the second asks nothing when the first finishes", async () => {
    const db = makeSyntheticDb();
    let now = START;
    const clock = () => now;
    const first = process_({ dieAtCall: 150 });
    const firstRun = ingestQatarSchedule(db, first.fetch, live, {
      clock,
      delayMs: 0,
      processId: "new",
    });
    await first.died;

    now = START + 2_000;
    const follower = steppedWait((ms) => {
      now += ms;
    });
    const second = process_();
    const run = ingestQatarSchedule(db, second.fetch, live, {
      clock,
      delayMs: 0,
      processId: "old",
      wait: follower.wait,
    });
    await follower.isWaiting();
    // The first process's stalled call answers and it reads on to the end.
    first.answerHungCall([]);
    expect((await firstRun).outcome).toBe("success");
    await follower.step();
    const stats = await run;

    expect(stats.outcome).toBe("yielded");
    expect(second.calls).toHaveLength(0);
    expect(first.calls).toHaveLength(WHOLE_READ);
    db.close();
  });

  test("a following run the runner abandons stops there", async () => {
    const db = makeSyntheticDb();
    const first = process_({ dieAtCall: 20 });
    void ingestQatarSchedule(db, first.fetch, live, { now: START, delayMs: 0, processId: "old" });
    await first.died;
    const before = getMeta(db, "qatarReadProgress", "QR");

    let current = true;
    const second = process_();
    const stats = await ingestQatarSchedule(
      db,
      second.fetch,
      { isCurrent: () => current },
      {
        now: START + 1_000,
        delayMs: 0,
        processId: "new",
        wait: async () => {
          current = false;
        },
      }
    );
    expect(stats.outcome).toBe("abandoned");
    expect(second.calls).toHaveLength(0);
    expect(getMeta(db, "qatarReadProgress", "QR")).toBe(before as string);
    db.close();
  });

  test("the second finds the first already stopped: it finishes that read, and starts none", async () => {
    const db = makeSyntheticDb();
    const first = process_({ dieAtCall: 15 });
    void ingestQatarSchedule(db, first.fetch, live, { now: START, delayMs: 0, processId: "old" });
    await first.died;

    // The old process read ten seconds and exited; the new one's own run
    // comes 40 s after that read began.
    const second = process_();
    const stats = await ingestQatarSchedule(db, second.fetch, live, {
      now: START + 40_000,
      delayMs: 0,
      processId: "new",
    });
    expect(stats.resumed_at).toBe(15);
    const asked = [...keys(first.calls), ...keys(second.calls)];
    expect(asked).toHaveLength(WHOLE_READ);
    expect(new Set(asked).size).toBe(WHOLE_READ);
    db.close();
  });

  test("last hour's cut read, a few milliseconds short of an hour old, is not joined", async () => {
    const db = makeSyntheticDb();
    const lastHour = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, lastHour.fetch, live, {
      now: START,
      delayMs: 0,
      processId: "old",
    });
    await lastHour.died;

    for (const [early, touched] of [
      [5, false],
      [5, true],
    ] as const) {
      const due = START + HOUR - early;
      if (touched) {
        // Still alive and reading an hour on: the due run replaces it all the same.
        const stored = JSON.parse(getMeta(db, "qatarReadProgress", "QR") as string);
        setMeta(
          db,
          "qatarReadProgress",
          JSON.stringify({ ...stored, touchedAt: due - 1_000 }),
          "QR"
        );
      }
      const fresh = process_();
      const stats = await ingestQatarSchedule(db, fresh.fetch, live, {
        now: due,
        delayMs: 0,
        processId: `new-${touched}`,
        wait: () => {
          throw new Error("waited on last hour's read");
        },
      });
      expect(stats.resumed_at).toBeNull();
      expect(fresh.calls).toHaveLength(WHOLE_READ);
      // Put last hour's cut read back for the second case.
      if (!touched) {
        const cut = process_({ dieAtCall: 137 });
        void ingestQatarSchedule(db, cut.fetch, live, { now: START, delayMs: 0, processId: "old" });
        await cut.died;
      }
    }
    db.close();
  });

  test("a run this same process abandoned is not followed: the next run reads afresh", async () => {
    const db = makeSyntheticDb();
    const stuck = process_({ dieAtCall: 40 });
    const stuckRun = ingestQatarSchedule(db, stuck.fetch, live, { now: START, delayMs: 0 });
    await stuck.died;

    const fresh = process_();
    const stats = await ingestQatarSchedule(db, fresh.fetch, live, {
      now: START + 1_000,
      delayMs: 0,
      wait: () => {
        throw new Error("followed its own abandoned run");
      },
    });
    expect(stats.resumed_at).toBeNull();
    expect(fresh.calls).toHaveLength(WHOLE_READ);

    stuck.answerHungCall([]);
    expect((await stuckRun).outcome).toBe("yielded");
    expect(stuck.calls).toHaveLength(40);
    db.close();
  });
});

describe("what is never taken up again", () => {
  const START = Date.parse("2026-12-01T18:49:55Z");
  const whole = async (db: Database, answer?: () => Answer) => {
    const p = process_({ answer });
    const stats = await ingestQatarSchedule(db, p.fetch, live, { now: START, delayMs: 0 });
    return { p, stats };
  };

  test("a whole read", async () => {
    const db = makeSyntheticDb();
    const { p, stats } = await whole(db);
    expect(stats.outcome).toBe("success");
    expect(stats.resumed_at).toBeNull();
    expect(p.calls).toHaveLength(WHOLE_READ);
    expect(stamped(db)).toBe(true);
    unstamp(db);

    for (const after of [1_000, MIN, 30 * MIN, 59 * MIN]) {
      expect(qatarReadCut(db, START + after)).toBe("none");
    }
    // Even asked to resume, a run finds nothing and asks Qatar nothing.
    const again = process_();
    const resumed = await ingestQatarSchedule(db, again.fetch, resuming, {
      now: START + MIN,
      delayMs: 0,
    });
    expect(resumed.outcome).toBe("yielded");
    expect(again.calls).toHaveLength(0);
    expect(stamped(db)).toBe(false);
    db.close();
  });

  test("a read the breaker ended in an outage", async () => {
    const db = makeSyntheticDb();
    const { p, stats } = await whole(db, () => null);
    expect(stats.outcome).toBe("error");
    expect(stats.breaker_tripped).toBe(true);
    expect(p.calls.length).toBeLessThan(WHOLE_READ);
    expect(qatarReadCut(db, START + 2 * MIN)).toBe("none");
    db.close();
  });

  test("a cut read once its hour is over: the next whole read covers it", async () => {
    const db = makeSyntheticDb();
    // Cut a minute before its hour ends: a boot then finds it not far behind,
    // so nothing but the hour's end can refuse it.
    let now = START;
    await cutLateInItsHour(
      db,
      () => now,
      (ms) => {
        now += ms;
      },
      26_030
    );
    expect(now).toBeGreaterThan(START + 59 * MIN);
    expect(qatarReadResumable(db, START + HOUR - 1)).toBe("resume");
    expect(qatarReadResumable(db, START + HOUR)).toBe("none");
    expect(qatarReadCut(db, START + HOUR)).toBe("none");

    const late = process_();
    const stats = await ingestQatarSchedule(db, late.fetch, resuming, {
      now: START + HOUR,
      delayMs: 0,
      processId: "new",
    });
    expect(stats.outcome).toBe("yielded");
    expect(late.calls).toHaveLength(0);

    // The whole read that follows, in another process, is one of its
    // own and waits on nobody.
    const fresh = process_();
    const whole_ = await ingestQatarSchedule(db, fresh.fetch, live, {
      now: START + HOUR,
      delayMs: 0,
      processId: "new",
      wait: () => {
        throw new Error("waited on a read past its hour");
      },
    });
    expect(whole_.resumed_at).toBeNull();
    expect(fresh.calls).toHaveLength(WHOLE_READ);
    db.close();
  });

  test("a cut read stored by the release that read every page hourly", async () => {
    const db = makeSyntheticDb();
    const old = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, old.fetch, live, { now: START, delayMs: 0 });
    await old.died;
    // Its place was a number into dates by routes, which says nothing here.
    const { calls, ...rest } = storedRead(db);
    expect(calls).toHaveLength(WHOLE_READ);
    const itsOwn = {
      ...rest,
      dates: ["2026-12-01", "2026-12-02", "2026-12-03"],
      farOffset: 2,
      routesKey: "0ther1ist",
    };
    setMeta(db, "qatarReadProgress", JSON.stringify(itsOwn), "QR");

    expect(qatarReadCut(db, START + MIN)).toBe("none");
    const boot = process_();
    const left = await ingestQatarSchedule(db, boot.fetch, resuming, {
      now: START + MIN,
      delayMs: 0,
    });
    expect(left.outcome).toBe("yielded");
    expect(boot.calls).toHaveLength(0);

    // The next scheduled read is a read of its own, and leaves out what the
    // old release got through.
    const next = process_();
    const stats = await ingestQatarSchedule(db, next.fetch, live, {
      now: START + HOUR,
      delayMs: 0,
    });
    expect(stats.outcome).toBe("success");
    const answered = new Set(keys(old.calls).slice(0, -1));
    expect(keys(next.calls).filter((k) => answered.has(k))).toEqual([]);
    db.close();
  });

  test("a cut read stamped by a clock that ran ahead", async () => {
    const db = makeSyntheticDb();
    // Written 50 min fast, then the clock was set right.
    const fast = START + 50 * MIN;
    const old = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, old.fetch, live, { now: fast, delayMs: 0 });
    await old.died;
    expect(qatarReadCut(db, START)).toBe("none");

    // A run on the right clock neither waits for it nor finishes it.
    const fresh = process_();
    const stats = await ingestQatarSchedule(db, fresh.fetch, live, {
      now: START,
      delayMs: 0,
      processId: "after",
      wait: () => {
        throw new Error("waited on a read from the future");
      },
    });
    expect(stats.resumed_at).toBeNull();
    expect(fresh.calls).toHaveLength(WHOLE_READ);
    db.close();
  });

  test("a run the runner abandoned between two calls: it takes no further call", async () => {
    const db = makeSyntheticDb();
    // isCurrent is asked before a call is taken and after it answers; the
    // seventh asking is the fourth call's "before".
    let asked = 0;
    const ctx: JobRunContext = { isCurrent: () => ++asked < 7 };
    const p = process_();
    const stats = await ingestQatarSchedule(db, p.fetch, ctx, { now: START, delayMs: 0 });
    expect(stats.outcome).toBe("abandoned");
    expect(p.calls).toHaveLength(3);
    expect(stats.routes_attempted).toBe(3);
    db.close();
  });

  test("a stored place this code can't read", async () => {
    const db = makeSyntheticDb();
    for (const junk of ["", "not json", "{}", "[]", "null"]) {
      setMeta(db, "qatarReadProgress", junk, "QR");
      expect(qatarReadCut(db, START)).toBe("none");
    }
    // A real cut read is resumable; with any one field broken it is not.
    const old = process_({ dieAtCall: 137 });
    void ingestQatarSchedule(db, old.fetch, live, { now: START, delayMs: 0 });
    await old.died;
    const good = JSON.parse(getMeta(db, "qatarReadProgress", "QR") as string);
    expect(qatarReadCut(db, START + MIN)).toBe("resume");
    const broken: Record<string, unknown> = {
      owner: 7,
      startedAt: "then",
      touchedAt: null,
      calls: [],
      next: "137",
      ok: null,
      failed: "0",
      done: "false",
      behindMs: "0",
    };
    expect(Object.keys(broken).sort()).toEqual(Object.keys(good).sort());
    for (const [field, value] of Object.entries(broken)) {
      setMeta(db, "qatarReadProgress", JSON.stringify({ ...good, [field]: value }), "QR");
      expect([field, qatarReadCut(db, START + MIN)]).toEqual([field, "none"]);
    }
    for (const call of [2, "DOH-JFK", "DOH-JFK-2026-12-01 "]) {
      setMeta(db, "qatarReadProgress", JSON.stringify({ ...good, calls: [call] }), "QR");
      expect([call, qatarReadCut(db, START + MIN)]).toEqual([call, "none"]);
    }
    // A count below nothing would let a read be finished however late.
    setMeta(db, "qatarReadProgress", JSON.stringify({ ...good, behindMs: -1 }), "QR");
    expect(qatarReadCut(db, START + MIN)).toBe("none");
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The runner's side: when the question is asked, and what a resumed run is
// ─────────────────────────────────────────────────────────────────────────────

/** Timers fire in due order as time advances, so two boots of one job can be
 * replayed on one timeline. */
function timeline(startMs: number) {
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
      await new Promise((r) => setTimeout(r, 0));
    }
    now = endMs;
  };
  return { clock, runUntil };
}

function memoryStamps(): JobStampStore & { map: Map<string, number> } {
  const map = new Map<string, number>();
  return { map, read: (n) => map.get(n) ?? null, write: (n, ms) => void map.set(n, ms) };
}

describe("startJob: finishing a run a restart cut", () => {
  const BOOT = Date.parse("2026-12-01T19:50:59Z");
  const sec = (tl: ReturnType<typeof timeline>) => Math.round((tl.clock.now() - BOOT) / 1000);

  function boot(opts: {
    lastStartAgoMs: number | null;
    verdicts: ResumeVerdict[] | (() => ResumeVerdict);
    run?: () => unknown;
  }) {
    const tl = timeline(BOOT);
    const stamps = memoryStamps();
    if (opts.lastStartAgoMs !== null) stamps.write("t_resume", BOOT - opts.lastStartAgoMs);
    const asked: number[] = [];
    const runs: Array<{ atSec: number; resuming: boolean }> = [];
    const queue = Array.isArray(opts.verdicts) ? [...opts.verdicts] : null;
    const job = startJob({
      name: "t_resume",
      intervalMs: HOUR,
      initialDelayMs: 45_000,
      stamps,
      clock: tl.clock,
      resume: {
        check: () => {
          asked.push(sec(tl));
          if (queue) return queue.shift() ?? "none";
          return (opts.verdicts as () => ResumeVerdict)();
        },
        recheckMs: 15_000,
        minLeadMs: 10 * MIN,
      },
      run: (ctx) => {
        runs.push({ atSec: sec(tl), resuming: ctx.resuming === true });
        return opts.run?.();
      },
    });
    return { tl, stamps, asked, runs, job };
  }

  test("waits while the old process may be at it, then finishes it without moving the stamp", async () => {
    const b = boot({ lastStartAgoMs: 64_000, verdicts: ["wait", "wait", "resume"] });
    const stampBefore = b.stamps.map.get("t_resume");
    await b.tl.runUntil(BOOT + 10 * MIN);

    expect(b.asked).toEqual([45, 60, 75]);
    expect(b.runs).toEqual([{ atSec: 75, resuming: true }]);
    expect(b.stamps.map.get("t_resume")).toBe(stampBefore as number);

    // The schedule is the cut run's own: one hour after it started.
    await b.tl.runUntil(BOOT + HOUR);
    expect(b.runs).toEqual([
      { atSec: 75, resuming: true },
      { atSec: 3600 - 64, resuming: false },
    ]);
    expect(b.stamps.map.get("t_resume")).toBe(BOOT + HOUR - 64_000);
    b.job.stop();
  });

  test("a finished run is asked about once and not run again", async () => {
    const b = boot({ lastStartAgoMs: 5 * MIN, verdicts: ["none"] });
    await b.tl.runUntil(BOOT + 30 * MIN);
    expect(b.asked).toEqual([45]);
    expect(b.runs).toEqual([]);
    b.job.stop();
  });

  test("a boot that runs on the usual delay asks nothing", async () => {
    for (const lastStartAgoMs of [null, 2 * HOUR]) {
      const b = boot({ lastStartAgoMs, verdicts: () => "resume" });
      await b.tl.runUntil(BOOT + 5 * MIN);
      expect(b.asked).toEqual([]);
      expect(b.runs).toEqual([{ atSec: 45, resuming: false }]);
      b.job.stop();
    }
  });

  test("no resume starts close to the next scheduled run", async () => {
    const late = boot({ lastStartAgoMs: 55 * MIN, verdicts: () => "resume" });
    await late.tl.runUntil(BOOT + 6 * MIN);
    expect(late.asked).toEqual([]);
    expect(late.runs).toEqual([{ atSec: 5 * 60, resuming: false }]);
    late.job.stop();

    // Unfinished and never quiet: the asking stops ten minutes before the run.
    const busy = boot({ lastStartAgoMs: 40 * MIN, verdicts: () => "wait" });
    await busy.tl.runUntil(BOOT + 21 * MIN);
    expect(busy.asked[0]).toBe(45);
    expect(busy.asked.at(-1)).toBeLessThanOrEqual(10 * 60);
    expect(busy.asked.at(-1)).toBeGreaterThan(10 * 60 - 15);
    expect(busy.runs).toEqual([{ atSec: 20 * 60, resuming: false }]);
    busy.job.stop();
  });

  test("a check that throws leaves the schedule alone", async () => {
    const b = boot({
      lastStartAgoMs: MIN,
      verdicts: () => {
        throw new Error("meta unreadable");
      },
    });
    await b.tl.runUntil(BOOT + HOUR);
    expect(b.asked).toEqual([45]);
    expect(b.runs).toEqual([{ atSec: 3600 - 60, resuming: false }]);
    b.job.stop();
  });

  test("stop() drops a question still pending", async () => {
    const b = boot({ lastStartAgoMs: MIN, verdicts: () => "wait" });
    await b.tl.runUntil(BOOT + 50_000);
    expect(b.asked).toEqual([45]);
    b.job.stop();
    await b.tl.runUntil(BOOT + 5 * MIN);
    expect(b.asked).toEqual([45]);
    expect(b.runs).toEqual([]);
  });

  test("a resumed run is told when the next scheduled run is due; a scheduled run is told nothing", async () => {
    const tl = timeline(BOOT);
    const stamps = memoryStamps();
    stamps.write("t_resume", BOOT - 64_000);
    const told: Array<number | undefined> = [];
    const job = startJob({
      name: "t_resume",
      intervalMs: HOUR,
      initialDelayMs: 45_000,
      stamps,
      clock: tl.clock,
      resume: { check: () => "resume", recheckMs: 15_000, minLeadMs: 10 * MIN },
      run: (ctx) => void told.push(ctx.nextRunAt),
    });
    await tl.runUntil(BOOT + HOUR);
    expect(told).toEqual([BOOT + HOUR - 64_000, undefined]);
    job.stop();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1 Dec 2026 replayed on the real job: boot, deploy inside the read, the 65
// seconds both processes run, the old one's stop, the next hour's read
// ─────────────────────────────────────────────────────────────────────────────

describe("the deploy of 1 Dec, replayed on the Qatar job", () => {
  const CALL_MS = 1_000; // a whole read in a little over three minutes

  test("the new process finishes the read within minutes; the next whole read comes on the hour", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const calls: Array<{ by: string; key: string; at: number }> = [];

    /** One process's Qatar: every call takes CALL_MS of the timeline, and a
     * killed process's calls never answer. */
    const qatarFor = (by: string) => {
      const state = { killed: false };
      const fetch = ((o: string, d: string, date: string) => {
        if (state.killed) return new Promise<Answer>(() => {});
        calls.push({ by, key: `${o}-${d}-${date}`, at: tl.clock.now() });
        return new Promise<Answer>((resolve) => {
          tl.clock.setTimeout(() => {
            if (!state.killed) resolve([]);
          }, CALL_MS);
        });
      }) as unknown as typeof fetchByRoute;
      return { fetch, state };
    };

    // The old process boots with no stamp: its read starts 45 s later.
    const oldQatar = qatarFor("old");
    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: oldQatar.fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("19:50:59"));
    const readStart = metaJobStamps(db).read("qatar_schedule_ingester");
    expect(readStart).toBe(at("19:49:55"));

    // The deploy: the new process boots while the old one reads on.
    const newQatar = qatarFor("new");
    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: newQatar.fetch,
      delayMs: 0,
    });
    // The old process stops 64 s later.
    await tl.runUntil(at("19:52:03"));
    oldQatar.state.killed = true;
    oldJob?.stop();
    const byOld = calls.filter((c) => c.by === "old").length;
    expect(byOld).toBeGreaterThan(100);
    expect(byOld).toBeLessThan(WHOLE_READ);
    expect(calls.filter((c) => c.by === "new")).toHaveLength(0);

    // Ten minutes on: the read is whole, each call made once.
    await tl.runUntil(at("20:02:03"));
    const firstRead = calls.map((c) => c.key);
    expect(firstRead).toHaveLength(WHOLE_READ);
    expect(new Set(firstRead).size).toBe(WHOLE_READ);
    const byNew = calls.filter((c) => c.by === "new");
    expect(byNew).toHaveLength(WHOLE_READ - byOld);
    // Taken up within a minute of the old process's stop, done within five.
    expect(byNew[0].at - at("19:52:03")).toBeGreaterThanOrEqual(30_000);
    expect(byNew[0].at - at("19:52:03")).toBeLessThan(MIN);
    expect((byNew.at(-1) as Call).at - at("19:52:03")).toBeLessThan(5 * MIN);
    // The stamp is still the cut read's start.
    expect(metaJobStamps(db).read("qatar_schedule_ingester")).toBe(readStart as number);
    // Every answer of this stand-in holds no flights. A remainder without any
    // says nothing about the source, so nothing is held against it.
    expect(readSourceState(db, "qatar_schedule", "QR")?.lastFailureAt ?? null).toBeNull();

    // Nothing more until the hour is up; then one more read, from that start.
    await tl.runUntil(at("20:49:54"));
    expect(calls).toHaveLength(WHOLE_READ);
    await tl.runUntil(at("20:59:00"));
    const secondRead = calls.slice(WHOLE_READ);
    expect(secondRead).toHaveLength(WHOLE_READ);
    expect(new Set(secondRead.map((c) => c.key)).size).toBe(WHOLE_READ);
    expect(secondRead[0].at).toBe(at("20:49:55"));
    expect(secondRead.every((c) => c.by === "new")).toBe(true);
    // A long read without any is an empty source.
    expect(readSourceState(db, "qatar_schedule", "QR")?.lastFailureKind).toBe("empty");

    newJob?.stop();
    db.close();
  }, 30_000);

  test("the hour comes due while both processes run: one read, finished by the new one", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T18:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const calls: Array<{ by: string; key: string; at: number }> = [];
    const qatarFor = (by: string) => {
      const state = { killed: false };
      const fetch = ((o: string, d: string, date: string) => {
        if (state.killed) return new Promise<Answer>(() => {});
        calls.push({ by, key: `${o}-${d}-${date}`, at: tl.clock.now() });
        return new Promise<Answer>((resolve) => {
          tl.clock.setTimeout(() => {
            if (!state.killed) resolve([]);
          }, CALL_MS);
        });
      }) as unknown as typeof fetchByRoute;
      return { fetch, state };
    };

    // 18:49:55: a whole read on the old process.
    const oldQatar = qatarFor("old");
    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: oldQatar.fetch,
      delayMs: 0,
      processId: "old",
    });
    await tl.runUntil(at("19:49:20"));
    expect(calls).toHaveLength(WHOLE_READ);
    calls.length = 0;

    // The deploy boots the new process 35 s before the next read is due, so
    // its own first run (45 s after boot) lands inside the old one's read.
    const newQatar = qatarFor("new");
    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: newQatar.fetch,
      delayMs: 0,
      processId: "new",
    });
    await tl.runUntil(at("19:50:25"));
    oldQatar.state.killed = true;
    oldJob?.stop();
    const byOld = calls.filter((c) => c.by === "old").length;
    expect(byOld).toBeGreaterThan(20);
    expect(calls.filter((c) => c.by === "new")).toHaveLength(0);

    await tl.runUntil(at("20:00:00"));
    expect(calls).toHaveLength(WHOLE_READ);
    expect(new Set(calls.map((c) => c.key)).size).toBe(WHOLE_READ);
    const byNew = calls.filter((c) => c.by === "new");
    expect(byNew).toHaveLength(WHOLE_READ - byOld);
    expect(byNew[0].at - at("19:50:25")).toBeLessThan(MIN);

    // The next whole read is an hour after the new process's own run, which
    // came 10 s into the old one's read: the schedule slips by that much.
    calls.length = 0;
    await tl.runUntil(at("20:50:04"));
    expect(calls).toHaveLength(0);
    await tl.runUntil(at("20:59:00"));
    expect(calls).toHaveLength(WHOLE_READ);
    expect(calls[0].at).toBe(at("20:50:05"));

    newJob?.stop();
    db.close();
  }, 30_000);

  test("both processes live through the read: one reads, the other asks nothing and reports nothing", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const calls: string[] = [];
    const flight = (o: string, d: string): QatarFlight =>
      ({
        flightNumber: "0001",
        carrier: "QR",
        mktFlightNumber: "0001",
        equipmentCode: "359",
        departureAirport: o,
        arrivalAirport: d,
        flightStatus: "SCHEDULED",
        scheduledDeparture: at("23:00:00") / 1000,
        scheduledArrival: at("23:59:00") / 1000,
      }) as QatarFlight;
    const qatarFor = (by: string) =>
      ((o: string, d: string) => {
        calls.push(by);
        return new Promise<Answer>((resolve) => {
          tl.clock.setTimeout(() => resolve([flight(o, d)]), CALL_MS);
        });
      }) as unknown as typeof fetchByRoute;

    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: qatarFor("old"),
      delayMs: 0,
      processId: "old",
    });
    // The new process boots before the old one's first read has stamped the
    // job, so it runs on the usual delay: 19:50:15, inside the read that the
    // old one starts at 19:49:55.
    await tl.runUntil(at("19:49:30"));
    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: qatarFor("new"),
      delayMs: 0,
      processId: "new",
    });
    await tl.runUntil(at("20:10:00"));

    expect(calls).toHaveLength(WHOLE_READ);
    expect(new Set(calls)).toEqual(new Set(["old"]));
    // The old process's read counted as a good one; the new process, which
    // read nothing, did not report an empty source.
    const health = readSourceState(db, "qatar_schedule", "QR");
    expect(health?.lastSuccessAt).not.toBeNull();
    expect(health?.lastFailureAt ?? null).toBeNull();

    oldJob?.stop();
    newJob?.stop();
    db.close();
  }, 30_000);

  /** One process's Qatar on a timeline: a call takes `callMs()` of it, and a
   * killed process's calls never answer. */
  function standIn(tl: ReturnType<typeof timeline>, callMs: () => number = () => CALL_MS) {
    const calls: Array<{ by: string; key: string; at: number }> = [];
    const qatarFor = (by: string) => {
      const state = { killed: false };
      const fetch = ((o: string, d: string, date: string) => {
        if (state.killed) return new Promise<Answer>(() => {});
        calls.push({ by, key: `${o}-${d}-${date}`, at: tl.clock.now() });
        return new Promise<Answer>((resolve) => {
          tl.clock.setTimeout(() => {
            if (!state.killed) resolve([]);
          }, callMs());
        });
      }) as unknown as typeof fetchByRoute;
      return { fetch, state };
    };
    return { calls, qatarFor };
  }

  // The history that put 766 calls in one hour: a crash two seconds into the
  // read, the server back ten minutes on, the whole remainder made then and
  // the next whole read 50 minutes after it.
  test("a crash at the read's start, back ten minutes on: the read is left, and no hour holds two reads", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const { calls, qatarFor } = standIn(tl);

    const oldQatar = qatarFor("old");
    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: oldQatar.fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("19:49:57"));
    oldQatar.state.killed = true;
    oldJob?.stop();
    const byOld = calls.length;
    expect(byOld).toBeGreaterThan(0);
    expect(byOld).toBeLessThan(10);

    await tl.runUntil(at("19:59:12"));
    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: qatarFor("new").fetch,
      delayMs: 0,
    });
    // Nothing is asked until the hour is up; then one whole read.
    await tl.runUntil(at("20:49:54"));
    expect(calls).toHaveLength(byOld);
    await tl.runUntil(at("20:59:00"));
    const whole = calls.slice(byOld);
    expect(whole).toHaveLength(WHOLE_READ);
    expect(new Set(whole.map((c) => c.key)).size).toBe(WHOLE_READ);
    expect(whole[0].at).toBe(at("20:49:55"));
    expect(busiestHour(calls.map((c) => c.at))).toBe(WHOLE_READ);

    newJob?.stop();
    db.close();
  }, 30_000);

  // Above, the boot's question and the read's own check both hold the cap, so
  // asked without it the read still yields and no call changes. Here the
  // question itself is held: the job is told "none" and never runs the read.
  test("back ten minutes on, the boot is told the read is left, and runs nothing for it", async () => {
    const lines: string[] = [];
    const keep = (line: unknown) => void lines.push(String(line));
    const spies = [
      spyOn(console, "log").mockImplementation(keep),
      spyOn(console, "error").mockImplementation(keep),
    ];
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const { calls, qatarFor } = standIn(tl);
    try {
      const oldQatar = qatarFor("old");
      const oldJob = startQatarScheduleIngester(db, {
        clock: tl.clock,
        fetchRoute: oldQatar.fetch,
        delayMs: 0,
      });
      await tl.runUntil(at("19:49:57"));
      oldQatar.state.killed = true;
      oldJob?.stop();
      const byOld = calls.length;

      await tl.runUntil(at("19:59:12"));
      lines.length = 0;
      const newJob = startQatarScheduleIngester(db, {
        clock: tl.clock,
        fetchRoute: qatarFor("new").fetch,
        delayMs: 0,
      });
      await tl.runUntil(at("20:49:54"));
      newJob?.stop();

      expect(calls).toHaveLength(byOld);
      expect(qatarReadCut(db, at("20:49:54"))).toBe("resume");
      const said = (text: string) => lines.filter((l) => l.includes(text));
      expect(said("the cut read has lain too long to finish")).toHaveLength(1);
      expect(said("the read is another run's")).toHaveLength(0);
    } finally {
      for (const s of spies) s.mockRestore();
      db.close();
    }
  }, 30_000);

  test("the same crash, back within the minute: the read is finished, and the hour holds little more than one read", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    const { calls, qatarFor } = standIn(tl);

    const oldQatar = qatarFor("old");
    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: oldQatar.fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("19:49:57"));
    oldQatar.state.killed = true;
    oldJob?.stop();
    const byOld = calls.length;

    // Down 20 s; the first question comes 45 s after the boot.
    await tl.runUntil(at("19:50:17"));
    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: qatarFor("new").fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("20:00:00"));
    expect(calls).toHaveLength(WHOLE_READ);
    expect(new Set(calls.map((c) => c.key)).size).toBe(WHOLE_READ);
    expect(calls[byOld].at).toBe(at("19:51:02"));

    await tl.runUntil(at("20:59:00"));
    expect(calls).toHaveLength(2 * WHOLE_READ);
    // The remainder ran at most a minute and a half late, so an hour that
    // holds it holds no more of the next read than a read asks in that time.
    const busiest = busiestHour(calls.map((c) => c.at));
    expect(busiest).toBeGreaterThan(WHOLE_READ);
    expect(busiest).toBeLessThanOrEqual(WHOLE_READ + Math.ceil(90_000 / CALL_MS) + 1);

    newJob?.stop();
    db.close();
  }, 30_000);

  test("a hand-started read the server finishes stops for the server's own next run", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:30:00Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    let callMs = CALL_MS;
    const { calls, qatarFor } = standIn(tl, () => callMs);
    // The server last read at 18:49:55, so its next read is due at 19:49:55.
    // It is down when someone runs the read by hand, which writes no stamp,
    // and stops it half a minute in.
    metaJobStamps(db).write("qatar_schedule_ingester", at("18:49:55"));
    const byHandQatar = qatarFor("hand");
    void ingestQatarSchedule(db, byHandQatar.fetch, undefined, {
      clock: () => tl.clock.now(),
      delayMs: 0,
      processId: "hand",
    });
    // Its first call comes a turn later, after the look at the reader's hold.
    await new Promise((r) => setTimeout(r, 0));
    await tl.runUntil(at("19:30:30"));
    byHandQatar.state.killed = true;
    const byHand = calls.length;
    expect(byHand).toBeGreaterThan(20);

    // The server boots and finishes it, from a Qatar that now takes half a
    // minute a call. The read's own hour runs to 20:30; the server's next
    // run does not wait that long.
    callMs = 30_000;
    const job = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: qatarFor("server").fetch,
      delayMs: 0,
      processId: "server",
    });
    await tl.runUntil(at("19:49:54"));
    const finishing = calls.slice(byHand);
    expect(finishing[0].at).toBe(at("19:31:15"));
    expect(finishing.length).toBeGreaterThan(30);
    expect((finishing.at(-1) as Call).at).toBeLessThan(at("19:48:55"));

    // So that run comes on time, and whole.
    callMs = CALL_MS;
    await tl.runUntil(at("19:59:00"));
    const whole = calls.slice(byHand + finishing.length);
    expect(whole).toHaveLength(WHOLE_READ);
    expect(whole[0].at).toBe(at("19:49:55"));

    job?.stop();
    db.close();
  }, 30_000);

  test("a deploy after the read finished starts nothing", async () => {
    const db = makeSyntheticDb();
    const tl = timeline(Date.parse("2026-12-01T19:49:10Z"));
    const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
    let asked = 0;
    const fetch = (() => {
      asked++;
      return Promise.resolve([]);
    }) as unknown as typeof fetchByRoute;

    const oldJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("19:56:00"));
    expect(asked).toBe(WHOLE_READ);
    oldJob?.stop();

    const newJob = startQatarScheduleIngester(db, {
      clock: tl.clock,
      fetchRoute: fetch,
      delayMs: 0,
    });
    await tl.runUntil(at("20:49:54"));
    expect(asked).toBe(WHOLE_READ);
    await tl.runUntil(at("20:50:00"));
    expect(asked).toBe(2 * WHOLE_READ);
    newJob?.stop();
    db.close();
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// Real processes on one database file: the takes are transactions between OS
// processes, which one JavaScript thread can only play in turn
// ─────────────────────────────────────────────────────────────────────────────

describe("real processes on one database file", () => {
  const CHILD = join(import.meta.dir, "fixtures/qatar-read-child.ts");

  function scene() {
    const dir = mkdtempSync(join(tmpdir(), "qatar-read-procs-"));
    const dbPath = join(dir, "db.sqlite");
    const go = join(dir, "go");
    // Left in WAL mode, as production's file has long been: two processes that
    // both switch a fresh file to WAL in the same instant can deadlock on the
    // lock upgrade, which SQLite answers with SQLITE_BUSY at once, whatever
    // the busy_timeout. The loser died in openDatabase and the test waited
    // out its 20 s for a child that was gone (main's run on #520's merge).
    const made = openFileDb(dbPath);
    made.exec("PRAGMA journal_mode = WAL");
    made.close();
    const log = (name: string) => join(dir, `${name}.log`);
    const lines = (name: string) =>
      existsSync(log(name)) ? readFileSync(log(name), "utf8").split("\n").filter(Boolean) : [];
    const exits = new Map<string, number>();
    /** Runs one child to its exit. Bun 1.3.13 closes a child's descriptors a
     * second time when its handle is collected (tests/helpers.ts,
     * closeBrowser), so the collect follows every exit here. */
    const child = async (
      name: string,
      mode: "start" | "resume",
      opts: { callMs: number; offsetMs?: number; dieAt?: string }
    ): Promise<number> => {
      const proc = Bun.spawn({
        cmd: [
          process.execPath,
          CHILD,
          dbPath,
          log(name),
          go,
          name,
          mode,
          String(opts.callMs),
          String(opts.offsetMs ?? 0),
          opts.dieAt ?? "never:0",
        ],
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const exit = await proc.exited;
      exits.set(name, exit);
      await closeBrowser(undefined);
      return exit;
    };
    /** Waits for every named child to have left its mark, and says at once
     * which one exited without it rather than waiting the 20 s out. */
    const reached = async (mark: string, names: string[]) => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const missing = names.filter((n) => !existsSync(`${log(n)}.${mark}`));
        if (missing.length === 0) return;
        const gone = missing.find((n) => exits.has(n));
        if (gone)
          throw new Error(`child ${gone} exited (${exits.get(gone)}) before it was ${mark}`);
        if (Date.now() > deadline) throw new Error(`child ${missing.join(", ")} never was ${mark}`);
        await Bun.sleep(5);
      }
    };
    const storedRead = () => {
      const db = new Database(dbPath, { readonly: true });
      try {
        const row = db.query("SELECT value FROM meta WHERE key = 'QR:qatarReadProgress'").get();
        return {
          read: JSON.parse((row as { value: string }).value),
          coverage: coverageRows(db),
        };
      } finally {
        db.close();
      }
    };
    return { dir, dbPath, go, log, lines, child, reached, storedRead };
  }
  const callsOf = (lines: string[]) => lines.filter((l) => !l.startsWith("#"));
  const closing = (lines: string[]) => lines.find((l) => l.startsWith("#"));

  test("two processes whose hour comes due in the same instant make one read between them", async () => {
    const s = scene();
    try {
      const a = s.child("a", "start", { callMs: 2 });
      const b = s.child("b", "start", { callMs: 2 });
      await s.reached("ready", ["a", "b"]);
      // The database's write lock is held here while both come due, so neither
      // can have written when the other reads: one instant to the database,
      // however the two are scheduled. A start that is one immediate
      // transaction queues on the lock, and whoever is second finds the
      // first's read. A start that reads before it takes the lock has both
      // read "none stored" by now, and both begin a read once the lock goes.
      const gate = new Database(s.dbPath);
      try {
        gate.exec("BEGIN IMMEDIATE");
        writeFileSync(s.go, "go");
        await s.reached("due", ["a", "b"]);
        await Bun.sleep(300);
        gate.exec("COMMIT");
      } finally {
        // Closed with the lock still held, it lets go of it: no child is left
        // waiting on a test that has already failed.
        gate.close();
      }
      expect(await Promise.all([a, b])).toEqual([0, 0]);

      const asked = [...callsOf(s.lines("a")), ...callsOf(s.lines("b"))];
      expect(asked).toHaveLength(WHOLE_READ);
      expect(new Set(asked).size).toBe(WHOLE_READ);
      // One of them read it all; the other followed and asked nothing.
      const ends = [closing(s.lines("a")), closing(s.lines("b"))].sort();
      expect(ends).toEqual(["# success null", "# yielded null"]);
      expect([callsOf(s.lines("a")).length, callsOf(s.lines("b")).length].sort()).toEqual([
        0,
        WHOLE_READ,
      ]);
      // "Asked nothing" alone can't tell a follower from a second starter
      // whose own read was overwritten before its first call.
      for (const name of ["a", "b"]) {
        const followed = existsSync(`${s.log(name)}.followed`);
        expect([name, followed]).toEqual([name, closing(s.lines(name)) === "# yielded null"]);
      }
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  }, 60_000);

  // The child kills itself at a chosen place of its call 100 (index from 0):
  // each of the three places a kill can land, every run. A kill sent from
  // here landed where it landed: on the rare third place about once in a
  // hundred runs, and not at all if this process was held up for the second
  // and a half the child's read took.
  const KILLED_AT = 100;
  const kills = [
    {
      title: "with a call in flight: the next one makes the calls it had not taken",
      dieAt: `flying:${KILLED_AT}`,
      madeByOld: KILLED_AT + 1,
      madeInAll: WHOLE_READ,
      resumedAt: KILLED_AT + 1,
      // The answer in flight is lost.
      answered: WHOLE_READ - 1,
      outcome: "partial",
    },
    {
      title: "between taking a call and making it: that one call is made by no one",
      dieAt: `taken:${KILLED_AT}`,
      madeByOld: KILLED_AT,
      madeInAll: WHOLE_READ - 1,
      resumedAt: KILLED_AT + 1,
      answered: WHOLE_READ - 1,
      outcome: "partial",
    },
    {
      title: "between two calls: nothing is lost, and the read the two made is whole",
      dieAt: `between:${KILLED_AT}`,
      madeByOld: KILLED_AT,
      madeInAll: WHOLE_READ,
      resumedAt: KILLED_AT,
      answered: WHOLE_READ,
      outcome: "success",
    },
  ];
  for (const kill of kills) {
    test(`a process killed outright mid-read, ${kill.title}`, async () => {
      const s = scene();
      try {
        writeFileSync(s.go, "go");
        expect(await s.child("old", "start", { callMs: 1, dieAt: kill.dieAt })).not.toBe(0);
        const byOld = callsOf(s.lines("old"));
        expect(closing(s.lines("old"))).toBeUndefined();
        expect(byOld).toHaveLength(kill.madeByOld);

        // The next process comes half a minute later by its own clock.
        expect(await s.child("new", "resume", { callMs: 0, offsetMs: 31_000 })).toBe(0);

        const byNew = callsOf(s.lines("new"));
        const asked = [...byOld, ...byNew];
        expect(new Set(asked).size).toBe(asked.length);
        expect(asked).toHaveLength(kill.madeInAll);
        expect(closing(s.lines("new"))).toBe(`# ${kill.outcome} ${kill.resumedAt}`);
        expect(byNew).toHaveLength(WHOLE_READ - kill.resumedAt);

        const { read, coverage } = s.storedRead();
        expect(read.done).toBe(true);
        expect(read.next).toBe(WHOLE_READ);
        expect(read.failed).toBe(0);
        expect(read.ok).toBe(kill.answered);
        // An answered call stores its coverage row with its count: a second
        // witness that the count is neither short nor padded.
        expect(coverage).toBe(kill.answered);
      } finally {
        rmSync(s.dir, { recursive: true, force: true });
      }
    }, 60_000);
  }
});
