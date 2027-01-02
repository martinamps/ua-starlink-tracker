/**
 * A stated target read at set clocks, before and after its day. The sentences
 * about "more than 880 by the end of 2026" were written while that day was
 * far off: in its last days the pace page asked for "9,132 a month", and the
 * target left the page at noon UTC with half the day to run. Every clock here
 * is given, none is read, so these hold whatever day the suite runs.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { rolloutTargets } from "../src/airlines/targets";
import { PaceBullets } from "../src/components/charts/cumulative-installs";
import {
  chartDescription,
  chartModel,
  closingTargets,
  cumulativeSeries,
  isoMs,
  nearestPaceGap,
  requiredMonthlyPace,
} from "../src/components/charts/rollout-math";
import { targetStatus, whenAnswer } from "../src/components/install-rate-page";
import { typeOutlook } from "../src/outlook/pace";
import {
  deadlineEndMs,
  deadlinePassed,
  inLastMonth,
  monthsToDeadline,
} from "../src/utils/deadline";
import { computeInstallRate } from "../src/utils/install-rate";
import {
  CLOCKS,
  afternoonRow,
  at,
  beforeUnitedAnswers,
  closingRow,
  listings,
  plain,
  storedDays,
  unitedAt,
  unitedPage,
} from "./target-fixture";

beforeUnitedAnswers();

const HOUR = 3_600_000;

const END_2026 = "2026-12-31";
const year2026 = (stats: ReturnType<typeof unitedAt>) => {
  const p = stats.projections.find((x) => x.target.deadline === END_2026);
  if (!p) throw new Error("United has no target dated 2026-12-31: nothing is tested");
  return p;
};

describe("a deadline's day, read once", () => {
  test("it runs to the end of its day in UTC, and is over the instant after", () => {
    expect(deadlineEndMs(END_2026)).toBe(at("2027-01-01T00:00:00Z"));
    expect(deadlinePassed(END_2026, at("2026-12-31T12:00:00Z"))).toBe(false);
    expect(deadlinePassed(END_2026, at("2026-12-31T23:59:59.999Z"))).toBe(false);
    expect(deadlinePassed(END_2026, at("2027-01-01T00:00:00Z"))).toBe(true);
  });

  test("months to it are counted to that same instant, and not at all in its last month", () => {
    expect(monthsToDeadline(END_2026, CLOCKS.dec4)).toBeNull();
    expect(monthsToDeadline(END_2026, at("2026-11-01T00:00:00Z"))).toBeCloseTo(2.004, 2);
    expect(monthsToDeadline(END_2026, CLOCKS.jan1)).toBeNull();
    expect(inLastMonth(END_2026, CLOCKS.dec4)).toBe(true);
    expect(inLastMonth(END_2026, CLOCKS.dec31late)).toBe(true);
    expect(inLastMonth(END_2026, CLOCKS.jan1)).toBe(false);
    expect(inLastMonth(END_2026, at("2026-11-01T00:00:00Z"))).toBe(false);
  });
});

describe("the pace a target needs, in its last weeks", () => {
  test("a rate a month is never more than what is left, at any hour of the last 90 days", () => {
    let rates = 0;
    for (let ms = at("2026-10-03T00:00:00Z"); ms < at("2027-01-03T00:00:00Z"); ms += 5 * HOUR) {
      const stats = unitedAt(ms);
      for (const p of stats.projections) {
        const needed = requiredMonthlyPace(p, ms);
        if (needed === null) continue;
        rates++;
        // With a month or more to run, the need per month is at most the whole remainder.
        expect(needed).toBeLessThanOrEqual(p.remaining);
        expect(needed).toBeGreaterThan(0);
      }
    }
    expect(rates).toBeGreaterThan(400);
  });

  test("the 2026 target has a rate until a month before its day, then a count to go", () => {
    const early = unitedAt(at("2026-11-15T12:00:00Z"));
    expect(requiredMonthlyPace(year2026(early), early.asOfMs)).not.toBeNull();
    expect(closingTargets(early)).toEqual([]);
    for (const clock of [CLOCKS.dec4, CLOCKS.dec28, CLOCKS.dec31am, CLOCKS.dec31late]) {
      const stats = unitedAt(clock);
      expect(requiredMonthlyPace(year2026(stats), clock)).toBeNull();
      expect(closingTargets(stats).map((p) => p.target.deadline)).toEqual([END_2026]);
      // The headline rate is then the next target's, never the closing one's.
      expect(nearestPaceGap(stats)?.target.target.deadline).toBe("2027-12-31");
    }
    for (const clock of [CLOCKS.jan1, CLOCKS.feb1, CLOCKS.y2028]) {
      const stats = unitedAt(clock);
      expect(requiredMonthlyPace(year2026(stats), clock)).toBeNull();
      expect(closingTargets(stats).some((p) => p.target.deadline === END_2026)).toBe(false);
    }
  });

  test("the target is on the page to the end of 31 Dec UTC, not to noon", () => {
    const stats = unitedAt(CLOCKS.dec31late);
    expect(closingTargets(stats)).toHaveLength(1);
    const bullets = plain(
      renderToStaticMarkup(React.createElement(PaceBullets, { stats, accent: "#0b5" }))
    );
    expect(bullets).toContain("880 by Dec 31, 2026");
    expect(bullets).toMatch(/\b\d+ to go\b/);
  });

  test("the bullets give the closing target as a count, and a rate only where a month is left", () => {
    for (const clock of [CLOCKS.dec4, CLOCKS.dec28, CLOCKS.dec31am, CLOCKS.dec31late]) {
      const stats = unitedAt(clock);
      const bullets = plain(
        renderToStaticMarkup(React.createElement(PaceBullets, { stats, accent: "#0b5" }))
      );
      expect(bullets).toContain(`880 by Dec 31, 2026 ${year2026(stats).remaining} to go`);
      const rates = [...bullets.matchAll(/([\d,]+) a month needed/g)].map((m) =>
        Number(m[1].replace(/,/g, ""))
      );
      // One rate, the 2027 target's, and it is an ordinary monthly figure.
      expect(rates).toHaveLength(1);
      expect(rates[0]).toBeLessThan(200);
    }
  });

  test("the pace page at each clock: no rate of thousands a month", () => {
    for (const clock of Object.values(CLOCKS)) {
      const page = unitedPage(clock);
      for (const [, n] of page.matchAll(/([\d,]+) a month needed/g)) {
        expect(Number(n.replace(/,/g, ""))).toBeLessThan(200);
      }
      for (const [, n] of page.matchAll(/needs ([\d,]+) a month/g)) {
        expect(Number(n.replace(/,/g, ""))).toBeLessThan(200);
      }
    }
  });
});

describe("the type pages' arithmetic on an airline's date", () => {
  const source = { title: "t", url: "https://example.com" };
  const outlookAt = (iso: string) =>
    typeOutlook({
      family: "X",
      equipped: 40,
      total: 100,
      installedAt: Array.from({ length: 40 }, (_, i) => at(iso) / 1000 - (i + 1) * 86400),
      now: at(iso) / 1000,
      published: [{ label: "all", deadline: "2027-12-31", statedOn: "2026-04-21", source }],
    }).published[0];

  test("a rate a month while a month or more is left, none in the last month or after", () => {
    expect(outlookAt("2027-06-01T00:00:00Z").requiredPerMonth).toBeGreaterThan(0);
    expect(outlookAt("2027-11-30T00:00:00Z").requiredPerMonth).toBeLessThanOrEqual(60);
    for (const iso of ["2027-12-05T00:00:00Z", "2027-12-31T23:30:00Z", "2028-01-01T00:00:00Z"]) {
      expect(outlookAt(iso).requiredPerMonth).toBeNull();
      expect(outlookAt(iso).onPace).toBeNull();
    }
  });
});

/** The page's row for one stated target: its label, its pill and its line. */
function row(page: string, label: string): string {
  const from = page.indexOf(label);
  if (from < 0) throw new Error(`no row "${label}" on the page: nothing is tested`);
  const stated = page.indexOf(" Stated ", from);
  return page.slice(from, stated < 0 ? undefined : stated);
}
const ROW_2026 = "More than 880 aircraft equipped";
const STORED_BASIS =
  "A count for a past day is the one this site stored in the last half hour of that day, UTC";
