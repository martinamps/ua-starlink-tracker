/**
 * A passed target's day is stated from the count this site stored that day.
 *
 * It was once read back from today's list by listing date. That figure holds
 * every aircraft listed by the day and counted only later: built with two
 * such aircraft, every page showed 807 on 31 Dec 2026, and on 6 Jan the pace
 * row, the home answer and its FAQPage data, December's account and a type
 * page all said "our count stood at 809 on Dec 31, 2026". The count is now
 * stored through each day by a job that already runs, and a day with no
 * stored row is said as not stored, with the read-back worded as one.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES, enabledAirlines } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import { chartDescription, chartModel } from "../src/components/charts/rollout-math";
import { targetStatus } from "../src/components/install-rate-page";
import {
  passedTargetNotes,
  standingSentence,
  statedTargetsAnswer,
  targetQuantity,
} from "../src/components/target-words";
import TimelineMonthPage from "../src/components/timeline-month-page";
import { programmeHeadlineWithChart } from "../src/database/airline-count";
import {
  countStarlinkPlanes,
  getDailyInstalls,
  getInstallsBetween,
  getStarlinkPlanes,
  setupTables,
} from "../src/database/database";
import { dayCountStates, getDayCounts, recordDayCounts } from "../src/database/day-counts";
import { GAUGES, metrics, normalizeAirlineTag } from "../src/observability/metrics";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import {
  emitDataFreshness,
  startFreshnessEmitter,
  unclosedDayLine,
} from "../src/scripts/data-freshness";
import { createApp } from "../src/server/app";
import { DAY_CLOSE_WINDOW_SEC, closingCount, firstStoredDayAt } from "../src/utils/day-counts";
import { deadlinePassed } from "../src/utils/deadline";
import { computeInstallRate } from "../src/utils/install-rate";
import { computeMonthAccount } from "../src/utils/month-account";
import { addFleet, bodyOf, makeFreshDb, snapshotInMemory } from "./helpers";
import { afternoonRow, at, beforeUnitedAnswers, closingRow, plain } from "./target-fixture";

beforeUnitedAnswers();

const END_2026 = "2026-12-31";
const DAY = 86_400_000;
const sec = (iso: string) => at(iso) / 1000;

describe("which stored row stands for a day's end", () => {
  test("a row written in the day's last half hour does; an earlier one does not", () => {
    expect(closingCount([closingRow(END_2026, 807)], END_2026)).toBe(807);
    const lastSecond = { day: END_2026, equipped: 807, recordedAt: sec("2026-12-31T23:59:59Z") };
    expect(closingCount([lastSecond], END_2026)).toBe(807);
    const edge = sec("2027-01-01T00:00:00Z") - DAY_CLOSE_WINDOW_SEC;
    expect(closingCount([{ day: END_2026, equipped: 807, recordedAt: edge }], END_2026)).toBe(807);
    expect(
      closingCount([{ day: END_2026, equipped: 807, recordedAt: edge - 1 }], END_2026)
    ).toBeNull();
    expect(closingCount([afternoonRow(END_2026, 801)], END_2026)).toBeNull();
  });

  test("a day with no row is not stored, and is never filled from a day beside it", () => {
    const rows = [closingRow("2026-12-30", 805), closingRow("2027-01-01", 809)];
    expect(closingCount(rows, END_2026)).toBeNull();
    expect(closingCount([], END_2026)).toBeNull();
    // A row stamped after its own day (a clock fault) is not that day's count.
    const late = { day: END_2026, equipped: 809, recordedAt: sec("2027-01-01T00:00:05Z") };
    expect(closingCount([late], END_2026)).toBeNull();
    expect(closingCount([{ ...closingRow(END_2026, 807), equipped: -1 }], END_2026)).toBeNull();
  });

  test("the first stored day at a count, and none across a day that was not stored", () => {
    const rows = [
      closingRow(END_2026, 807),
      closingRow("2027-01-01", 850),
      closingRow("2027-01-02", 881),
      closingRow("2027-01-03", 890),
    ];
    expect(firstStoredDayAt(rows, END_2026, 880)).toBe("2027-01-02");
    expect(firstStoredDayAt(rows, END_2026, 900)).toBeNull();
    const gap = rows.filter((r) => r.day !== "2027-01-01");
    expect(firstStoredDayAt(gap, END_2026, 880)).toBeNull();
    const afternoon = rows.map((r) => (r.day === "2027-01-01" ? afternoonRow(r.day, 850) : r));
    expect(firstStoredDayAt(afternoon, END_2026, 880)).toBeNull();
  });
});

/** A counted United listing. */
function list(db: Database, tail: string, found: string, verifiedWifi: string | null = "Starlink") {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES ('Boeing 737-824', 'StrLnk', '13', 'UA-mainline', ?, ?, 'United Airlines', 'mainline', ?, 1, 'UA')`
  ).run(found, tail, verifiedWifi);
  // On the roster too, so its type page is served.
  addFleet(db, tail, verifiedWifi === "Starlink" ? "confirmed" : null, {
    aircraftType: "Boeing 737-824",
    verifiedWifi: verifiedWifi === "Starlink" ? "Starlink" : null,
  });
}

describe("the day's count is stored by a job that already runs", () => {
  afterEach(() => setSystemTime());

  test("the table is made by the migration, and again by setupTables alone", () => {
    const db = makeFreshDb();
    const cols = db.query("PRAGMA table_info(equipped_by_day)").all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual(["airline", "day", "equipped", "recorded_at"]);
    setupTables(db);
    expect(getDayCounts(db, "UA")).toEqual([]);
    db.close();
  });

  test("one row an airline a day: the day's last write is the one kept", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    list(db, "N10002", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T10:00:00Z"));
    expect(getDayCounts(db, "UA")).toEqual([
      { day: END_2026, equipped: 2, recordedAt: sec("2026-12-31T10:00:00Z") },
    ]);
    // Every enabled airline has its own row, a count of none included.
    const airlines = db.query("SELECT airline FROM equipped_by_day ORDER BY airline").all();
    expect(airlines.map((r) => (r as { airline: string }).airline)).toEqual(
      enabledAirlines()
        .map((a) => a.code)
        .sort()
    );
    list(db, "N10003", "2026-12-31");
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    expect(getDayCounts(db, "UA")).toEqual([
      { day: END_2026, equipped: 3, recordedAt: sec("2026-12-31T23:57:00Z") },
    ]);
    expect(closingCount(getDayCounts(db, "UA"), END_2026)).toBe(3);
    db.close();
  });

  test("a later day never rewrites an earlier one, and a clock set back changes nothing", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    list(db, "N10002", "2027-01-01");
    recordDayCounts(db, at("2027-01-01T00:02:00Z"));
    expect(getDayCounts(db, "UA").map((r) => [r.day, r.equipped])).toEqual([
      [END_2026, 1],
      ["2027-01-01", 2],
    ]);
    // The clock steps back into the same day: the later write stands.
    list(db, "N10003", "2027-01-01");
    recordDayCounts(db, at("2027-01-01T00:01:00Z"));
    expect(getDayCounts(db, "UA")[1]).toEqual({
      day: "2027-01-01",
      equipped: 2,
      recordedAt: sec("2027-01-01T00:02:00Z"),
    });
    db.close();
  });

  test("a restart or a missed evening leaves a day that reads as not stored", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    // Down from 15:00 on 31 Dec to 02:00 on 1 Jan.
    recordDayCounts(db, at("2026-12-31T15:00:00Z"));
    recordDayCounts(db, at("2027-01-01T02:00:00Z"));
    recordDayCounts(db, at("2027-01-01T23:58:00Z"));
    const rows = getDayCounts(db, "UA");
    expect(closingCount(rows, END_2026)).toBeNull();
    expect(closingCount(rows, "2027-01-01")).toBe(1);
    db.close();
  });

  test("the five-minute freshness job writes today's row on each run", async () => {
    // A set clock: at the real one, a run that met midnight would write nothing.
    setSystemTime(new Date("2026-12-31T23:50:00Z"));
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    const job = startFreshnessEmitter(db);
    try {
      await job.tick();
      expect(getDayCounts(db, "UA")).toEqual([
        { day: END_2026, equipped: 1, recordedAt: sec("2026-12-31T23:50:00Z") },
      ]);
      list(db, "N10002", "2026-12-02");
      setSystemTime(new Date("2026-12-31T23:55:00Z"));
      await job.tick();
      expect(getDayCounts(db, "UA")).toEqual([
        { day: END_2026, equipped: 2, recordedAt: sec("2026-12-31T23:55:00Z") },
      ]);
    } finally {
      job.stop();
      db.close();
    }
  });
});

/**
 * The look's case: 807 counted on 31 Dec, and two more on the list by then
 * that the count held out that day (one in for its fit by the sheet's hangar
 * note, one first read as another provider). Both are counted by 6 Jan.
 */
function builtCase(): Database {
  const db = makeFreshDb();
  db.query(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:totalAircraftCount', '1639')"
  ).run();
  for (let i = 0; i < 797; i++) {
    const day = new Date(at("2026-03-01T00:00:00Z") + (i % 265) * DAY).toISOString().slice(0, 10);
    list(db, `N${20000 + i}`, day);
  }
  for (let i = 0; i < 10; i++) list(db, `N${30000 + i}`, "2026-12-10");
  list(db, "N51301", "2026-12-28", null);
  db.query(
    `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
     VALUES ('UA', 'N51301', 'TPA', '2026-12-27', '2027-01-04', 0, '9999-12-31', 1, 0)`
  ).run();
  list(db, "N51302", "2026-12-29", "Viasat");
  // 737-800s still to be fitted, so the type page states United's target.
  for (let i = 0; i < 20; i++) {
    addFleet(db, `N${40000 + i}`, "negative", {
      aircraftType: "Boeing 737-824",
      verifiedWifi: "Viasat",
    });
  }
  return db;
}
/** The hangar note lapses and a later read names Starlink: both are counted. */
function countBoth(db: Database) {
  db.query("DELETE FROM sheet_mod_notes WHERE tail_number = 'N51301'").run();
  db.query(
    "UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = 'N51302'"
  ).run();
}

/** Every sentence that states the count for 31 Dec, as the pages build it. */
function everyPlace(db: Database, nowMs: number) {
  const daily = getDailyInstalls(db, "UA");
  const dayCounts = getDayCounts(db, "UA");
  const stats = computeInstallRate({
    daily,
    equipped: countStarlinkPlanes(db, "UA"),
    total: 1639,
    targets: rolloutTargets("UA"),
    dayCounts,
    nowMs,
  });
  const p = stats.projections.find((x) => x.target.deadline === END_2026);
  if (!p) throw new Error("United has no target dated 2026-12-31: nothing is tested");
  const model = chartModel(stats);
  if (!model) throw new Error("no chart model: nothing is tested");
  const listings = getInstallsBetween(db, "UA", "2026-12-01", END_2026);
  const account = computeMonthAccount({
    month: "2026-12",
    listings,
    planes: getStarlinkPlanes(db, "UA"),
    daily,
    targets: rolloutTargets("UA"),
    rosterTotal: 1639,
    dayCounts,
    firstFlights: [],
    milestones: [],
  });
  return {
    p,
    said: {
      "pace row": targetStatus(p, stats, "United"),
      timeline: standingSentence(p, "United") ?? "",
      "home answer and its FAQPage data": statedTargetsAnswer(stats.projections, "United") ?? "",
      "type page": passedTargetNotes(stats.projections, "United").join(" "),
      "chart summary": chartDescription(model, "United Airlines"),
      "month account": plain(
        renderToStaticMarkup(
          React.createElement(TimelineMonthPage, {
            site: SITES.united,
            account,
            months: ["2026-12"],
            asOf: "a set day",
          })
        )
      ),
    },
  };
}

describe("listed by the day, counted later: the built case", () => {
  afterEach(() => setSystemTime());
  const JAN6 = at("2027-01-06T12:00:00Z");

  test("807 on the day; the stored 807 is what every place states on 6 Jan, never 809", () => {
    const db = builtCase();
    expect(countStarlinkPlanes(db, "UA")).toBe(807);
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    countBoth(db);
    expect(countStarlinkPlanes(db, "UA")).toBe(809);

    const { p, said } = everyPlace(db, JAN6);
    expect(p.atDeadline).toEqual({ basis: "stored", count: 807, short: 73, reachedOn: null });
    for (const [place, words] of Object.entries(said)) {
      expect(words, place).toMatch(/stood at 807 (on Dec 31, 2026|that day), 73 short/i);
      expect(words, place).not.toMatch(/\b809\b[^.]*Dec 31, 2026|stood at 809|71 short/);
      expect(words, place).not.toContain("read back");
    }
    expect(said["pace row"]).toStartWith(
      "Was due Dec 31, 2026 · our count stood at 807 that day, 73 short of United's more than 880 · 71 to go now"
    );
    db.close();
  });

  test("with no row stored for the day, every place words the 809 as a read-back", () => {
    const db = builtCase();
    // Stored the day before and the day after, not on the day itself.
    recordDayCounts(db, at("2026-12-30T23:57:00Z"));
    recordDayCounts(db, at("2026-12-31T15:00:00Z"));
    countBoth(db);
    recordDayCounts(db, at("2027-01-01T23:57:00Z"));

    const { p, said } = everyPlace(db, JAN6);
    expect(p.atDeadline).toEqual({ basis: "read_back", count: 809, short: 71, reachedOn: null });
    for (const [place, words] of Object.entries(said)) {
      expect(words, place).toMatch(
        /we stored no count for (Dec 31, 2026|that day); read back from today's list by listing date, it comes to 809( for the whole fleet)?, 71 short/i
      );
      expect(words, place).not.toMatch(/stood at/i);
    }
    db.close();
  });

  /**
   * The five pages as one server serves them at the clock's reading, and how
   * many state the stored count. `over`: 31 Dec 2026 has ended by that clock.
   */
  async function servedAt(over: boolean): Promise<number> {
    const db = builtCase();
    for (const t of rolloutTargets("UA")) {
      const end = at(`${t.deadline}T00:00:00Z`) + DAY;
      db.query(
        "INSERT INTO equipped_by_day (airline, day, equipped, recorded_at) VALUES ('UA', ?, 807, ?)"
      ).run(t.deadline, end / 1000 - 180);
    }
    countBoth(db);
    const app = createApp(db);
    const UA = SITES.united.canonicalHost;
    let stated = 0;
    for (const path of ["/", "/install-rate", "/timeline", "/timeline/2026-12", "/fleet/737-800"]) {
      const res = await bodyOf(app, path, UA);
      // December's account is served only once December is over.
      if (path !== "/timeline/2026-12" || over) expect(res.status, path).toBe(200);
      else expect(res.status, path).toBe(404);
      if (res.status !== 200) continue;
      const text = res.text.replace(/<!-- -->/g, "").replace(/&#x27;|\\u0027/g, "'");
      expect(text, path).not.toMatch(/stood at 809|we stored no count for Dec 31, 2026/);
      if (over) {
        expect(text, path).toMatch(/stood at 807 (on Dec 31, 2026|that day)/i);
        stated++;
      } else {
        expect(text, path).not.toContain("stood at 807");
      }
    }
    db.close();
    return stated;
  }

  // The clock is read once and held there. Left running, a start in the last
  // seconds of 31 Dec 2026 read `over` before midnight and served pages after
  // it, which rightly stated the count: the test failed on the clock alone.
  test("served: the pages state the stored count once the day is over, by today's clock", async () => {
    const now = Date.now();
    setSystemTime(new Date(now));
    const over = deadlinePassed(END_2026, now);
    expect(await servedAt(over)).toBe(over ? 5 : 0);
  });

  // Both sides of that midnight on any day the suite runs, a millisecond
  // apart: what is over is given here, never worked out from the clock.
  test.each([
    ["2026-12-31T23:59:59.999Z", "no page states it yet", false],
    ["2027-01-01T00:00:00.000Z", "all five state the stored count", true],
  ])("served at %s: %s", async (clock, _said, over) => {
    setSystemTime(new Date(clock));
    expect(await servedAt(over)).toBe(over ? 5 : 0);
  });
});

/**
 * The writer takes the day from the process clock, and the count's hangar
 * rule reads SQLite's clock a few milliseconds later. A run across midnight
 * writes nothing; the run five minutes before it closed the day.
 */
describe("the writer's clock across midnight UTC", () => {
  /** A clock that gives each reading in turn, then the last one. */
  const steps = (...iso: string[]) => {
    let i = 0;
    return () => at(iso[Math.min(i++, iso.length - 1)]);
  };

  test("a run whose counting crosses midnight writes nothing; the row before stands", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    expect(recordDayCounts(db, at("2026-12-31T23:55:00Z"))).toBe(true);
    list(db, "N10002", "2026-12-31");
    expect(recordDayCounts(db, steps("2026-12-31T23:59:59.998Z", "2027-01-01T00:00:00.002Z"))).toBe(
      false
    );
    const rows = getDayCounts(db, "UA");
    expect(rows).toEqual([{ day: END_2026, equipped: 1, recordedAt: sec("2026-12-31T23:55:00Z") }]);
    expect(closingCount(rows, END_2026)).toBe(1);
    // The next run writes the new day only.
    expect(recordDayCounts(db, steps("2027-01-01T00:05:00Z", "2027-01-01T00:05:00.003Z"))).toBe(
      true
    );
    expect(getDayCounts(db, "UA").map((r) => [r.day, r.equipped])).toEqual([
      [END_2026, 1],
      ["2027-01-01", 2],
    ]);
    db.close();
  });

  test("a run inside one day writes, whatever the milliseconds between its two readings", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    expect(recordDayCounts(db, steps("2026-12-31T23:59:59.000Z", "2026-12-31T23:59:59.999Z"))).toBe(
      true
    );
    expect(closingCount(getDayCounts(db, "UA"), END_2026)).toBe(1);
    db.close();
  });
});

/**
 * What the five-minute run reports: per airline, the newest stored day, the
 * age of its last write and whether yesterday's row closed its day. These
 * show a missed evening in Datadog the night it happens, not on 1 January's
 * pages.
 */
describe("the stored day, as the gauges read it", () => {
  afterEach(() => setSystemTime());

  const ua = (db: Database, nowMs: number) => {
    const s = dayCountStates(db, nowMs).find((x) => x.airline === "UA");
    if (!s) throw new Error("United is not an enabled airline: nothing is tested");
    return s;
  };

  test("every enabled airline is reported, with or without a row", () => {
    const db = makeFreshDb();
    const states = dayCountStates(db, at("2026-12-31T23:55:00Z"));
    expect(states.map((s) => s.airline)).toEqual(enabledAirlines().map((a) => a.code));
    for (const s of states) {
      expect(s).toMatchObject({ lastDay: null, ageSec: null, daysBehind: null });
      expect(s.yesterdayClosed).toBe(false);
    }
    db.close();
  });

  test("31 Dec 23:55, then 1 Jan 2027 00:05: the day closes and the next opens", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-30T23:58:00Z"));
    recordDayCounts(db, at("2026-12-31T23:55:00Z"));
    const before = ua(db, at("2026-12-31T23:55:00Z"));
    expect(before).toMatchObject({
      lastDay: END_2026,
      equipped: 1,
      ageSec: 0,
      daysBehind: 0,
      yesterday: "2026-12-30",
      yesterdayClosed: true,
    });

    // Midnight, before the next run: the newest row is yesterday's and closes it.
    const atMidnight = ua(db, at("2027-01-01T00:00:00Z"));
    expect(atMidnight).toMatchObject({
      lastDay: END_2026,
      ageSec: 300,
      daysBehind: 1,
      yesterday: END_2026,
      yesterdayClosed: true,
    });

    recordDayCounts(db, at("2027-01-01T00:05:00Z"));
    const after = ua(db, at("2027-01-01T00:05:00Z"));
    expect(after).toMatchObject({
      lastDay: "2027-01-01",
      ageSec: 0,
      daysBehind: 0,
      yesterday: END_2026,
      yesterdayClosed: true,
      yesterdayWrittenAt: sec("2026-12-31T23:55:00Z"),
    });
    expect(unclosedDayLine(dayCountStates(db, at("2027-01-01T00:05:00Z")))).toBeNull();
    db.close();
  });

  test("a missed evening shows the same night: the write ages, and at midnight the day is open", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T15:00:00Z"));
    // The server stops at 15:00. By 23:45 the newest write is hours old.
    expect(ua(db, at("2026-12-31T23:45:00Z")).ageSec).toBe(8 * 3600 + 45 * 60);
    // It comes back at 00:05: the new day is written, 31 Dec stays open.
    recordDayCounts(db, at("2027-01-01T00:05:00Z"));
    const s = ua(db, at("2027-01-01T00:05:00Z"));
    expect(s).toMatchObject({ lastDay: "2027-01-01", ageSec: 0, yesterdayClosed: false });
    const line = unclosedDayLine(dayCountStates(db, at("2027-01-01T00:05:00Z")));
    expect(line).toStartWith(
      "No count stored in the last half hour of 2026-12-31 UTC for: UA (last write 15:00:00 UTC)"
    );
    expect(line).toEndWith("Pages will say that day was not stored.");
    // The gauge and the pages read one rule.
    expect(closingCount(getDayCounts(db, "UA"), END_2026)).toBeNull();
    db.close();
  });

  test("no row at all for yesterday is named as such", () => {
    const db = makeFreshDb();
    recordDayCounts(db, at("2027-01-01T00:05:00Z"));
    expect(unclosedDayLine(dayCountStates(db, at("2027-01-01T00:05:00Z")))).toContain(
      "UA (no row)"
    );
    db.close();
  });

  test("the five-minute run sends the four gauges for every enabled airline, airline-tagged", async () => {
    // A set clock: at the real one, a run that met midnight would send no count.
    setSystemTime(new Date("2026-12-31T12:00:00Z"));
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    const calls: Array<{ name: string; value: number; tags?: Record<string, string | number> }> =
      [];
    const original = metrics.gauge;
    metrics.gauge = (name, value, tags) => {
      calls.push({ name, value, tags });
    };
    const job = startFreshnessEmitter(db);
    try {
      await job.tick();
    } finally {
      job.stop();
      metrics.gauge = original;
    }
    const tagsFor = enabledAirlines().map((a) => normalizeAirlineTag(a.code));
    for (const gauge of [
      GAUGES.DAY_COUNT_AGE_SECONDS,
      GAUGES.DAY_COUNT_DAYS_BEHIND,
      GAUGES.DAY_COUNT_YESTERDAY_CLOSED,
      GAUGES.DAY_COUNT_EQUIPPED,
    ]) {
      const sent = calls.filter((c) => c.name === gauge);
      expect(sent.map((c) => c.tags?.airline).sort(), gauge).toEqual([...tagsFor].sort());
      for (const c of sent) expect(Object.keys(c.tags ?? {}), gauge).toEqual(["airline"]);
    }
    const age = calls.find(
      (c) =>
        c.name === GAUGES.DAY_COUNT_AGE_SECONDS && c.tags?.airline === normalizeAirlineTag("UA")
    );
    // Written by this very run, a moment ago.
    expect(age?.value).toBeLessThan(60);
    const stored = calls.find(
      (c) => c.name === GAUGES.DAY_COUNT_EQUIPPED && c.tags?.airline === normalizeAirlineTag("UA")
    );
    expect(stored?.value).toBe(countStarlinkPlanes(db, "UA"));
    // The table is in the row-count gauge too.
    expect(
      calls.some((c) => c.name === GAUGES.DB_TABLE_ROWS && c.tags?.table === "equipped_by_day")
    ).toBe(true);
    db.close();
  });

  test("with no row stored, the age is sent from the epoch so a monitor fires", () => {
    const db = makeFreshDb();
    const calls: Array<{ name: string; value: number }> = [];
    const original = metrics.gauge;
    metrics.gauge = (name, value) => {
      calls.push({ name, value });
    };
    try {
      emitDataFreshness(db);
    } finally {
      metrics.gauge = original;
    }
    const ages = calls.filter((c) => c.name === GAUGES.DAY_COUNT_AGE_SECONDS);
    expect(ages.length).toBe(enabledAirlines().length);
    for (const c of ages) expect(c.value).toBeGreaterThan(50 * 365 * 86_400);
    // Nothing stored: no count and no day to send.
    expect(calls.some((c) => c.name === GAUGES.DAY_COUNT_EQUIPPED)).toBe(false);
    expect(calls.some((c) => c.name === GAUGES.DAY_COUNT_DAYS_BEHIND)).toBe(false);
    db.close();
  });
});

/**
 * The served test above states the stored count only once the real clock is
 * past 31 Dec, so before then nothing failed if the server stopped handing
 * the rows to the pages, or the reader returned none: the pages fall back to
 * a worded read-back and still pass. Here the clock is set to 6 Jan 2027, so
 * a cut in either place fails today.
 */
describe("served at a set clock after 31 Dec: the pages read the stored rows", () => {
  afterEach(() => setSystemTime());
  const PAGES = ["/", "/install-rate", "/timeline", "/timeline/2026-12", "/fleet/737-800"];
  const UA = SITES.united.canonicalHost;
  const words = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;|\\u0027/g, "'");

  test("each page states the 807 stored on the day, not the 809 read back", async () => {
    const db = builtCase();
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    countBoth(db);
    setSystemTime(new Date("2027-01-06T12:00:00Z"));
    const app = createApp(db);
    for (const path of PAGES) {
      const res = await bodyOf(app, path, UA);
      expect(res.status, path).toBe(200);
      const text = words(res.text);
      expect(text, path).toMatch(/stood at 807 (on Dec 31, 2026|that day)/i);
      expect(text, path).not.toMatch(
        /stood at 809|we stored no count for (Dec 31, 2026|that day)/i
      );
    }
    db.close();
  });

  test("the same pages with no stored row: the read-back in its own words (what a cut looks like)", async () => {
    const db = builtCase();
    countBoth(db);
    setSystemTime(new Date("2027-01-06T12:00:00Z"));
    const app = createApp(db);
    for (const path of PAGES) {
      const res = await bodyOf(app, path, UA);
      expect(res.status, path).toBe(200);
      const text = words(res.text);
      expect(text, path).toMatch(/we stored no count for (Dec 31, 2026|that day)/i);
      expect(text, path).not.toMatch(/stood at 80[79]/);
    }
    db.close();
  });

  test("December's account says why its stored figure and its listed-by count differ", async () => {
    const db = builtCase();
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    countBoth(db);
    setSystemTime(new Date("2027-01-06T12:00:00Z"));
    const res = await bodyOf(createApp(db), "/timeline/2026-12", UA);
    const text = plain(words(res.text));
    expect(text).toContain("The 807 is the count this site stored at the end of December 31, UTC.");
    expect(text).toMatch(
      /The 809 counted and listed by December 31 is today's count by listing date: it holds planes listed by then and counted only later/
    );
    db.close();
  });
});

describe("a database without the table: the reader's guard", () => {
  afterEach(() => setSystemTime());

  test("a copy of the test snapshot with the table dropped serves, and says no day was stored", async () => {
    const db = snapshotInMemory();
    db.run("DROP TABLE IF EXISTS equipped_by_day");
    expect(getDayCounts(db, "UA")).toEqual([]);
    for (const s of dayCountStates(db)) expect(s.lastDay).toBeNull();
    setSystemTime(new Date("2027-01-06T12:00:00Z"));
    const res = await bodyOf(createApp(db), "/install-rate", SITES.united.canonicalHost);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("stood at");
    db.close();
  });
});

/**
 * Alaska's row holds its own-list count (countStarlinkPlanes), while its
 * pages show the programme figure, which adds Hawaiian's aircraft known by
 * type. Stated as where the count "stood", the row would put a figure on a
 * page that it never showed. No Alaska page states it.
 */
describe("Alaska: the stored row is its own list, and no page states it", () => {
  afterEach(() => setSystemTime());

  test("past its whole-fleet target, with a row stored for that day", async () => {
    setSystemTime(new Date("2028-01-06T12:00:00Z"));
    const db = makeFreshDb();
    const now = Math.floor(Date.now() / 1000);
    const roster = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, 'Boeing 737 MAX 8', 'fr24', ?, ?, 'mainline', 'unknown', 'AS')`
    );
    for (let i = 0; i < 6; i++) roster.run(`N8${i}0AS`, now, now);
    const chartDay = new Date(Date.now() - 20 * DAY);
    const said = `${chartDay.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" })} ${chartDay.getUTCDate()}, ${chartDay.getUTCFullYear()}`;
    await runAlaskaTrackerSync(
      db,
      async () =>
        `<p>This chart was last updated on ${said}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody><tr><td>Boeing 737-8 MAX</td><td>5</td><td>1</td></tr></tbody></table>`
    );
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737 MAX 8', 'Starlink', '2027-06-01', 'N800AS', 'Alaska Airlines', 'mainline', NULL, 'AS')`
    ).run();
    if (!programmeHeadlineWithChart(db, "AS")) {
      throw new Error("no programme headline for Alaska: nothing is tested");
    }
    db.query(
      "INSERT INTO equipped_by_day (airline, day, equipped, recorded_at) VALUES ('AS', '2027-12-31', 4321, ?)"
    ).run(sec("2027-12-31T23:57:00Z"));
    const app = createApp(db);
    const read = sqlRun(db);
    // Alaska serves no month account today (it has no timeline). The month
    // of its one listing is asked for all the same, so the day it is served
    // it is under the same watch.
    for (const path of ["/", "/install-rate", "/timeline/2027-06"]) {
      const res = await bodyOf(app, path, SITES.alaska.canonicalHost);
      if (!path.startsWith("/timeline/")) expect(res.status, path).toBe(200);
      expect(res.text, path).not.toContain("4,321");
      expect(res.text, path).not.toContain("stood at");
      // The clock is past its whole-fleet date: the page says Alaska's own
      // dated words, never a plan in the present tense.
      if (path === "/") {
        expect(res.text).toContain("On Apr 20, 2026, Alaska said of Starlink:");
        expect(res.text).not.toContain("Alaska plans to");
      }
    }
    // The pages would read the same with the rows handed over and left unread
    // (a programme count reads back no day), so the read itself is watched.
    const ROWS_READ = /\bFROM equipped_by_day\b/;
    expect(read().filter((sql) => ROWS_READ.test(sql))).toEqual([]);
    // United's page on the same server does read them: the watch is not blind.
    await bodyOf(app, "/install-rate", SITES.united.canonicalHost);
    expect(read().some((sql) => ROWS_READ.test(sql))).toBe(true);
    db.close();
  });
});

