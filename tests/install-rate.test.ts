/**
 * Install Rate Index math: pace and projection under a fixed clock, and the
 * honest-abstention rules (no projection from thin or near-zero series).
 * Page-level coverage (flags, tenancy) rides tenant-matrix + distribution.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { trackingMethod } from "../src/airlines/published-count";
import { AIRLINES, SITES, publicAirlines } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { airlinesWithTargetEntry, rolloutTargets } from "../src/airlines/targets";
import {
  chartDescription,
  chartModel,
  cumulativeSeries,
  measuredPaceText,
  monthKey,
  nearestPaceGap,
  paceWindowSpan,
  projectedWords,
  requiredMonthlyPace,
} from "../src/components/charts/rollout-math";
import { createApp } from "../src/server/app";
import { deadlinePassed } from "../src/utils/deadline";
import {
  type DailyInstalls,
  type MonthlyInstalls,
  PACE_ERROR,
  type ProjectedMonths,
  computeInstallRate,
  excludeMassWriteDays,
  lateListingDays,
  zeroFillMonths,
} from "../src/utils/install-rate";
import { addFleet, bodyOf, makeSyntheticDb, openSnapshot } from "./helpers";
import { beforeUnitedAnswers } from "./target-fixture";

beforeUnitedAnswers();

const NOW = Date.parse("2026-06-15T00:00:00Z");

const months = (...pairs: Array<[string, number]>): MonthlyInstalls[] =>
  pairs.map(([month, installs]) => ({ month, installs }));

/** Spread a month's installs over distinct days, a handful each. The mass-write
 * guard exists to catch one-date dumps, so pace fixtures have to look like a
 * rollout rather than an import. */
function daysIn(month: string, installs: number, perDay = 4): DailyInstalls[] {
  const out: DailyInstalls[] = [];
  let left = installs;
  for (let day = 1; left > 0 && day <= 28; day++) {
    const n = Math.min(perDay, left);
    out.push({ day: `${month}-${String(day).padStart(2, "0")}`, installs: n });
    left -= n;
  }
  return out;
}

const daily = (...pairs: Array<[string, number]>): DailyInstalls[] =>
  pairs.flatMap(([month, installs]) => daysIn(month, installs));

const TARGET = {
  label: "1,000 aircraft",
  deadline: "2026-12-31",
  count: 1000,
  statedOn: "2026-01-01",
  source: { title: "src", url: "https://example.com" },
};

describe("zeroFillMonths", () => {
  test("fills gaps through the current month", () => {
    const filled = zeroFillMonths(months(["2026-01", 3], ["2026-04", 2]), NOW);
    expect(filled.map((m) => m.month)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-05",
      "2026-06",
    ]);
    expect(filled.map((m) => m.installs)).toEqual([3, 0, 0, 2, 0, 0]);
  });

  test("empty in, empty out", () => {
    expect(zeroFillMonths([], NOW)).toEqual([]);
  });
});