const READ_BACK_BASIS = "Where no count was stored for a day, the figure given is read back";
/** A read-back, in the words every place gives it. */
const READ_BACK = "read back from today's list by listing date, it comes to";
/** Words that would judge the airline by our count, or leave the date "due". */
const JUDGED = /missed|behind pace|on track|too early|(?<!Was )\b[Dd]ue /i;

describe("a target whose day is over says where our count stood that day", () => {
  test("to the end of its day the row is as before; the instant after, the count that day", () => {
    const before = row(unitedPage(CLOCKS.dec31late), ROW_2026);
    expect(before).toMatch(/Due Dec 31, 2026 · \d+ to go/);
    expect(before).not.toContain("stood at");
    expect(year2026(unitedAt(CLOCKS.dec31late)).atDeadline).toBeNull();

    const stats = unitedAt(CLOCKS.jan1);
    const p = year2026(stats);
    expect(p.verdict).toBe("date_passed");
    // The count stored that day, not the 804 a later list reads back.
    expect(p.atDeadline).toEqual({ basis: "stored", count: 802, short: 78, reachedOn: null });
    const after = row(unitedPage(CLOCKS.jan1), ROW_2026);
    expect(after).toContain(
      "Was due Dec 31, 2026 · our count stood at 802 that day, 78 short of United's more than 880"
    );
    expect(after).toContain(`${p.remaining} to go now`);
    expect(after).toContain("Date passed");
    expect(after).not.toMatch(JUDGED);
    // The figure's basis is on the page with it, and only with it.
    expect(unitedPage(CLOCKS.jan1)).toContain(STORED_BASIS);
    expect(unitedPage(CLOCKS.jan1)).not.toContain(READ_BACK_BASIS);
    expect(unitedPage(CLOCKS.dec31late)).not.toContain(STORED_BASIS);
    expect(unitedPage(CLOCKS.dec31late)).not.toContain(READ_BACK_BASIS);
  });

  test("the stored count does not move with the list: the same figure at every later clock", () => {
    for (const clock of [CLOCKS.jan1, CLOCKS.feb1, CLOCKS.y2028]) {
      const stats = unitedAt(clock);
      // The chart's line is the list by listing date, and reads 804 there.
      const points = (cumulativeSeries(stats)?.actual ?? []).flat();
      const drawn = points.filter(([ms]) => ms <= isoMs(END_2026)).pop();
      expect(drawn?.[1]).toBe(804);
      expect(year2026(stats).atDeadline).toMatchObject({ basis: "stored", count: 802, short: 78 });
    }
  });

  test("a month later it still says so, with what is left now and no verdict on United", () => {
    const stats = unitedAt(CLOCKS.feb1);
    const line = targetStatus(year2026(stats), stats, "United");
    expect(line).toMatch(
      /^Was due Dec 31, 2026 · our count stood at 802 that day, 78 short of United's more than 880 · \d+ to go now by our count · our count reaches it (in|between) \w{3} 2027.* if installs run within 35% of the .* a month$/
    );
    expect(row(unitedPage(CLOCKS.feb1), ROW_2026)).not.toMatch(JUDGED);
    // The target still ahead keeps its ordinary row.
    expect(row(unitedPage(CLOCKS.feb1), "Entire fleet equipped")).toMatch(/Due Dec 31, 2027 · /);
  });

  test("met after its day: the day it was met, never a bare Reached", () => {
    const stats = unitedAt(CLOCKS.feb1, 5);
    const p = year2026(stats);
    expect(p.remaining).toBe(0);
    expect(p.atDeadline).toEqual({
      basis: "stored",
      count: 802,
      short: 78,
      reachedOn: "2027-01-16",
    });
    const line = row(unitedPage(CLOCKS.feb1, 5), ROW_2026);
    // The day our count got there is no word on when United did.
    expect(line).toContain("Date passed");
    expect(line).toContain(
      "our count stood at 802 that day, 78 short of United's more than 880 · our count reached 880 on Jan 16, 2027"
    );
    expect(line).not.toMatch(/(?<!our count )\breached\b/i);
    expect(line).not.toMatch(JUDGED);
  });

  test("met by its day: reached, with the count that day beside it", () => {
    const early = { ...unitedAt(CLOCKS.jan1) };
    const met = early.projections.map((p) =>
      p.target.deadline === END_2026
        ? {
            ...p,
            remaining: 0,
            verdict: "reached" as const,
            atDeadline: { basis: "stored" as const, count: 893, short: 0, reachedOn: null },
          }
        : p
    );
    const line = targetStatus(year2026({ ...early, projections: met }), early, "United");
    expect(line).toBe(
      "Was due Dec 31, 2026 · our count stood at 893 that day, against United's more than 880"
    );
  });

  test("a count that adds aircraft the listings never dated gets no figure for the day", () => {
    const daily = listings(CLOCKS.jan1);
    const stats = computeInstallRate({
      daily,
      equipped: 192 + daily.reduce((n, d) => n + d.installs, 0),
      total: 1639,
      targets: rolloutTargets("UA"),
      datedRoster: false,
      nowMs: CLOCKS.jan1,
    });
    const p = year2026(stats);
    expect(p.atDeadline).toBeNull();
    expect(p.verdict).toBe("date_passed");
    const line = targetStatus(p, stats, "United");
    expect(line).toStartWith(`Was due Dec 31, 2026 · ${p.remaining} to go now`);
    expect(line).not.toContain("stood at");
    // Met now, with no count for the day: not said as met by its date.
    const met = { ...p, remaining: 0, verdict: "reached" as const };
    expect(targetStatus(met, stats, "United")).toBe(
      "Was due Dec 31, 2026 · reached (we hold no count for that day)"
    );
  });

  test("the chart's spoken summary puts a passed target before the 'if', in the past tense", () => {
    const said = (clock: number, after = 2) => {
      const model = chartModel(unitedAt(clock, after));
      if (!model) throw new Error("no chart model: nothing is tested");
      return chartDescription(model, "United Airlines");
    };
    expect(said(CLOCKS.dec31late)).toContain("880 targeted by Dec 31, 2026, reached between");
    const jan = said(CLOCKS.jan1);
    expect(jan).toContain(
      "880 was targeted by Dec 31, 2026: our count stood at 802 that day, 78 short."
    );
    expect(jan).not.toContain("880 targeted by");
    expect(jan.indexOf("880 was targeted")).toBeLessThan(jan.indexOf("If installs run"));
    expect(jan.indexOf("our count reaches 880 between")).toBeGreaterThan(
      jan.indexOf("If installs run")
    );
    expect(said(CLOCKS.feb1, 5)).toContain("78 short, and reached it on Jan 16, 2027.");
  });

  test("with no count for the day, the summary still puts the passed date before the 'if'", () => {
    const counted = unitedAt(CLOCKS.jan1);
    const stats = {
      ...counted,
      projections: counted.projections.map((p) => ({ ...p, atDeadline: null })),
    };
    const model = chartModel(stats);
    if (!model) throw new Error("no chart model: nothing is tested");
    const said = chartDescription(model, "United Airlines");
    expect(said).toContain("880 was targeted by Dec 31, 2026.");
    expect(said).not.toContain("880 targeted by");
    expect(said).not.toContain("stood at");
    expect(said.indexOf("880 was targeted")).toBeLessThan(said.indexOf("If installs run"));
    expect(said.indexOf("880 reached between")).toBeGreaterThan(said.indexOf("If installs run"));
    // Met by now: said as met now, never as met by its date.
    const met = {
      ...model,
      targets: model.targets.map((t) =>
        t.p.target.deadline === "2026-12-31"
          ? { ...t, p: { ...t.p, remaining: 0, verdict: "reached" as const } }
          : t
      ),
    };
    expect(chartDescription(met, "United Airlines")).toContain(
      "880 was targeted by Dec 31, 2026; our count has reached it."
    );
  });

  test("the whole-fleet answer turns to the past tense only when its own day is over", () => {
    const answer = (clock: number) => {
      const when = whenAnswer({ code: "UA", shortName: "United", stats: unitedAt(clock) });
      if (!when) throw new Error("United has no whole-fleet answer: nothing is tested");
      return plain(renderToStaticMarkup(React.createElement("p", null, when.dek)));
    };
    for (const clock of [CLOCKS.dec4, CLOCKS.jan1, CLOCKS.feb1]) {
      expect(answer(clock)).toMatch(/^United says its whole fleet will have Starlink Wi-Fi/);
      expect(answer(clock)).not.toContain("stood at");
    }
    const late = answer(CLOCKS.y2028);
    expect(late).toMatch(/^United said its whole fleet would have Starlink Wi-Fi/);
    expect(late).toMatch(
      /; our count stood at [\d,]+ on Dec 31, 2027, [\d,]+ short of all 1,639 on our fleet list today; our count reaches the whole fleet (in|between) \w{3} 2028.* if installs run within 35% of the .* a month\.$/
    );
    expect(late).not.toMatch(/says its whole fleet will/);
  });
});

