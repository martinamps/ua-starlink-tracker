/**
 * What a flight number's odds rest on, where "recent flights" would be untrue:
 * none of the flights behind them is recent, or an operator without Starlink
 * alone flies the number. One sentence for the page, the calendar entry, the
 * assistants' tools and the check endpoints.
 */

import type { AirlineConfig } from "../airlines/registry";
import { fmt, longMonth, monthDay } from "../components/ui/format";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { type Prediction, newestDraw, outsideType } from "../scripts/starlink-predictor";
import { unseenFlight } from "../server/unseen-flight";
import { article } from "../utils/grammar";

/** Below this, odds from old flights are no firm figure: of the quiet numbers
 * replayed from August to October 2026 that stood at 0% and flew again, 37% of
 * other operators' had Starlink. */
const NO_FIRM_NO = 0.02;

/** Null where the flights behind the odds are recent, or there are none, and at
 * an airline whose odds are no flight's own. */
export function oddsRest(
  cfg: AirlineConfig,
  reader: ScopedReader,
  pred: Prediction,
  now = unixNow()
): string | null {
  if (!cfg.flightHistoryModel) return null;
  const { flight_number: fn, n_observations: n } = pred;
  // Odds above zero rest on another plane than theirs.
  const outside = pred.probability === 0 ? outsideType(reader, fn) : null;
  if (outside?.operator && n === 0) {
    const { name, month } = outside.operator;
    return `US flight records to ${longMonth(`${month}-01`)} show only ${name} on ${fn}. It flies ${outside.family}s, and none of them has Starlink.`;
  }
  if (n === 0 || pred.n_planned) return null;
  if (outside && !outside.operator) {
    return `${n === 1 ? `The one ${fn} flight` : `Each of the ${fmt(n)} ${fn} flights`} behind these odds was on ${article(outside.family)} ${outside.family}, and none of those has Starlink.`;
  }
  if (pred.n_recent_observations > 0) return null;

  // Null too where a schedule still has the number: the page can't say it is gone.
  const unseen = unseenFlight(cfg, reader, fn, now);
  const last = unseen && Math.max(unseen.lastSeen ?? 0, newestDraw(reader, fn) ?? 0);
  if (!last) return "The flights behind these odds are more than a month old.";
  const day = monthDay(last, now);
  return pred.probability < NO_FIRM_NO
    ? `We last saw ${fn} on ${day}. The odds rest on its flights until then, and another plane may fly it now.`
    : `We haven't seen ${fn} since ${day}, and it may no longer fly. The odds rest on its flights until then.`;
}