describe("computeInstallRate", () => {
  test("pace averages the last three complete months, current month excluded", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 30], ["2026-04", 24], ["2026-05", 30], ["2026-06", 99]),
      equipped: 500,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    expect(stats.paceMonthly).toBe(28); // (30+24+30)/3 — the June 99 never counts
  });

  test("a list gone quiet keeps the months it covers in full", () => {
    const opts = {
      daily: daily(["2026-02", 30], ["2026-03", 24], ["2026-04", 30], ["2026-05", 3]),
      equipped: 500,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    };
    const joining = computeInstallRate(opts);
    expect(joining.paceMonthly).toBe(19); // (24+30+3)/3
    expect(paceWindowSpan(joining)).toBe("Mar–May 2026");
    const quiet = computeInstallRate({ ...opts, quietSince: "2026-05-04" });
    expect(quiet.paceMonthly).toBe(28); // (30+24+30)/3: May stopped on its 4th
    expect(paceWindowSpan(quiet)).toBe("Feb–Apr 2026");
    expect(quiet.projections[0].remaining).toBe(joining.projections[0].remaining);
  });

  test("on-track projection lands before the deadline", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 100], ["2026-04", 100], ["2026-05", 100]),
      equipped: 800,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    const [p] = stats.projections;
    expect(p.verdict).toBe("on_track");
    // 200 remaining at 100 a month, 35% faster and slower: 1.5 to 3.1 months.
    expect(p.projectedMonths).toEqual({ from: "2026-07", to: "2026-09" });
  });

  test("behind verdict when the straight line overshoots the deadline", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 10], ["2026-04", 10], ["2026-05", 10]),
      equipped: 500,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    expect(stats.projections[0].verdict).toBe("behind");
  });

  test("the months and the verdict agree with the chart's line and the needed rate, on any day", () => {
    // A firm verdict needs the pace clear of the needed rate by more than
    // PACE_ERROR; the chart's line, drawn at the pace itself, ends inside the
    // months the page gives.
    const deadline = "2027-12-31";
    const listed = daily(["2026-09", 66], ["2026-10", 69], ["2026-11", 72], ["2026-12", 69]);
    const verdicts = new Set<string>();
    for (let day = 0; day < 62; day++) {
      const nowMs = Date.parse("2026-12-01T09:00:00Z") + day * 86_400_000;
      for (const equipped of [500, 700, 745, 790, 816, 835, 860, 900, 1100]) {
        const stats = computeInstallRate({
          daily: listed.filter((d) => Date.parse(d.day) < nowMs - 86_400_000),
          equipped,
          total: 1616,
          targets: [{ ...TARGET, deadline, count: undefined, fractionOfTracked: 1 }],
          nowMs,
        });
        const [p] = stats.projections;
        const needed = requiredMonthlyPace(p, nowMs) as number;
        const line = chartModel(stats)?.projection?.[1] ?? [];
        const said = `${new Date(nowMs).toISOString().slice(0, 10)}, ${equipped} equipped`;
        const pace = stats.paceMonthly as number;
        expect(p.verdict, said).toBe(
          pace * (1 - PACE_ERROR) > needed
            ? "on_track"
            : pace * (1 + PACE_ERROR) > needed
              ? "too_close"
              : "behind"
        );
        // The line stops at the fleet's size, or at the chart's edge short of it.
        const { from, to } = p.projectedMonths ?? { from: "", to: null };
        if (line[1] === 1616) {
          const drawn = monthKey(line[0] as number);
          expect(from <= drawn && drawn <= (to as string), `${said}: ${from} to ${to}`).toBe(true);
        } else expect(p.verdict, said).not.toBe("on_track");
        verdicts.add(p.verdict);
      }
    }
    expect([...verdicts].sort()).toEqual(["behind", "on_track", "too_close"]);
  });

  test("a year's work at the needed pace on 1 January is too close to call, whatever the fleet list says", () => {
    // The live page that day: 68.3 a month against 802 to go. One month and a
    // firm verdict read "on track, Dec 2027"; at 1,640 on the fleet list the
    // same pace read "behind, Jan 2028", beside "68 needed" and "about 68".
    for (const total of [1616, 1622, 1640, 1650]) {
      for (let day = 0; day < 31; day++) {
        const stats = computeInstallRate({
          daily: daily(["2026-10", 56], ["2026-11", 79], ["2026-12", 70]),
          equipped: 820 + 2 * day,
          total,
          targets: [{ ...TARGET, deadline: "2027-12-31", count: undefined, fractionOfTracked: 1 }],
          nowMs: Date.parse("2027-01-01T12:00:00Z") + day * 86_400_000,
        });
        const [p] = stats.projections;
        expect(stats.paceMonthly).toBe(68.3);
        expect(p.verdict, `${total}, day ${day}`).toBe("too_close");
        expect(p.projectedMonths?.from, `${total}, day ${day}`).toMatch(/^2027-(09|10)$/);
        expect(p.projectedMonths?.to, `${total}, day ${day}`).toMatch(/^2028-0[67]$/);
      }
    }
  });

  test("the slow end past the horizon is left open, and said so", () => {
    const at = (remaining: number) =>
      computeInstallRate({
        daily: daily(["2026-03", 10], ["2026-04", 10], ["2026-05", 10]),
        equipped: 100,
        total: 2000,
        targets: [{ ...TARGET, count: 100 + remaining }],
        nowMs: NOW,
      }).projections[0];
    const open = at(400); // 40 months; 62 at the slow end
    expect(open.beyondHorizon).toBe(false);
    expect(open.projectedMonths).toEqual({ from: "2028-12", to: null });
    expect(projectedWords(open.projectedMonths as ProjectedMonths)).toBe(
      "in Dec 2028 at the earliest"
    );
    expect(at(500).projectedMonths).toBeNull();
    expect(at(500).beyondHorizon).toBe(true);
    expect(projectedWords({ from: "2026-07", to: "2026-07" })).toBe("in Jul 2026");
  });

  test("reached targets never project", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-04", 5], ["2026-05", 5]),
      equipped: 1000,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    expect(stats.projections[0].verdict).toBe("reached");
    expect(stats.projections[0].projectedMonths).toBeNull();
  });

  test("abstains with under two complete months of history", () => {
    // One complete month (May, with June current) is an anecdote, not a rate.
    for (const thin of [daily(["2026-05", 40]), daily(["2026-06", 40])]) {
      const stats = computeInstallRate({
        daily: thin,
        equipped: 500,
        total: 1400,
        targets: [TARGET],
        nowMs: NOW,
      });
      expect(stats.paceMonthly).toBeNull();
      expect(stats.projections[0].verdict).toBe("no_data");
    }
  });

  test("abstains at a near-zero pace instead of projecting decades out", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-01", 1], ["2026-02", 0], ["2026-03", 0], ["2026-04", 0], ["2026-05", 0]),
      equipped: 500,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    expect(stats.projections[0].verdict).toBe("no_data");
    expect(stats.projections[0].projectedMonths).toBeNull();
  });

  test("fractional targets resolve against the tracked total", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 50], ["2026-04", 50], ["2026-05", 50]),
      equipped: 300,
      total: 700,
      targets: [
        {
          label: "half the fleet",
          deadline: "2026-12-31",
          fractionOfTracked: 0.5,
          source: TARGET.source,
        },
      ],
      nowMs: NOW,
    });
    expect(stats.projections[0].targetCount).toBe(350);
    expect(stats.projections[0].verdict).toBe("on_track");
  });

  test("a fraction target spanning tenants measures BOTH halves over the same roster", () => {
    // The AS shape on production numbers: AS 99/350, HA 42/61. Alaska stated a
    // share of the merged Alaska+Hawaiian fleet, so the denominator is both
    // readers' totals — and so is the numerator. Threading only the denominator
    // through published "206 aircraft · 107 to go" against a real gap of 65.
    const stats = computeInstallRate({
      daily: daily(["2026-03", 20], ["2026-04", 20], ["2026-05", 20]),
      equipped: 99,
      total: 350,
      targets: [
        {
          label: "half the combined fleet",
          deadline: "2026-12-31",
          fractionOfTracked: 0.5,
          fractionSpans: ["AS", "HA"],
          statedOn: "2026-01-01",
          source: TARGET.source,
        },
      ],
      scopeFor: (t) =>
        t.fractionSpans
          ? { equipped: 141, total: 411, label: "Alaska and Hawaiian" }
          : { equipped: 99, total: 350, label: null },
      nowMs: NOW,
    });
    const [p] = stats.projections;
    expect(p.targetCount).toBe(206); // ceil(0.5 * 411), not 175
    expect(p.derivedFrom).toBe(411);
    // The invariant: remaining is target minus the SAME roster's equipped.
    expect(p.scope).toEqual({ equipped: 141, total: 411, label: "Alaska and Hawaiian" });
    expect(p.remaining).toBe(65);
    expect(p.targetCount - p.scope.equipped).toBe(p.remaining);
  });

  test("a fraction over the airline's own fleet figure resolves against that figure", () => {
    // Alaska's "1/3 of fleet (134 aircraft) ... 50% by YE" is half of ~402,
    // 717s included; half of our 389 would be a target Alaska never set.
    const stats = computeInstallRate({
      daily: daily(["2026-03", 20], ["2026-04", 20], ["2026-05", 20]),
      equipped: 105,
      total: 347,
      targets: [
        {
          label: "half the combined fleet",
          deadline: "2026-12-31",
          fractionOfTracked: 0.5,
          fractionSpans: ["AS", "HA"],
          statedFleet: { count: 402, basis: "1/3 = 134" },
          statedOn: "2026-01-01",
          source: TARGET.source,
        },
      ],
      scopeFor: () => ({ equipped: 147, total: 389, label: "Alaska and Hawaiian" }),
      nowMs: NOW,
    });
    const [p] = stats.projections;
    expect(p.targetCount).toBe(201);
    expect(p.derivedFrom).toBe(402);
    expect(p.derivedFromStated).toBe(true);
    expect(p.remaining).toBe(54);
  });

  test("every stated fraction names its own fleet figure when it has one", () => {
    const half = rolloutTargets("AS").find((t) => t.fractionOfTracked === 0.5);
    expect(half?.statedFleet?.count).toBe(402);
  });

  test("an impossible roster projects nothing instead of a confident verdict", () => {
    // equipped is a live row count, total a separately scraped meta value;
    // nothing ties them to one snapshot. A fixture with 102 installs against a
    // roster of 6 rendered "Reached — already there" and 1700%.
    const stats = computeInstallRate({
      daily: daily(["2026-03", 20], ["2026-04", 20], ["2026-05", 20]),
      equipped: 102,
      total: 6,
      targets: [{ ...TARGET, count: undefined, fractionOfTracked: 1 }],
      nowMs: NOW,
    });
    expect(stats.rosterDisagrees).toBe(true);
    const [p] = stats.projections;
    expect(p.rosterDisagrees).toBe(true);
    expect(p.verdict).toBe("no_data");
    expect(p.projectedMonths).toBeNull();
  });

  test("a consistent roster is untouched by the impossible-pair guard", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 20], ["2026-04", 20], ["2026-05", 20]),
      equipped: 6,
      total: 6,
      targets: [{ ...TARGET, count: undefined, fractionOfTracked: 1 }],
      nowMs: NOW,
    });
    expect(stats.rosterDisagrees).toBe(false);
    expect(stats.projections[0].verdict).toBe("reached");
  });

  test("a derived count is flagged; a stated count is not", () => {
    const stats = computeInstallRate({
      daily: daily(["2026-03", 20], ["2026-04", 20], ["2026-05", 20]),
      equipped: 100,
      total: 700,
      targets: [
        TARGET,
        { ...TARGET, count: undefined, fractionOfTracked: 1, label: "entire fleet" },
      ],
      nowMs: NOW,
    });
    const [stated, derived] = stats.projections;
    // A count the airline published may be attributed to it; one we computed
    // off our own roster may not.
    expect(stated.derived).toBe(false);
    expect(stated.derivedFrom).toBeNull();
    expect(derived.derived).toBe(true);
    expect(derived.derivedFrom).toBe(700);
  });
});