describe("a day with no stored count: the read-back, said as one", () => {
  const notStored = { stored: false };

  test("the row gives the read-back with its basis, and never says the count stood there", () => {
    const stats = unitedAt(CLOCKS.jan1, 2, notStored);
    const p = year2026(stats);
    expect(p.atDeadline).toEqual({ basis: "read_back", count: 804, short: 76, reachedOn: null });
    expect(p.verdict).toBe("date_passed");
    const page = unitedPage(CLOCKS.jan1, 2, notStored);
    const line = row(page, ROW_2026);
    expect(line).toContain(
      `Was due Dec 31, 2026 · we stored no count for that day; ${READ_BACK} 804, 76 short of United's more than 880 · ${p.remaining} to go now`
    );
    expect(line).toContain("Date passed");
    expect(page).not.toContain("stood at");
    expect(page).toContain(READ_BACK_BASIS);
    expect(page).toContain("it can run above what this page showed that day");
    expect(page).not.toContain(STORED_BASIS);
  });

  test("a read-back never makes a target reached by its day, nor dates the day it was met", () => {
    // Met since, by today's count: no "Reached after its date", no day given.
    const stats = unitedAt(CLOCKS.feb1, 5, notStored);
    const p = year2026(stats);
    expect(p.remaining).toBe(0);
    expect(p.atDeadline?.reachedOn).toBeNull();
    expect(p.verdict).toBe("date_passed");
    const line = row(unitedPage(CLOCKS.feb1, 5, notStored), ROW_2026);
    expect(line).toContain("Date passed");
    expect(line).not.toContain("Reached");
    expect(line).toEndWith(
      `${READ_BACK} 804, 76 short of United's more than 880 · today's count has reached it`
    );
    // A read-back at or over the target is still a read-back, not "reached".
    const over = computeInstallRate({
      daily: listings(CLOCKS.jan1, 3),
      equipped: 192 + listings(CLOCKS.jan1, 3).reduce((n, d) => n + d.installs, 0),
      total: 1639,
      targets: rolloutTargets("UA"),
      nowMs: CLOCKS.jan1,
    });
    const met = year2026(over);
    expect(met.atDeadline).toMatchObject({ basis: "read_back", short: 0 });
    expect(met.verdict).toBe("date_passed");
    expect(targetStatus(met, over, "United")).toMatch(
      /^Was due Dec 31, 2026 · we stored no count for that day; read back from today's list by listing date, it comes to [\d,]+, against United's more than 880$/
    );
  });

  test("a row written in the afternoon, or for a later day, is no count for the day", () => {
    const daily = listings(CLOCKS.feb1);
    const equipped = 192 + daily.reduce((n, d) => n + d.installs, 0);
    const withRows = (rows: ReturnType<typeof storedDays>) =>
      year2026(
        computeInstallRate({
          daily,
          equipped,
          total: 1639,
          targets: rolloutTargets("UA"),
          dayCounts: rows,
          nowMs: CLOCKS.feb1,
        })
      ).atDeadline;
    const others = storedDays(CLOCKS.feb1, daily).filter((r) => r.day !== END_2026);
    // The server was down from the afternoon of 31 Dec: that row is not the day's end.
    expect(withRows([...others, afternoonRow(END_2026, 790)])).toMatchObject({
      basis: "read_back",
      count: 804,
    });
    // No row for 31 Dec at all: never filled from 30 Dec or 1 Jan.
    expect(withRows(others)).toMatchObject({ basis: "read_back", count: 804 });
    expect(withRows([closingRow(END_2026, 802)])).toMatchObject({ basis: "stored", count: 802 });
  });

  test("the day a target was met is given only where every day up to it is stored", () => {
    const daily = listings(CLOCKS.feb1, 2, 5);
    const equipped = 192 + daily.reduce((n, d) => n + d.installs, 0);
    const reachedOn = (rows: ReturnType<typeof storedDays>) => {
      const stats = computeInstallRate({
        daily,
        equipped,
        total: 1639,
        targets: rolloutTargets("UA"),
        dayCounts: rows,
        nowMs: CLOCKS.feb1,
      });
      return {
        on: year2026(stats).atDeadline?.reachedOn,
        line: targetStatus(year2026(stats), stats, "United"),
      };
    };
    const all = storedDays(CLOCKS.feb1, daily);
    expect(reachedOn(all).on).toBe("2027-01-16");
    // 10 Jan was not stored: the count may have got there that day.
    const gap = reachedOn(all.filter((r) => r.day !== "2027-01-10"));
    expect(gap.on).toBeNull();
    expect(gap.line).toEndWith(
      "78 short of United's more than 880 · our count has reached 880 since"
    );
    // A gap after the day it was met changes nothing.
    expect(reachedOn(all.filter((r) => r.day !== "2027-01-20")).on).toBe("2027-01-16");
  });

  test("the chart's spoken summary gives the read-back with its basis", () => {
    const said = (clock: number, after = 2) => {
      const model = chartModel(unitedAt(clock, after, notStored));
      if (!model) throw new Error("no chart model: nothing is tested");
      return chartDescription(model, "United Airlines");
    };
    const jan = said(CLOCKS.jan1);
    expect(jan).toContain(
      `880 was targeted by Dec 31, 2026: we stored no count for that day; ${READ_BACK} 804, 76 short.`
    );
    expect(jan).not.toContain("stood at");
    expect(jan.indexOf("880 was targeted")).toBeLessThan(jan.indexOf("If installs run"));
    expect(said(CLOCKS.feb1, 5)).toContain("804, 76 short; today's count has reached it.");
    expect(said(CLOCKS.feb1, 5)).not.toMatch(/reached it on|stood at/);
  });

  test("the whole-fleet answer gives the read-back in its own words", () => {
    const when = whenAnswer({
      code: "UA",
      shortName: "United",
      stats: unitedAt(CLOCKS.y2028, 2, notStored),
    });
    if (!when) throw new Error("United has no whole-fleet answer: nothing is tested");
    const late = plain(renderToStaticMarkup(React.createElement("p", null, when.dek)));
    expect(late).toMatch(/^United said its whole fleet would have Starlink Wi-Fi/);
    expect(late).toMatch(
      /; we stored no count for Dec 31, 2027; read back from today's list by listing date, it comes to [\d,]+, [\d,]+ short of all 1,639 on our fleet list today; /
    );
    expect(late).not.toContain("stood at");
  });
});

