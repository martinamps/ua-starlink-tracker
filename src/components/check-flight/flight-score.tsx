import type { StoredPrecisionScore } from "../../database/precision-store";
import { LINK } from "../layout";
import { fmt, pctTenths, shortDate } from "../ui/format";

/** Where the line's link lands: the methodology page's passage on the score. */
export const FLIGHT_SCORE_ANCHOR = "flight-score";
export const FLIGHT_SCORE_LINE_ID = "flight-score-line";

/** The hourly score is written by the sheet scrape; a row older than two days
 * means that job stopped, and the page stops quoting it. The same bound holds
 * for the window's end (the newest error-free check): a job that still runs
 * over checks that stopped coming in would otherwise call old checks "recent". */
export const FLIGHT_SCORE_MAX_AGE_SEC = 48 * 3600;
/** Below this many checks on either side, a tenth of a percent is noise. */
export const FLIGHT_SCORE_MIN_CHECKS = 1000;

export interface FlightScoreFigures {
  yes: { n: number; right: number };
  no: { n: number; right: number };
  windowDays: number;
  /** Unix seconds: the newest check the window scores. */
  windowEnd: number;
}

/**
 * The stored flight-level score as the page may quote it, or null: no row, a
 * stale row, a window that ended over two days ago, or too few checks on
 * either side. Read at every render (one keyed meta read), so the figures, n
 * and date are always the stored ones.
 */
export function flightScoreFigures(
  score: StoredPrecisionScore | null,
  nowSec: number
): FlightScoreFigures | null {
  if (!score) return null;
  if (nowSec - score.computedAt > FLIGHT_SCORE_MAX_AGE_SEC) return null;
  if (nowSec - score.windowEnd > FLIGHT_SCORE_MAX_AGE_SEC) return null;
  const { yes, no } = score.flight;
  if (yes.n < FLIGHT_SCORE_MIN_CHECKS || no.n < FLIGHT_SCORE_MIN_CHECKS) return null;
  return {
    yes: { n: yes.n, right: yes.right },
    no: { n: no.n, right: no.right },
    windowDays: score.windowDays,
    windowEnd: score.windowEnd,
  };
}

/**
 * The score in the words of the five-day report (United only). "Expected" and
 * "United showed", never "we said" or "you got": the call is our earlier
 * reading of the plane on United's site, the outcome United's site again.
 */
export function flightScoreText(f: FlightScoreFigures): string {
  return `Checked against United's site: of ${fmt(f.yes.n)} recent checks where we expected a Starlink plane on a United flight, United showed one on ${pctTenths(f.yes.right, f.yes.n)}. Of ${fmt(f.no.n)} where we expected none, United showed none on ${pctTenths(f.no.right, f.no.n)}. ${fmt(f.windowDays)} days to ${shortDate(f.windowEnd)}.`;
}

export function FlightScoreLine({
  figures,
  withLink = true,
  className = "mt-3 text-sm text-muted text-pretty",
}: {
  figures: FlightScoreFigures;
  withLink?: boolean;
  className?: string;
}) {
  return (
    <p id={withLink ? FLIGHT_SCORE_LINE_ID : undefined} className={className}>
      {flightScoreText(figures)}
      {withLink && (
        <>
          {" "}
          <a href={`/methodology#${FLIGHT_SCORE_ANCHOR}`} className={LINK}>
            How we measure this
          </a>
        </>
      )}
    </p>
  );
}