type Sent = { name: string; value: number; tags?: Record<string, string | number> };

/** One run of the five-minute job's own tick, with every gauge it sent. */
async function runJob(db: Database): Promise<Sent[]> {
  const calls: Sent[] = [];
  const original = metrics.gauge;
  metrics.gauge = (name, value, tags) => {
    calls.push({ name, value, tags });
  };
  const job = startFreshnessEmitter(db);
  try {
    await job.tick();
  } finally {
    job.stop();
    metrics.gauge = original;
  }
  return calls;
}

/** Every value one airline was sent for a gauge in a run: one, where it was sent. */
const sentTo = (calls: Sent[], gauge: string, code: string) =>
  calls
    .filter((c) => c.name === gauge && c.tags?.airline === normalizeAirlineTag(code))
    .map((c) => c.value);

/** Every statement prepared on the database from here on, as its SQL. */
function sqlRun(db: Database): () => string[] {
  const query = db.query;
  const seen: string[] = [];
  db.query = function (this: Database, sql: string) {
    seen.push(sql);
    return query.call(this, sql);
  } as typeof db.query;
  return () => seen;
}

/**
 * Calls `then` once, as a run's count first reads the list. That is where a
 * real run reads SQLite's own clock (the hangar rule), so a clock moved here
 * moves between the writer's two readings wherever in the code they sit.
 */
