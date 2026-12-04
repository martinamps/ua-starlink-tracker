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
import { describe, expect, test } from "bun:test";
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
} from "../src/components/target-words";
import TimelineMonthPage from "../src/components/timeline-month-page";
import {
  countStarlinkPlanes,
  getDailyInstalls,
  getInstallsBetween,
  getStarlinkPlanes,
  setupTables,
} from "../src/database/database";
import { getDayCounts, recordDayCounts } from "../src/database/day-counts";
import { startFreshnessEmitter } from "../src/scripts/data-freshness";
import { createApp } from "../src/server/app";
import { DAY_CLOSE_WINDOW_SEC, closingCount, firstStoredDayAt } from "../src/utils/day-counts";
import { deadlinePassed } from "../src/utils/deadline";
import { computeInstallRate } from "../src/utils/install-rate";
import { computeMonthAccount } from "../src/utils/month-account";
import { addFleet, bodyOf, makeFreshDb } from "./helpers";
import { afternoonRow, at, closingRow, plain } from "./target-fixture";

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
    const db = makeFreshDb();
    list(db, "N10001", "2026-12-01");
    const job = startFreshnessEmitter(db);
    try {
      await job.tick();
      const today = new Date().toISOString().slice(0, 10);
      const rows = getDayCounts(db, "UA");
      expect(rows.map((r) => [r.day, r.equipped])).toEqual([[today, 1]]);
      list(db, "N10002", "2026-12-02");
      await job.tick();
      const again = getDayCounts(db, "UA");
      // One row still unless midnight fell between the two runs.
      expect(again.at(-1)?.equipped).toBe(2);
      expect(again.length).toBeLessThanOrEqual(2);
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

  test("served: the pages state the stored count once the day is over, by today's clock", async () => {
    const db = builtCase();
    for (const t of rolloutTargets("UA")) {
      const end = at(`${t.deadline}T00:00:00Z`) + DAY;
      db.query(
        "INSERT INTO equipped_by_day (airline, day, equipped, recorded_at) VALUES ('UA', ?, 807, ?)"
      ).run(t.deadline, end / 1000 - 180);
    }
    countBoth(db);
    const app = createApp(db);
    const over = deadlinePassed(END_2026, Date.now());
    const UA = SITES.united.canonicalHost;
    let stated = 0;
    for (const path of ["/", "/install-rate", "/timeline", "/timeline/2026-12", "/fleet/737-800"]) {
      const res = await bodyOf(app, path, UA);
      // December's account is served only once December is over.
      if (path !== "/timeline/2026-12" || over) expect(res.status, path).toBe(200);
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
    if (over) expect(stated).toBe(5);
    db.close();
  });
});
