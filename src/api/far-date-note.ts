/**
 * The sentence under a United flight's odds for a date months ahead.
 *
 * A dated figure counts the installs of its first PROJECTION_HORIZON_DAYS and
 * none after. Priced on every domestic mainline flight of the days around 45,
 * 60 and 90 ahead, asked from July to mid-September 2026, it read 4, 7 and 13
 * points low. Counting more weeks closed much of that gap, and raised the high
 * figures most: 60 days ahead, flights it showed at 60% or more flew with
 * Starlink 7 to 10 points less often. A number's planes change over the months.
 * So the figure stays, and the page says what it leaves out.
 */

import type { AirlineConfig } from "../airlines/registry";
import type { ScopedReader } from "../database/reader";
import { PROJECTION_HORIZON_DAYS } from "../outlook/odds-ahead";
import { PROJECTION_WINDOW_DAYS } from "../outlook/pace";
import { projectsOnDate } from "../scripts/starlink-predictor";
import type { AnsweredVerdict, LegResolution } from "./check-flight-core";

/** From here on the figure read 5 points low or more. */
export const LATER_INSTALLS_FROM_DAYS = 60;

/** Not said from this figure up: flights shown so high flew with Starlink no
 * more often than shown. */
const LATER_INSTALLS_BELOW = 0.6;

export const laterInstallsNote = (airline: string): string =>
  `${airline} is still adding Starlink, and these odds only look ${PROJECTION_HORIZON_DAYS / 7} weeks ahead. They may be higher by the time you fly.`;

/** The sentence where it is due, while installs go on. */
export function withLaterInstalls(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: AnsweredVerdict & { leg?: LegResolution }
): { laterInstalls?: string } {
  if (verdict.kind !== "prediction" || verdict.window.daysOut < LATER_INSTALLS_FROM_DAYS) return {};
  // Odds from the number's other routes ran high on this one, not low.
  if (verdict.leg?.offRoute) return {};
  const { flight_number, n_observations, probability } = verdict.pred;
  // A number with no flights is priced on the fleet, and counts no install ahead.
  if (n_observations === 0 || probability >= LATER_INSTALLS_BELOW) return {};
  if (!projectsOnDate(reader.scope, flight_number)) return {};
  const pace = reader.getRolloutOutlook()?.fleet.pace;
  if (!pace?.find((w) => w.days === PROJECTION_WINDOW_DAYS)?.installs) return {};
  return { laterInstalls: laterInstallsNote(cfg.shortName) };
}
