import type { CSSProperties } from "react";
import {
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  REPLAY_PATH,
  litThrough,
  replayDate,
  spanDays,
} from "../../client/hangar-replay";
import { isStarlinkProvider } from "../../database/sql/equipped";
import type { FleetFamily } from "../../types";
import { scriptSafeJson } from "../faq";
import { buttonClass } from "../layout";
import { fmt, shortDate } from "../ui/format";

const DAY_SEC = 86_400;
const isoDay = (day: number) => new Date(day * DAY_SEC * 1000).toISOString().slice(0, 10);

/**
 * The replay's days for the hangar's lit squares: each equipped tail on the
 * day it joined the list, from the first such day to today. A tail with no listing
 * day lights on the last frame, so the replay never states a day it doesn't
 * have and still ends on the hangar's own count. A listing day after today
 * is today's. Null with fewer than two lit squares or no span to play.
 *
 * `importDays` are the days /install-rate draws as a data import
 * (excludeMassWriteDays, then lateListingDays): one load of aircraft fitted
 * over the months before. The replay marks them rather than playing one as a
 * day's installs, so both pages agree on what an import day is.
 */
export function hangarReplay(
  families: readonly FleetFamily[],
  listed: ReadonlyMap<string, number | null>,
  nowSec: number,
  importDays: readonly string[] = []
): HangarReplayData | null {
  const lit = families
    .filter((f) => !f.outsideProgramme)
    .flatMap((f) => f.tails)
    .filter((t) => isStarlinkProvider(t.provider));
  if (lit.length < 2) return null;
  const today = Math.floor(nowSec / DAY_SEC);
  const dayOf = new Map<string, number | null>();
  for (const t of lit) {
    const at = listed.get(t.tail);
    dayOf.set(t.tail, typeof at === "number" ? Math.min(Math.floor(at / DAY_SEC), today) : null);
  }
  const dated = [...dayOf.values()].filter((d): d is number => d !== null);
  if (dated.length === 0) return null;
  const first = Math.min(...dated);
  if (first >= today) return null;
  const byDay = new Map<number, string[]>();
  let undated = 0;
  for (const [tail, d] of dayOf) {
    if (d === null) undated++;
    const offset = (d ?? today) - first;
    byDay.set(offset, [...(byDay.get(offset) ?? []), tail]);
  }
  const imports = importDays
    .map((iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 1000 / DAY_SEC) - first)
    .filter((d) => d >= 0 && d < today - first && byDay.has(d))
    .sort((a, b) => a - b)
    .map((d) => [d, byDay.get(d)?.length ?? 0] as [number, number]);
  return {
    from: isoDay(first),
    to: isoDay(today),
    days: [...byDay]
      .sort(([a], [b]) => a - b)
      .map(([d, tails]) => [d, tails.sort().join(" ")] as [number, string]),
    undated,
    imports,
  };
}

/** The year a shared replay plays, and its two counts. */
export interface ReplayYear {
  year: number;
  /** The frame the replay's address opens on: what the year began with, or
   * the first frame where the replay starts later. Days after `from`. */
  cue: number;
  /** The frame the year's count is read on: today, or Dec 31 once the year
   * has ended. Days after `from`. */
  end: number;
  /** Aircraft lit on the cue's frame and on the end's: the bar's own counts. */
  atCue: number;
  atEnd: number;
  /** Data imports from the cue to the end, as data.imports. */
  imports: HangarReplayData["imports"];
  /** Aircraft with no listing day counted on the end's frame. */
  undated: number;
}

/**
 * The year a link to the replay is about: this year, except in January, when
 * it is the year just ended (year-end posts run then, and a year of nine days
 * says nothing). Its counts are the replay's own frames, so the link preview
 * and the bar a visitor lands on say the same numbers. Null with nothing to
 * play between the two frames.
 *
 * A year begins with what the year before closed with, so after one of
 * `closedYears` (those whose close is stored) it opens on that Dec 31: planes
 * that join on Jan 1 are the new year's. Otherwise it opens on Jan 1, the day
 * the list that 2026 begins with was saved.
 */
export function replayYear(
  data: HangarReplayData,
  closedYears: readonly number[] = []
): ReplayYear | null {
  const today = new Date(`${data.to}T00:00:00Z`);
  const year = today.getUTCFullYear() - (today.getUTCMonth() === 0 ? 1 : 0);
  const last = spanDays(data.from, data.to);
  const opens = closedYears.includes(year - 1) ? `${year - 1}-12-31` : `${year}-01-01`;
  const cue = Math.max(0, spanDays(data.from, opens));
  const end = Math.min(last, spanDays(data.from, `${year}-12-31`));
  if (!(cue < end)) return null;
  const dayAt = data.days.flatMap(([d, tails]) => tails.split(" ").map(() => d));
  return {
    year,
    cue,
    end,
    atCue: litThrough(dayAt, cue),
    atEnd: litThrough(dayAt, end),
    imports: data.imports.filter(([d]) => d >= cue && d <= end),
    undated: end === last ? data.undated : 0,
  };
}

