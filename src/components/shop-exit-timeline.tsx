import { type ShopExitTimeline, shopExitTimelineDays } from "../database/shop-exit";
import { stationPhrase } from "../utils/mod-stations";
import { monthDay } from "./ui/format";

/**
 * A plane counted on its shop exit, as three dated facts: the ferry out of
 * the fit line, the day we counted it, and the day our checks of the
 * airline's site first read Starlink on it. Every day is the fit line's own.
 * Plain dates, so a reader can set them beside anyone else's.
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
      , {monthDay(d.left)} · Counted {monthDay(d.counted)} · {site}{" "}
      {d.confirmed ? `first showed Starlink ${monthDay(d.confirmed)}` : "not showing Starlink yet"}
    </span>
  );
}
