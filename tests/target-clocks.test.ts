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
import { PaceBullets } from "../src/components/charts/cumulative-installs";
import {
  closingTargets,
  nearestPaceGap,
  requiredMonthlyPace,
} from "../src/components/charts/rollout-math";
import { typeOutlook } from "../src/outlook/pace";
import {
  deadlineEndMs,
  deadlinePassed,
  inLastMonth,
  monthsToDeadline,
} from "../src/utils/deadline";
import { CLOCKS, at, unitedAt, unitedPage } from "./target-fixture";

const HOUR = 3_600_000;

/** A drawn fragment as its words. */
const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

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