describe("excludeMassWriteDays", () => {
  test("a one-date import is dropped while the busiest real day survives", () => {
    // The live UA shape: ~200 days of 1-3, a handful up to 16, and a single
    // sheet-tab import of 121 on 2025-12-03 that INSTALL_FILTER cannot see
    // (numeric gid '13' looks nothing like a seed).
    const series: DailyInstalls[] = [];
    for (let i = 1; i <= 20; i++)
      series.push({ day: `2025-11-${String(i).padStart(2, "0")}`, installs: (i % 3) + 1 });
    series.push({ day: "2025-12-02", installs: 16 });
    series.push({ day: "2025-12-03", installs: 121 });

    const { kept, excluded } = excludeMassWriteDays(series);
    expect(excluded.map((d) => d.day)).toEqual(["2025-12-03"]);
    expect(kept.some((d) => d.day === "2025-12-02" && d.installs === 16)).toBe(true);
    expect(kept.length).toBe(series.length - 1);
  });

  test("a tenant whose only history is one bulk write keeps nothing", () => {
    // AS/HA today: were their seed gids ever to stop self-labelling, a single
    // 90-tail date must not become the whole install rate. The day under test
    // is excluded from its own threshold, so it cannot vouch for itself.
    const { kept, excluded } = excludeMassWriteDays([{ day: "2026-04-21", installs: 90 }]);
    expect(kept).toEqual([]);
    expect(excluded).toHaveLength(1);
  });

  test("a sustained high rate is a rollout, not an import", () => {
    // Threshold scales with the busy end of normal, so an airline genuinely
    // installing 30 a day never trips the guard.
    const series = Array.from({ length: 12 }, (_, i) => ({
      day: `2026-05-${String(i + 1).padStart(2, "0")}`,
      installs: 30,
    }));
    expect(excludeMassWriteDays(series).excluded).toEqual([]);
  });

  test("an import never inflates the pace or the chart", () => {
    const organic = daily(["2026-03", 12], ["2026-04", 12], ["2026-05", 12]);
    const withImport = [...organic, { day: "2026-04-20", installs: 118 }];
    const opts = { equipped: 100, total: 1400, targets: [TARGET], nowMs: NOW };
    const clean = computeInstallRate({ ...opts, daily: organic });
    const dirty = computeInstallRate({ ...opts, daily: withImport });

    expect(dirty.paceMonthly).toBe(clean.paceMonthly);
    expect(dirty.months).toEqual(clean.months);
    // …and the page is told, so the footnote's promise is checkable.
    expect(dirty.excludedDays).toEqual([{ day: "2026-04-20", installs: 118 }]);
    expect(clean.excludedDays).toEqual([]);
  });

  test("empty in, empty out", () => {
    expect(excludeMassWriteDays([])).toEqual({ kept: [], excluded: [] });
  });
});