function onFirstCount(db: Database, then: () => void): () => boolean {
  const query = db.query;
  let fired = false;
  db.query = function (this: Database, sql: string) {
    if (!fired && /\bCOUNT\(\*\) AS n FROM starlink_planes\b/.test(sql)) {
      fired = true;
      then();
    }
    return query.call(this, sql);
  } as typeof db.query;
  return () => fired;
}

/**
 * The four figures as the job sends them. The states are tested above; here
 * the job's own run is read at metrics.gauge, so a figure sent upside down,
 * or sent under another's name, fails. Every clock is set and stands still:
 * no run here can meet a real midnight.
 */
describe("the job at a set clock: the value each gauge is sent", () => {
  afterEach(() => setSystemTime());

  test("1 Jan 2027 00:05 after a write at 23:55: closed 1, 0 days behind, age 0, for every airline", async () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T23:55:00Z"));
    setSystemTime(new Date("2027-01-01T00:05:00Z"));
    const calls = await runJob(db);
    for (const { code } of enabledAirlines()) {
      expect(sentTo(calls, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, code), code).toEqual([1]);
      expect(sentTo(calls, GAUGES.DAY_COUNT_DAYS_BEHIND, code), code).toEqual([0]);
      expect(sentTo(calls, GAUGES.DAY_COUNT_AGE_SECONDS, code), code).toEqual([0]);
    }
    expect(sentTo(calls, GAUGES.DAY_COUNT_EQUIPPED, "UA")).toEqual([1]);
    db.close();
  });

  // 31 Dec's last write, and what the run at 00:05 on 1 Jan sends for it. The
  // edge is the pages' own half hour: 23:29:59 is outside it, 23:30:00 inside.
  test.each([
    ["15:00:00", 0],
    ["23:29:59", 0],
    ["23:30:00", 1],
    ["23:59:59", 1],
  ])("31 Dec last written at %s: yesterday_closed is sent as %d", async (time, closed) => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at(`2026-12-31T${time}Z`));
    setSystemTime(new Date("2027-01-01T00:05:00Z"));
    const calls = await runJob(db);
    for (const { code } of enabledAirlines()) {
      expect(sentTo(calls, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, code), code).toEqual([closed]);
    }
    // The run wrote 1 Jan's row itself, so nothing else shows the miss.
    expect(sentTo(calls, GAUGES.DAY_COUNT_DAYS_BEHIND, "UA")).toEqual([0]);
    expect(sentTo(calls, GAUGES.DAY_COUNT_AGE_SECONDS, "UA")).toEqual([0]);
    // The gauge and the pages read one rule.
    expect(closingCount(getDayCounts(db, "UA"), END_2026) !== null).toBe(closed === 1);
    db.close();
  });

  test("no row at all for 31 Dec: yesterday_closed is sent as 0", async () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-30T23:55:00Z"));
    setSystemTime(new Date("2027-01-01T00:05:00Z"));
    const calls = await runJob(db);
    for (const { code } of enabledAirlines()) {
      expect(sentTo(calls, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, code), code).toEqual([0]);
    }
    db.close();
  });

  // The job sends the count on the newest row. Yesterday's row holds another
  // count here, so a figure read from the day before fails.
  test("the stored count sent is today's row's, not yesterday's", async () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T23:55:00Z"));
    list(db, "N10002", "2027-01-01");
    setSystemTime(new Date("2027-01-01T00:05:00Z"));
    const calls = await runJob(db);
    expect(getDayCounts(db, "UA").map((r) => [r.day, r.equipped])).toEqual([
      [END_2026, 1],
      ["2027-01-01", 2],
    ]);
    expect(sentTo(calls, GAUGES.DAY_COUNT_EQUIPPED, "UA")).toEqual([2]);
    // Yesterday's row is still read for what is its own: it closed its day.
    expect(sentTo(calls, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, "UA")).toEqual([1]);
    db.close();
  });

  // The one case the age monitor's threshold reads (docs/OBSERVABILITY.md,
  // "The stored day's count"): the job runs and its write fails. The age must
  // still be sent, 300 more a run, or three failed writes show as nothing.
  test("a write that fails: the run still sends the age, 300 older each run, and the day stays open", async () => {
    const failures: string[] = [];
    const err = spyOn(console, "error").mockImplementation((line: unknown) => {
      try {
        const record = JSON.parse(String(line));
        if (record.level === "error") failures.push(record.message);
      } catch {
        // Not a log record.
      }
    });
    const db = makeFreshDb();
    try {
      list(db, "N10001", "2026-12-01");
      setSystemTime(new Date("2026-12-31T23:10:00Z"));
      expect(sentTo(await runJob(db), GAUGES.DAY_COUNT_AGE_SECONDS, "UA")).toEqual([0]);
      expect(failures).toEqual([]);

      db.run(
        "CREATE TRIGGER day_write_fails BEFORE INSERT ON equipped_by_day BEGIN SELECT RAISE(ABORT, 'made to fail'); END"
      );
      expect(() => recordDayCounts(db)).toThrow("made to fail");
      // Listed after the last good write: the live count moves, the row cannot.
      list(db, "N10002", "2026-12-31");

      const runs: Array<[string, number]> = [
        ["2026-12-31T23:15:00Z", 300],
        ["2026-12-31T23:20:00Z", 600],
        // The third failed write: the monitor's ">= 900".
        ["2026-12-31T23:25:00Z", 900],
        ["2026-12-31T23:59:59Z", 2999],
      ];
      for (const [clock, age] of runs) {
        setSystemTime(new Date(clock));
        const calls = await runJob(db);
        for (const { code } of enabledAirlines()) {
          expect(sentTo(calls, GAUGES.DAY_COUNT_AGE_SECONDS, code), `${code} ${clock}`).toEqual([
            age,
          ]);
          expect(sentTo(calls, GAUGES.DAY_COUNT_DAYS_BEHIND, code), `${code} ${clock}`).toEqual([
            0,
          ]);
        }
        expect(sentTo(calls, GAUGES.DAY_COUNT_EQUIPPED, "UA"), clock).toEqual([1]);
        // The other gauges of the run are sent as on any run.
        expect(sentTo(calls, GAUGES.FLEET_EQUIPPED, "UA"), clock).toEqual([2]);
        expect(
          calls.some((c) => c.name === GAUGES.DB_TABLE_ROWS && c.tags?.table === "equipped_by_day"),
          clock
        ).toBe(true);
      }

      // Past midnight with the write still failing: 31 Dec was last written
      // at 23:10, outside its last half hour, so the day did not close.
      setSystemTime(new Date("2027-01-01T00:05:00Z"));
      const next = await runJob(db);
      for (const { code } of enabledAirlines()) {
        expect(sentTo(next, GAUGES.DAY_COUNT_AGE_SECONDS, code), code).toEqual([3300]);
        expect(sentTo(next, GAUGES.DAY_COUNT_DAYS_BEHIND, code), code).toEqual([1]);
        expect(sentTo(next, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, code), code).toEqual([0]);
      }
      expect(getDayCounts(db, "UA")).toEqual([
        { day: END_2026, equipped: 1, recordedAt: sec("2026-12-31T23:10:00Z") },
      ]);
      // Each failed write is logged, once a run, and nothing else fails.
      expect(failures).toEqual(new Array(5).fill("Storing the day's counts failed"));
    } finally {
      err.mockRestore();
      db.close();
    }
  });

  test("a run whose count crosses midnight: the job writes nothing and sends 1 day behind", async () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    recordDayCounts(db, at("2026-12-31T23:55:00Z"));
    list(db, "N10002", "2026-12-31");
    setSystemTime(new Date("2026-12-31T23:59:59.998Z"));
    const crossed = onFirstCount(db, () => setSystemTime(new Date("2027-01-01T00:00:00.002Z")));
    const calls = await runJob(db);
    expect(crossed()).toBe(true);
    // The job gives the writer the running clock, so its second reading saw
    // the new day: the row of 23:55 stands, with the count it held.
    expect(getDayCounts(db, "UA")).toEqual([
      { day: END_2026, equipped: 1, recordedAt: sec("2026-12-31T23:55:00Z") },
    ]);
    // A skipped run is neither logged nor counted: these gauges are its trace.
    expect(sentTo(calls, GAUGES.DAY_COUNT_DAYS_BEHIND, "UA")).toEqual([1]);
    expect(sentTo(calls, GAUGES.DAY_COUNT_AGE_SECONDS, "UA")).toEqual([300]);
    expect(sentTo(calls, GAUGES.DAY_COUNT_YESTERDAY_CLOSED, "UA")).toEqual([1]);
    expect(sentTo(calls, GAUGES.DAY_COUNT_EQUIPPED, "UA")).toEqual([1]);
    db.close();
  });

  test("the writer checks the day after its counts are in, not before them", () => {
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    expect(recordDayCounts(db, at("2026-12-31T23:55:00Z"))).toBe(true);
    list(db, "N10002", "2026-12-31");
    // Midnight falls while the count runs, wherever the readings sit around it.
    const counted = onFirstCount(db, () => {});
    const clock = () => at(counted() ? "2027-01-01T00:00:00.002Z" : "2026-12-31T23:59:59.998Z");
    expect(recordDayCounts(db, clock)).toBe(false);
    expect(counted()).toBe(true);
    expect(getDayCounts(db, "UA")).toEqual([
      { day: END_2026, equipped: 1, recordedAt: sec("2026-12-31T23:55:00Z") },
    ]);
    db.close();
  });
});