describe("the two smaller rules", () => {
  /** The look's case: seven listings in spring, then none (or one a quarter). */
  const slow = (lastQuarter: number) =>
    computeInstallRate({
      daily: [
        { day: "2026-03-10", installs: 5 },
        { day: "2026-04-10", installs: 2 },
        ...(lastQuarter ? [{ day: "2026-10-10", installs: lastQuarter }] : []),
      ],
      equipped: 100,
      total: 1000,
      targets: rolloutTargets("UA"),
      nowMs: CLOCKS.dec4,
    });

  test("no 'four years out' at a pace under half an aircraft a month", () => {
    for (const perQuarter of [0, 1]) {
      const stats = slow(perQuarter);
      expect(stats.paceMonthly).toBeLessThan(0.5);
      for (const p of stats.projections) {
        expect(p.verdict).toBe("no_data");
        expect(p.beyondHorizon).toBe(false);
        const line = targetStatus(p, stats, "United");
        expect(line).not.toContain("four years out");
        expect(line).not.toContain("a month");
      }
    }
  });

  test("a measured pace that is too slow still says so, before and after the date", () => {
    const stats = slow(3);
    expect(stats.paceMonthly).toBeGreaterThanOrEqual(0.5);
    for (const p of stats.projections) {
      expect(p.beyondHorizon).toBe(true);
      expect(targetStatus(p, stats, "United")).toMatch(
        / · more than four years out at .*about 1 a month$/
      );
    }
    const later = computeInstallRate({
      daily: [
        { day: "2026-03-10", installs: 5 },
        { day: "2026-11-10", installs: 3 },
      ],
      equipped: 100,
      total: 1000,
      targets: rolloutTargets("UA"),
      nowMs: CLOCKS.jan1,
    });
    const passed = year2026(later);
    expect(passed.over).toBe(true);
    expect(passed.beyondHorizon).toBe(true);
    expect(targetStatus(passed, later, "United")).toContain(" · more than four years out at ");
  });

  test("the whole-fleet answer's tense turns on the date, with or without a count for it", () => {
    const daily = listings(CLOCKS.y2028);
    const noCount = computeInstallRate({
      daily,
      equipped: 192 + daily.reduce((n, d) => n + d.installs, 0),
      total: 1639,
      targets: rolloutTargets("UA"),
      datedRoster: false,
      nowMs: CLOCKS.y2028,
    });
    expect(noCount.projections.every((p) => p.atDeadline === null)).toBe(true);
    const when = whenAnswer({ code: "UA", shortName: "United", stats: noCount });
    if (!when) throw new Error("United has no whole-fleet answer: nothing is tested");
    const late = plain(renderToStaticMarkup(React.createElement("p", null, when.dek)));
    expect(late).toMatch(/^United said its whole fleet would have Starlink Wi-Fi/);
    expect(late).not.toMatch(/says its whole fleet will|stood at|read back/);
  });
});