describe("late listings", () => {
  // 17 Nov 2026: our sheet read had failed every hour since 27 Oct, and its
  // first good read listed 22 tails installed from 27 Oct on, in one day. The
  // page called that a one-day data import and left the 22 out of its pace.
  const lateNov = [
    ...daily(["2026-08", 57], ["2026-09", 53], ["2026-10", 56], ["2026-11", 55]),
    { day: "2026-11-17", installs: 22 },
  ];
  const DEC = Date.parse("2026-12-03T00:00:00Z");
  const opts = { equipped: 749, total: 1639, targets: [TARGET], nowMs: DEC };

  test("a catch-up day under a month's listings counts in the month it was listed", () => {
    const stats = computeInstallRate({ ...opts, daily: lateNov });
    expect(stats.lateDays).toEqual([{ day: "2026-11-17", installs: 22 }]);
    expect(stats.excludedDays).toEqual([]);
    expect(stats.months.find((m) => m.month === "2026-11")?.installs).toBe(77);
    expect(stats.paceMonthly).toBe(Math.round(((53 + 56 + 77) / 3) * 10) / 10);
    expect(stats.days.some((d) => d.day === "2026-11-17" && d.installs === 22)).toBe(true);
  });

  test("the page and the chart say it was listed late, not imported", () => {
    const stats = computeInstallRate({ ...opts, daily: lateNov });
    const model = chartModel(stats);
    if (!model) throw new Error("no chart");
    expect(model.series.imports).toEqual([]);
    const said = chartDescription(model, "United");
    expect(said).toContain(
      "22 aircraft were listed late, all on Nov 17, 2026: installs from the weeks before that reached our list together, counted in the month we listed them."
    );
    expect(said).not.toContain("data import");
  });

  test("an import of months of history stays out", () => {
    // 2025-12-03: 121 against ~23 a month in the three months before.
    const series = [
      ...daily(["2025-09", 25], ["2025-10", 21], ["2025-11", 22]),
      { day: "2025-12-03", installs: 121 },
    ];
    const stats = computeInstallRate({ ...opts, daily: series });
    expect(stats.excludedDays).toEqual([{ day: "2025-12-03", installs: 121 }]);
    expect(stats.lateDays).toEqual([]);
  });

  test("a day with no month before it has nothing to weigh against", () => {
    const day = { day: "2026-04-21", installs: 90 };
    expect(lateListingDays([day], [])).toEqual({ late: [], imports: [day] });
  });
});