/**
 * Yesterday's result is logged by the first run of each UTC day and by no
 * later one: a warning naming the airlines whose day did not close, or one
 * line saying all did. The days here are ones no other test's clock reads,
 * since the job remembers the last day it logged for the life of the process.
 */
describe("the day's log line", () => {
  afterEach(() => setSystemTime());

  test("once a day: the all-clear at info, a missed evening at warn, and no line on later runs", async () => {
    const lines: Array<{ level: string; message: string }> = [];
    const keep = (line: unknown) => {
      try {
        const record = JSON.parse(String(line));
        if (
          /^(Every airline's count for|No count stored in the last half hour of)/.test(
            record.message
          )
        ) {
          lines.push({ level: record.level, message: record.message });
        }
      } catch {
        // Not a log record.
      }
    };
    const out = spyOn(console, "log").mockImplementation(keep);
    const err = spyOn(console, "error").mockImplementation(keep);
    const db = makeFreshDb();
    try {
      recordDayCounts(db, at("2029-03-09T23:55:00Z"));
      setSystemTime(new Date("2029-03-10T00:05:00Z"));
      await runJob(db);
      expect(lines).toEqual([
        {
          level: "info",
          message:
            "Every airline's count for 2029-03-09 was stored in the day's last half hour UTC",
        },
      ]);
      for (const later of ["2029-03-10T00:10:00Z", "2029-03-10T12:00:00Z"]) {
        setSystemTime(new Date(later));
        await runJob(db);
        expect(lines.length, later).toBe(1);
      }

      // Stopped from noon on the 10th until 00:05 on the 11th.
      setSystemTime(new Date("2029-03-11T00:05:00Z"));
      await runJob(db);
      expect(lines.length).toBe(2);
      expect(lines[1].level).toBe("warn");
      expect(lines[1].message).toStartWith(
        "No count stored in the last half hour of 2029-03-10 UTC for: UA (last write 12:00:00 UTC)"
      );
      setSystemTime(new Date("2029-03-11T00:10:00Z"));
      await runJob(db);
      expect(lines.length).toBe(2);
    } finally {
      out.mockRestore();
      err.mockRestore();
      db.close();
    }
  });
});