/** "a data import on Dec 3, 2025 added 121 aircraft at once", each import
 * the replay marks, joined; "" with none. */
export function importClause(
  data: HangarReplayData,
  imports: HangarReplayData["imports"] = data.imports
): string {
  return imports
    .map(
      ([d, n]) =>
        `a data import on ${shortDate(Date.parse(`${data.from}T00:00:00Z`) / 1000 + d * DAY_SEC)} added ${fmt(n)} aircraft at once`
    )
    .join(", and ");
}

/**
 * Play, the date and the running count, kept in view at the top of the screen
 * while the squares scroll past it, with a slider under them for any day; then
 * one line on what the dates are, which scrolls away. Two siblings, not one
 * box: a sticky bar sticks only inside its parent, which here is the whole
 * hangar. Drawn hidden: client/hangar-replay.ts shows both.
 */
export function HangarReplayControl({ data }: { data: HangarReplayData }) {
  const last = spanDays(data.from, data.to);
  const total = data.days.reduce((n, [, tails]) => n + tails.split(" ").length, 0);
  const imports = importClause(data);
  const one = data.imports.length === 1;
  return (
    <>
      <div
        className="js-replay hangar-replay @container sticky top-0 z-10 py-2 md:max-w-3xl"
        hidden
      >
        {/* Where large text leaves under 16rem across, Play and Done keep the
            first line and the count takes its own under them, rather than
            all three squeezing past the screen's edge. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            className={`js-replay-play ${buttonClass("primary", "sm")} min-h-11 min-w-28 whitespace-nowrap @max-[16rem]:min-w-0`}
          >
            <span aria-hidden="true" className="js-replay-glyph mr-2 inline-block w-4 text-center">
              ▶
            </span>
            <span className="js-replay-label">Play</span>{" "}
            <span className="sr-only">the rollout, aircraft by aircraft</span>
          </button>{" "}
          <p
            className="min-w-0 flex-1 leading-tight @max-[16rem]:order-last @max-[16rem]:basis-full"
            aria-hidden="true"
          >
            <span className="js-replay-count font-display text-2xl text-accent tabular-nums">
              {fmt(total)}
            </span>{" "}
            <span className="js-replay-noun text-sm text-secondary">with Starlink</span>{" "}
            <span className="js-replay-date block truncate text-xs text-muted tabular-nums">
              Today
            </span>{" "}
            <span className="js-replay-import hangar-replay-import text-xs text-secondary" hidden />
          </p>{" "}
          <button
            type="button"
            className="js-replay-done ml-auto min-h-11 shrink-0 px-2 text-sm text-accent hover:underline"
            hidden
          >
            Done
          </button>
        </div>{" "}
        <div className="relative">
          <input
            type="range"
            className="js-replay-scrub hangar-replay-scrub block w-full"
            min={0}
            max={last}
            step={1}
            defaultValue={last}
            aria-label="Day of the rollout"
          />
          {/* Each import day, marked on the track as /install-rate draws its
              step: dashed, apart from the line. */}
          {data.imports.map(([d]) => (
            <span
              key={d}
              aria-hidden="true"
              className="hangar-replay-mark"
              style={{ "--at": d / last } as CSSProperties}
            />
          ))}
        </div>
        <span className="js-replay-status sr-only" aria-live="polite" />
        <script
          type="application/json"
          id={HANGAR_REPLAY_DATA_ID}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
          dangerouslySetInnerHTML={{ __html: scriptSafeJson(data) }}
        />
      </div>{" "}
      <p className="js-replay-note mb-4 text-xs text-muted" hidden>
        From {shortDate(data.from)} to today. Each aircraft lights on the day it joined our list
        {data.undated > 0 ? `; ${fmt(data.undated)} with no listing date light last` : ""}. Aircraft
        no longer in our count are not drawn.
        {data.stop !== undefined &&
          ` Play ends on ${replayDate(data.from, data.stop)}, the year's last day; the slider goes on to today.`}
        {imports && (
          <>
            {" "}
            Not every listing is an install: {imports}. Those aircraft were fitted over the months
            before, on days we don't have, so the counts before {one ? "it" : "each"} are too low.
            The dashed mark on the slider is {one ? "that day" : "each such day"}.
          </>
        )}{" "}
        <a href={REPLAY_PATH} className="text-accent hover:underline">
          Link to this replay
        </a>
      </p>
    </>
  );
}