describe("rollout chart math", () => {
  const stats = computeInstallRate({
    daily: [
      ...daily(["2026-03", 30], ["2026-04", 24], ["2026-05", 30]),
      { day: "2026-04-10", installs: 200 },
    ],
    equipped: 400,
    total: 1400,
    targets: [TARGET],
    nowMs: NOW,
  });

  test("the cumulative line ends on the live equipped count, import drawn apart", () => {
    const series = cumulativeSeries(stats);
    expect(series?.now[1]).toBe(400);
    expect(series?.imports.map((i) => i.installs)).toEqual([200]);
    expect(series?.actual.length).toBe(2);
  });

  test("where the listings outrun the count, the line falls to it and the months stay", () => {
    const left = computeInstallRate({
      daily: [
        ...daily(["2026-03", 30], ["2026-04", 24], ["2026-05", 30]),
        { day: "2026-04-10", installs: 200 },
      ],
      equipped: 281,
      total: 1400,
      targets: [],
      nowMs: NOW,
    });
    const line = (cumulativeSeries(left)?.actual ?? []).flat().map(([, value]) => value);
    expect(line.slice(-2)).toEqual([284, 281]);
    expect(left.months).toEqual(stats.months);
    const model = chartModel(left);
    if (!model) throw new Error("no chart");
    expect(model.series.now[1]).toBe(281);
    expect(model.projection?.[0]).toEqual(model.series.now);
    expect(chartDescription(model, "United")).toContain("281 as of Jun 2026.");
    // The scale still holds the line at its highest.
    expect(model.yPct(284)).toBeGreaterThanOrEqual(0);
  });

  test("needed pace is what is left over the months left, not a constant", () => {
    const [p] = stats.projections;
    const needed = requiredMonthlyPace(p, NOW);
    expect(needed).not.toBeNull();
    expect(needed as number).toBeGreaterThan(p.remaining / 7);
    expect(needed as number).toBeLessThan(p.remaining / 6);
    expect(nearestPaceGap(stats)?.actual).toBe(stats.paceMonthly as number);
    expect(requiredMonthlyPace(p, Date.parse("2027-01-15T00:00:00Z"))).toBeNull();
  });
});