/**
 * December's account sets a second sentence beside the stored figure only
 * where the page shows two counts for one day that differ: the target's day
 * is the month's last, and the stored count is not the listed-by count.
 */
describe("the month account's second sentence: only where two counts for one day differ", () => {
  afterEach(() => setSystemTime());
  const SECOND = "is today's count by listing date";
  const stored = (count: number, day: string) =>
    `The ${count} is the count this site stored at the end of ${day}, UTC.`;

  test("served: where the stored count and the listed-by count agree, one figure and no second sentence", async () => {
    const db = builtCase();
    recordDayCounts(db, at("2026-12-31T23:57:00Z"));
    // Nothing held on the day is counted later: both counts are 807.
    setSystemTime(new Date("2027-01-06T12:00:00Z"));
    const res = await bodyOf(createApp(db), "/timeline/2026-12", SITES.united.canonicalHost);
    expect(res.status).toBe(200);
    const text = plain(res.text.replace(/<!-- -->/g, ""));
    expect(text).toContain("stood at 807 on Dec 31, 2026");
    expect(text).toContain(stored(807, "December 31"));
    expect(text).not.toContain(SECOND);
    db.close();
  });

  test("a target dated inside the month: the listed-by stat is another day's, and is not explained", () => {
    const db = builtCase();
    countBoth(db);
    const midMonth = {
      label: "A made-up figure dated mid-month",
      deadline: "2026-12-15",
      count: 800,
      countWords: "800",
      statedOn: "2026-10-03",
      source: { title: "made up", url: "https://example.com/" },
    };
    const account = computeMonthAccount({
      month: "2026-12",
      listings: getInstallsBetween(db, "UA", "2026-12-01", END_2026),
      planes: getStarlinkPlanes(db, "UA"),
      daily: getDailyInstalls(db, "UA"),
      targets: [midMonth],
      rosterTotal: 1639,
      dayCounts: [closingRow("2026-12-15", 795)],
      firstFlights: [],
      milestones: [],
    });
    // 795 stored on the 15th, 809 counted and listed by the 31st: they differ.
    expect(account.onListAtEnd).toBe(809);
    const text = plain(
      renderToStaticMarkup(
        React.createElement(TimelineMonthPage, {
          site: SITES.united,
          account,
          months: ["2026-12"],
          asOf: "a set day",
        })
      )
    );
    expect(text).toContain("stood at 795 on Dec 15, 2026, 5 short of United's 800");
    expect(text).toContain(stored(795, "December 15"));
    expect(text).not.toContain(SECOND);
    db.close();
  });
});

