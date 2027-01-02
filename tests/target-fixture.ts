/**
 * A made-up United list for tests of stated targets at set clocks: United's
 * real targets (targets.ts) over listings that hold 750 on 4 Dec 2026, about
 * 61 a month. Every clock is given, none is read.
 *
 * The count is stored each day from 5 Dec 2026 (storedDays). Two aircraft
 * listed by 28 Dec were held out of the count until 5 Jan 2027, so the count
 * stored on 31 Dec is 802 while a read-back from a later list gives 804: a
 * test that states 804 as where the count "stood" is reading the wrong one.
 */
import { afterAll, beforeAll } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { ROLLOUT_TIMELINES, type TimelineMilestone } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import InstallRatePage, { type AirlineInstallRate } from "../src/components/install-rate-page";
import { DAY_CLOSE_WINDOW_SEC, type DayCount } from "../src/utils/day-counts";
import { type DailyInstalls, computeInstallRate } from "../src/utils/install-rate";

const DAY = 86_400_000;

const unitedMilestones = ROLLOUT_TIMELINES.UA?.milestones ?? [];

/**
 * For a file that tests our own wording of a passed target: United's figure
 * for the day, entered on the timeline, is taken out while the file's tests
 * run. The day United gives it, entering it would otherwise fail every such
 * test though no wording is wrong. What the pages say with it is
 * own-result.test.ts's.
 */
export function beforeUnitedAnswers(): void {
  const entered = unitedMilestones.slice();
  beforeAll(() => {
    unitedMilestones.splice(0, Number.POSITIVE_INFINITY, ...entered.filter((m) => !m.figureFor));
  });
  afterAll(() => {
    unitedMilestones.splice(0, Number.POSITIVE_INFINITY, ...entered);
  });
}

/** Enters a made-up figure of United's for the end of 2026 as the real one is
 * entered, one fact on its timeline, in place of any real one. Returns what
 * takes it out again. */
export function enterUnitedFigure(
  words = "more than 850 aircraft",
  date = "2027-01-19"
): () => void {
  const entered = unitedMilestones.slice();
  const fact: TimelineMilestone = {
    date,
    title: "Year-end count (test)",
    fact: `United said it had ${words} with Starlink at the end of 2026 (test).`,
    source: { label: "United's test release", url: "https://example.com/test", published: date },
    figureFor: { target: "More than 880 aircraft equipped", words },
  };
  unitedMilestones.splice(
    0,
    Number.POSITIVE_INFINITY,
    ...entered.filter((m) => !m.figureFor),
    fact
  );
  return () => {
    unitedMilestones.splice(0, Number.POSITIVE_INFINITY, ...entered);
  };
}

/** A drawn fragment as its words. */
export const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
export const at = (iso: string) => Date.parse(iso);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Listings a day from 1 Mar 2026 through the clock's own day: `perDay` to the
 * end of 2026, `after` from 2027 on. */
export function listings(nowMs: number, perDay = 2, after = perDay): DailyInstalls[] {
  const out: DailyInstalls[] = [];
  for (let ms = at("2026-03-01T00:00:00Z"); ms <= nowMs; ms += DAY) {
    out.push({ day: dayOf(ms), installs: dayOf(ms) < "2027-01-01" ? perDay : after });
  }
  return out;
}

/** Aircraft on the list before the first listing day of `listings`. */
export const SEEDED = 192;
export const STORED_FROM = "2026-12-05";
/** Listed by `from`, counted only after `to`. */
export const HELD = { from: "2026-12-28", to: "2027-01-04", aircraft: 2 };

/** A row written `secBefore` seconds before the end of its day, UTC. */
export function closingRow(day: string, equipped: number, secBefore = 120): DayCount {
  return { day, equipped, recordedAt: at(`${day}T00:00:00Z`) / 1000 + 86_400 - secBefore };
}
/** A row written too early in its day to stand for the day's end. */
export const afternoonRow = (day: string, equipped: number) =>
  closingRow(day, equipped, DAY_CLOSE_WINDOW_SEC + 3600);

/** The count as stored at the end of each day from STORED_FROM to the day
 * before the clock's: the list by listing date, less the aircraft held. */
export function storedDays(nowMs: number, daily: DailyInstalls[]): DayCount[] {
  const today = dayOf(nowMs);
  const rows: DayCount[] = [];
  let listed = SEEDED;
  for (const d of daily) {
    listed += d.installs;
    if (d.day < STORED_FROM || d.day >= today) continue;
    const held = d.day >= HELD.from && d.day <= HELD.to ? HELD.aircraft : 0;
    rows.push(closingRow(d.day, listed - held));
  }
  return rows;
}

/** United's own targets over a made-up list that holds 750 on 4 Dec 2026.
 * `stored: false` is a site that stored no day's count. */
export function unitedAt(nowMs: number, after = 2, opts: { stored?: boolean } = {}) {
  const daily = listings(nowMs, 2, after);
  const equipped = SEEDED + daily.reduce((n, d) => n + d.installs, 0);
  return computeInstallRate({
    daily,
    equipped,
    total: 1639,
    targets: rolloutTargets("UA", nowMs),
    dayCounts: opts.stored === false ? [] : storedDays(nowMs, daily),
    nowMs,
  });
}

/** The pace page as its words. The chart's spoken summary is an attribute, so
 * it is not among them: unitedHtml has it. */
export const unitedPage = (...args: Parameters<typeof unitedHtml>): string =>
  plain(unitedHtml(...args));

export function unitedHtml(nowMs: number, after = 2, opts: { stored?: boolean } = {}): string {
  const united: AirlineInstallRate = {
    code: "UA",
    name: "United Airlines",
    shortName: "United",
    accentColor: "#0b5",
    statusLabel: "Rolling out",
    phaseNote: "",
    asOfDate: new Date(nowMs).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    }),
    noun: "United Airlines aircraft",
    stats: unitedAt(nowMs, after, opts),
  };
  return renderToStaticMarkup(
    React.createElement(InstallRatePage, { site: SITES.united, airlines: [united] })
  );
}

export const CLOCKS = {
  dec4: at("2026-12-04T12:00:00Z"),
  dec28: at("2026-12-28T12:00:00Z"),
  dec31am: at("2026-12-31T06:00:00Z"),
  dec31late: at("2026-12-31T23:30:00Z"),
  jan1: at("2027-01-01T00:30:00Z"),
  feb1: at("2027-02-01T12:00:00Z"),
  y2028: at("2028-01-01T12:00:00Z"),
};