describe("a month of our own making is said as the measured pace carried forward", () => {
  const stats = computeInstallRate({
    daily: daily(["2026-03", 30], ["2026-04", 24], ["2026-05", 30]),
    equipped: 400,
    total: 1400,
    targets: [TARGET],
    nowMs: NOW,
  });

  test("the pace is named with the months it was measured over", () => {
    expect(paceWindowSpan(stats)).not.toBe("");
    expect(measuredPaceText(stats)).toBe(
      `the ${paceWindowSpan(stats)} pace of about ${Math.round(stats.paceMonthly as number)} a month`
    );
  });

  test("the chart's spoken summary states its months under that condition", () => {
    const model = chartModel(stats);
    if (!model) throw new Error("no chart model: nothing is tested");
    const said = chartDescription(model, "Example Air");
    expect(stats.projections[0].projectedMonths).not.toBeNull();
    expect(said).toContain(`If installs run within 35% of ${measuredPaceText(stats)}:`);
    expect(said).not.toContain("At the current pace");
    expect(said.indexOf("reached between")).toBeGreaterThan(said.indexOf("If installs run"));
  });

  test("with no pace there is no pace sentence and no month", () => {
    const thin = computeInstallRate({
      daily: daily(["2026-05", 30]),
      equipped: 30,
      total: 1400,
      targets: [TARGET],
      nowMs: NOW,
    });
    expect(measuredPaceText(thin)).toBeNull();
    const model = chartModel(thin);
    if (model) expect(chartDescription(model, "Example Air")).not.toContain("reached between");
  });
});

describe("rolloutTargets config", () => {
  test("every source is a real https URL and every deadline parses", () => {
    for (const code of ["UA", "HA", "AS", "QR"]) {
      for (const t of rolloutTargets(code)) {
        expect(t.source.url).toMatch(/^https:\/\//);
        expect(Number.isNaN(Date.parse(t.deadline))).toBe(false);
        expect(t.count !== undefined || t.fractionOfTracked !== undefined).toBe(true);
      }
    }
  });

  test("every target says when the airline stated it, on or before its deadline", () => {
    // Without a stated-on date a reader cannot tell current guidance from a
    // two-year-old statement; the page reads every target as equally fresh.
    for (const code of airlinesWithTargetEntry()) {
      for (const t of rolloutTargets(code)) {
        expect(t.statedOn, `${code}/${t.label} has no statedOn`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(t.statedOn < t.deadline, `${code}/${t.label} stated after its own deadline`).toBe(
          true
        );
      }
    }
  });

  test("no two targets of one airline lean on the same source link", () => {
    // Two claims behind one generic link is indistinguishable from one claim
    // with no source: neither can be checked against the other.
    for (const code of airlinesWithTargetEntry()) {
      const urls = rolloutTargets(code).map((t) => t.source.url);
      expect(new Set(urls).size, `${code} reuses a source URL across targets`).toBe(urls.length);
    }
  });

  test("every registered airline has a decided entry", () => {
    // The real fail-closed invariant, asserted here rather than thrown on every
    // page render: rolloutTargets() runs from the footer nav of every tenant,
    // so throwing there would 500 the whole site over one missing config row.
    const decided = new Set(airlinesWithTargetEntry());
    for (const code of Object.keys(AIRLINES)) {
      expect(decided.has(code), `${code} has no ROLLOUT_TARGETS entry`).toBe(true);
    }
  });

  test("an unknown airline degrades to no targets instead of throwing", () => {
    expect(rolloutTargets("WN")).toEqual([]);
  });

  test("every fractionSpans code is a registered airline", () => {
    // A typo here would silently drop a carrier from the denominator and
    // publish a smaller target under the airline's own byline.
    for (const code of Object.keys(AIRLINES)) {
      for (const t of rolloutTargets(code)) {
        for (const span of t.fractionSpans ?? []) {
          expect(AIRLINES[span], `${code} target spans unknown airline ${span}`).toBeDefined();
        }
      }
    }
  });
});

describe("/install-rate page", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });

  test("UA page carries the dated quotable sentence and a sourced target", async () => {
    const { status, text } = await bodyOf(app, "/install-rate", SITES.united.canonicalHost);
    expect(status).toBe(200);
    expect(text).toContain('id="install-rate-stat-ua"');
    expect(text).toContain("As of");
    // SSR interleaves <!-- --> markers, so match the date term alone.
    expect(text).toMatch(/[A-Z][a-z]+ \d{1,2}, \d{4}/);
    for (const t of rolloutTargets("UA")) {
      expect(text).toContain(t.source.url);
    }
  });

  test("hub page covers every public airline counted on this site, and no by-type one", async () => {
    const { status, text } = await bodyOf(app, "/install-rate", SITES.airline.canonicalHost);
    expect(status).toBe(200);
    for (const a of publicAirlines()) {
      const section = `id="install-rate-stat-${a.code.toLowerCase()}"`;
      if (trackingMethod(a) === "type") expect(text).not.toContain(section);
      else expect(text).toContain(section);
    }
    expect(text).toContain('id="install-rate-stat-ua"');
  });

  test("a count we derived is labelled as ours, not the airline's", async () => {
    // UA's "Entire fleet" target has no stated count — it resolves off our own
    // roster, so the page must not present the number as United's figure.
    expect(rolloutTargets("UA").some((t) => t.count === undefined)).toBe(true);
    const { text } = await bodyOf(app, "/install-rate", SITES.united.canonicalHost);
    expect(text).toContain("Fleet size is our count, not United&#x27;s.");
  });
});

