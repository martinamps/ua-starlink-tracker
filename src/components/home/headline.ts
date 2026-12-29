import { type AirlineConfig, verifierReadsWifi } from "../../airlines/registry";
import type { AirlineChartCount } from "../../database/roster";
import type { FleetStats } from "../../types";
import { denominatorIsPublishable } from "../../utils/share-cards";
import { fmt, pct } from "../ui/format";

export interface HomeHeadline {
  /** "United Starlink Tracker" — also the site's brand title and WebSite.name. */
  name: string;
  /** "617 of 1,674" */
  count: string;
  /** "37%" */
  share: string;
  /** "Alaska" where the count is the airline's own chart figure, said beside
   * it ("per Alaska"); absent where it is this site's own count. */
  owner?: string;
}

/**
 * The airline homepage's one headline. The <title>, the H1 and WebPage.name
 * all read from it: Google replaced a counted <title> with the number-free H1
 * while the two disagreed. Null when the ratio isn't publishable.
 *
 * This site's own count of named tails, unless the airline's chart counts
 * more (leadCount): then the chart's figure, with its owner. The
 * description under it leads with the same figure, owner and date, so a
 * search result never shows two counts that read as two trackers (Alaska's
 * title once said 147 of 390 over a description saying 171 of 379).
 */
export function homeHeadline(
  cfg: AirlineConfig,
  n: number,
  total: number,
  chart?: AirlineChartCount | null
): HomeHeadline | null {
  const name = `${cfg.shortName} Starlink Tracker`;
  if (chart && chart.total > 0 && chart.connected <= chart.total) {
    return {
      name,
      count: `${fmt(chart.connected)} of ${fmt(chart.total)}`,
      share: pct(chart.connected, chart.total),
      owner: cfg.shortName,
    };
  }
  if (!denominatorIsPublishable(n, total, cfg.rollout.rosterIsProgramScope)) return null;
  return {
    name,
    count: `${fmt(n)} of ${fmt(total)}`,
    // pct(), not Math.round: the hero and /fleet floor shares, and the title
    // must never state a higher share than the page under it.
    share: pct(n, total),
  };
}

/**
 * What United's homepage title offers, in place of homeHeadline()'s ratio: the
 * <title>, the H1 and WebPage.name are these same words, for the reason given
 * there. The count is the whole one the page leads with, probable planes
 * included, as countSplit() says under it; the ratio is in the sentence below.
 * Left out when no plane is counted: "0 Planes" would be a missing count, not
 * an answer. Null for every other airline.
 */
export function homeOffer(cfg: AirlineConfig, n: number): { name: string; line: string } | null {
  if (cfg.code !== "UA") return null;
  return {
    name: `${cfg.shortName} Starlink Tracker`,
    line: `Any Flight, Any Date${n > 0 ? ` · ${fmt(n)} Planes` : ""}`,
  };
}

/**
 * What the count is made of, where our own checks could verify every plane in
 * it: "798 confirmed on united.com, 5 probable". Null for an airline whose site
 * shows no Wi-Fi, and where every plane counted is verified.
 */
export function countSplit(
  cfg: AirlineConfig,
  fleetStats: FleetStats | null | undefined
): string | null {
  if (!fleetStats || !verifierReadsWifi(cfg)) return null;
  const { express, mainline } = fleetStats;
  const probable = express.unverified + mainline.unverified;
  if (probable <= 0) return null;
  const verified = express.starlink + mainline.starlink - probable;
  return `${fmt(verified)} confirmed on ${cfg.verifySite}, ${fmt(probable)} probable`;
}