describe("the fleet list as a target's measure: 'today' only once the day is over", () => {
  // No page builds these words before the target's day is over (they stand
  // beside a count for that day), so the function is read directly.
  test("a share of our fleet list is said as today's list only after the target's day", () => {
    const whole = rolloutTargets("UA").find((t) => t.fractionOfTracked === 1);
    if (!whole) throw new Error("United has no whole-fleet target: nothing is tested");
    const p = { target: whole, targetCount: 1639, derived: true, atDeadline: null };
    expect(targetQuantity({ ...p, over: false }, "United")).toBe("all 1,639 on our fleet list");
    expect(targetQuantity({ ...p, over: true }, "United")).toBe(
      "all 1,639 on our fleet list today"
    );
  });
});

/**
 * The home answer names the airline's whole-fleet date in the tense the clock
 * gives it. The pages call it with no clock, so it has to read the clock on
 * each request: one server, asked either side of the date.
 */
describe("the home answer's tense, as one running server serves it", () => {
  afterEach(() => setSystemTime());

  test("'plans' in the last minute of 2027, 'planned' from 2028, with no restart between", async () => {
    const db = builtCase();
    const app = createApp(db);
    const home = async () => {
      const res = await bodyOf(app, "/", SITES.united.canonicalHost);
      expect(res.status).toBe(200);
      return plain(res.text.replace(/<!-- -->/g, ""));
    };
    setSystemTime(new Date("2027-12-31T23:59:00Z"));
    const before = await home();
    expect(before).toContain(
      "United plans to finish the rollout by the end of 2027. The ERJ-145s are not expected to be part of it."
    );
    expect(before).not.toContain("United planned to finish");
    setSystemTime(new Date("2028-01-06T12:00:00Z"));
    const after = await home();
    expect(after).toContain(
      "United planned to finish the rollout by the end of 2027. The ERJ-145s were not expected to be part of it."
    );
    expect(after).not.toContain("United plans to finish");
    db.close();
  });
});