describe("/install-rate with a day of late listings", () => {
  const UA = SITES.united.canonicalHost;
  let page: string;

  // 40 a month over the last three full months, then 30 listed on one day of
  // the last: a stretch of slow reads caught up. The months are counted back
  // from one reading of the clock, held while the page is drawn: left running,
  // a month's turn between the seeding and the page moved "the last full
  // month" on by one, and the pace was of other months.
  beforeAll(async () => {
    const db = makeSyntheticDb();
    const now = new Date();
    setSystemTime(now);
    const listing = db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737-900', 'Starlink', '5', '', ?, ?, 'United Airlines', 'mainline', 'Starlink', 'UA')`
    );
    let n = 0;
    const list = (day: Date) => {
      const tail = `N${10000 + n++}`;
      listing.run(day.toISOString().slice(0, 10), tail);
      addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink" });
    };
    for (let back = 4; back >= 1; back--) {
      for (let i = 0; i < 40; i++)
        list(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1 + (i % 27))));
    }
    for (let i = 0; i < 30; i++)
      list(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 28)));
    list(now); // the list is still growing, whatever day of the month this runs
    for (let i = n; i < 1000; i++)
      addFleet(db, `N${50000 + i}`, "negative", { verifiedWifi: "Viasat" });
    const meta = db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    for (const key of ["totalAircraftCount", "mainlineTotal", "combinedTotal"]) {
      meta.run(`UA:${key}`, "1000");
    }
    meta.run("UA:expressTotal", "0");
    meta.run("UA:lastUpdated", now.toISOString());
    page = (await bodyOf(createApp(db), "/install-rate", UA)).text
      .replace(/<!-- -->/g, "")
      .replace(/&#x27;/g, "'");
    db.close();
  });
  afterAll(() => setSystemTime());

  test("names the day as listed late and counts it in the pace", () => {
    expect(page).toContain("30 aircraft were listed late, all on ");
    expect(page).not.toContain("data import");
    expect(page).toContain("pace of about 50 a month");
  });
});

