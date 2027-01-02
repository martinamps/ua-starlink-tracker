import {
  type LikelyShopExit,
  type ShopExitTimeline,
  likelyShopExitDays,
  shopExitRecordTotal,
  shopExitRecordsPhrase,
  shopExitTimelineDays,
} from "../database/shop-exit";
import { SHOP_EXIT_RECORD } from "../database/sql/equipped";
import { stationPhrase } from "../utils/mod-stations";
import { monthDay, shortDate } from "./ui/format";

/**
 * A plane counted on its shop exit, as three dated facts: the ferry out of
 * the fit line, the day we counted it, and the day our own check of the
 * airline's site first read Starlink on it: what we know, not the day the
 * site first showed it, since our checks of a plane can be days apart. Every
 * day is the fit line's own. Plain dates, so a reader can set them beside
 * anyone else's.
 */
export function ShopExitTimelineLine({
  timeline,
  site = "united.com",
  nowSec,
}: { timeline: ShopExitTimeline; site?: string; nowSec?: number }) {
  const d = shopExitTimelineDays(timeline, nowSec);
  const { exit } = timeline;
  return (
    <span>
      {d.departed ? "Left the fit line" : "Due out of the fit line"}{" "}
      <span className="text-secondary">{stationPhrase(exit.station)}</span>
      {exit.flight ? (
        <>
          {" "}
          on <span className="font-mono text-secondary">{exit.flight}</span>
        </>
      ) : null}
      , {monthDay(d.left)} · Counted {monthDay(d.counted)} ·{" "}
      {d.confirmed
        ? `Our check of ${site} first read Starlink ${monthDay(d.confirmed)}`
        : `Our checks of ${site} have not read Starlink yet`}
    </span>
  );
}

/** The heading both likely lists carry: "likely", and plainly not counted. */
export const LIKELY_TITLE = "Likely Starlink, not counted yet";

export { LIKELY_ID } from "../client/view-count";

/**
 * A plane seen leaving a fit line that no list names: the ferry, that it is
 * not in our count, our first Starlink read since if there is one, and the
 * last day it is shown. Every day is the fit line's own.
 */
export function LikelyShopExitLine({
  likely,
  site = "united.com",
  nowSec,
}: { likely: LikelyShopExit; site?: string; nowSec?: number }) {
  const d = likelyShopExitDays(likely, nowSec);
  const { exit } = likely;
  return (
    <span>
      {d.departed ? "Left the fit line" : "Due out of the fit line"}{" "}
      <span className="text-secondary">{stationPhrase(exit.station)}</span>
      {exit.flight ? (
        <>
          {" "}
          on <span className="font-mono text-secondary">{exit.flight}</span>
        </>
      ) : null}
      , {monthDay(d.left)} · Not in our count
      {d.readStarlink ? ` · Our check of ${site} read Starlink ${monthDay(d.readStarlink)}` : ""} ·
      Shown until {monthDay(d.shownUntil)}
      {d.atLatest ? " at the latest" : ""}
    </span>
  );
}

/**
 * What the likely list is and is not, under it on both pages: seen in our own
 * flight data, named by no list, in no count or answer, how it leaves, and
 * how the planes before it turned out. That record gives its days and why it
 * ends, so it stays true beside a later plane's correction.
 */
export function LikelyShopExitNote({ site = "united.com" }: { site?: string }) {
  const { starlink, of } = shopExitRecordTotal();
  return (
    <p className="text-xs text-muted mt-2 text-pretty">
      Our flight data saw each of these leave a Starlink installation line on a ferry flight, and no
      list names it with Starlink yet: not the community fleet sheet, not our count. They are likely
      Starlink, not confirmed, and none is in our count, the tail list or any flight answer. A plane
      leaves this list once a list names it, or five days after its ferry, not counting the time
      when neither that sheet nor {site} can be read. If a list names it and then takes it back, it
      stays off unless it leaves a fit line again. The airline's site often shows the old Wi-Fi for
      a few days after a fit, so a check of ours that reads it then does not take a plane off. How
      earlier planes turned out: from {monthDay(SHOP_EXIT_RECORD.from)} to{" "}
      {shortDate(SHOP_EXIT_RECORD.to)}, we saw {of} planes that the community sheet also listed
      leave these lines while {site} still showed their old Wi-Fi. Our later checks read Starlink on{" "}
      {starlink} of them ({shopExitRecordsPhrase()}). Then {site} stopped answering our checks,
      before we had read Starlink on the other {of - starlink}. Later planes are not in these
      figures. Dates are the fit line's local day.
    </p>
  );
}