describe("/install-rate with a running pace", () => {
  const UA = SITES.united.canonicalHost;
  let page: string;
  let fleet: string;
  let rows: string[];
  let clock: number;

  // 40 dated installs in each of the last six full months, on a fleet of 1,000.
  // One reading of the clock, held while the pages are drawn: `clock` below
  // is that reading, and left running, the end of a target's day between it
  // and the page turned that target's row from "Due" to "Was due".
  beforeAll(async () => {
    const db = makeSyntheticDb();
    const now = new Date();
    setSystemTime(now);
    const listing = db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Boeing 737-900', 'StrLnk', '5', 'mainline', ?, ?, 'United Airlines', 'mainline', 'Starlink', 'UA')`
    );
    let n = 0;
    for (let back = 6; back >= 1; back--) {
      for (let i = 0; i < 40; i++) {
        const day = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1 + (i % 27))
        );
        const tail = `N${10000 + n++}`;
        listing.run(day.toISOString().slice(0, 10), tail);
        addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink" });
      }
    }
    for (let i = n; i < 1000; i++)
      addFleet(db, `N${50000 + i}`, "negative", { verifiedWifi: "Viasat" });
    const meta = db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    for (const key of ["totalAircraftCount", "mainlineTotal", "combinedTotal"]) {
      meta.run(`UA:${key}`, "1000");
    }
    meta.run("UA:expressTotal", "0");
    meta.run("UA:lastUpdated", now.toISOString());
    const app = createApp(db);
    const text = (html: string) => html.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");
    page = text((await bodyOf(app, "/install-rate", UA)).text);
    fleet = text((await bodyOf(app, "/fleet", UA)).text);
    rows = [
      ...page.matchAll(/<p class="mt-1 text-sm text-secondary">((?:Due|Was due) [^<]*)<\/p>/g),
    ].map((m) => m[1]);
    clock = now.getTime();
    db.close();
  });
  afterAll(() => setSystemTime());

  test("every stated target has its row, with months of ours beside one", () => {
    expect(rows.length).toBe(rolloutTargets("UA").length);
    expect(rows.some((r) => /reached (in|between) [A-Z][a-z]{2} \d{4}/.test(r))).toBe(true);
  });

  test("the months of ours carry the pace and the months it was measured over", () => {
    // "Due <date> · N to go" is the airline's date and our count (after the
    // date: our count that day, then "N to go now"); anything after that is
    // ours to qualify.
    const qualified = (r: string) => {
      const parts = r.split(" · ");
      return parts.slice(
        parts.findIndex((x) => /^[\d,]+ to go( now( by our count)?)?$/.test(x)) + 1
      );
    };
    expect(rows.flatMap(qualified).length).toBeGreaterThan(0);
    for (const ours of rows.flatMap(qualified)) {
      expect(ours).toMatch(
        /^((?:reached|our count reaches it) (in|between) [A-Z][a-z]{2} \d{4}( and [A-Z][a-z]{2} \d{4}| at the earliest)? if installs run within 35% of|more than four years out at) the [A-Z][a-z]{2}.*\d{4} pace of about [\d,]+ a month$/
      );
    }
    expect(page).not.toContain("at current pace");
    expect(page).not.toContain("At the current pace");
  });

  test("the page says the months are no forecast, and an airline's own date stays credited", () => {
    expect(page).toContain("that pace carried forward 35% faster and 35% slower");
    expect(page).toContain("The months are not a forecast");
    // The label is explained wherever it can be met.
    expect(page).toContain("&quot;Too close to call&quot; means");
    for (const t of rolloutTargets("UA")) expect(page).toContain(t.source.url);
    // A date still ahead is "Due"; one whose day is over is "Was due", with
    // our count for that day in place of a verdict. This database stored no
    // day's count, so the figure is a read-back and is said as one.
    for (const t of rolloutTargets("UA")) {
      const row = rows.find((r) => r.includes(formatFactDate(t.deadline)));
      if (deadlinePassed(t.deadline, clock)) {
        expect(row).toStartWith(
          `Was due ${formatFactDate(t.deadline)} · we stored no count for that day; read back from today's list by listing date, it comes to `
        );
        expect(row).not.toContain("stood at");
      } else {
        expect(row).toStartWith(`Due ${formatFactDate(t.deadline)} · `);
      }
    }
  });

  test("the page opens with the traveller's question, United's target and our month", () => {
    const h1 = page.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1];
    expect(h1).toBe("When will United have free Wi-Fi on every plane?");
    const dek = page.match(/<\/h1>\s*<p[^>]*>([\s\S]*?)<\/p>/)?.[1].replace(/<[^>]+>/g, "") ?? "";
    const whole = rolloutTargets("UA").find((t) => t.fractionOfTracked === 1);
    const over = deadlinePassed(whole?.deadline ?? "", clock);
    expect(dek).toStartWith(
      `United ${over ? "said its whole fleet would" : "says its whole fleet will"} have Starlink Wi-Fi, free for MileagePlus members, by the end of 2027 (stated `
    );
    if (over) {
      expect(dek).toMatch(
        /\); we stored no count for Dec 31, 2027; read back from today's list by listing date, it comes to [\d,]+, /
      );
    } else expect(dek).not.toContain("read back");
    expect(dek).not.toContain("stood at");
    expect(dek).toContain(whole?.source.title ?? "no whole-fleet target");
    expect(page).toContain(`href="${whole?.source.url}"`);
    // Our months are the same the target's row gives, said the same way.
    const row = rows.find((r) => r.includes("ue Dec 31, 2027"));
    const ours = row?.split(" · ").find((x) => x.startsWith("reached "));
    expect(ours).toMatch(/^reached (in|between) [A-Z][a-z]{2} \d{4}.* if installs run /);
    expect(dek).toEndWith(`; our count reaches the whole fleet ${ours?.replace(/^reached /, "")}.`);
  });

  test("the fleet page's link promises no more than the page gives", () => {
    const link = fleet.match(/<a href="\/install-rate" class="text-accent[^>]*>([^<]*)<\/a>/)?.[1];
    expect(link).toBeDefined();
    expect(link).toContain("against stated targets");
    expect(link).not.toMatch(/project|finish|forecast/i);
  });
});
