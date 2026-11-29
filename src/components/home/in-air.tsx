import type { FleetPulse } from "../../types";
import { IN_THE_AIR_ID } from "../fleet/in-the-air";
import { LINK, StatInline } from "../layout";
import { utcDayTime } from "../ui/format";

/**
 * Past this since the newest schedule write, the updater has stopped: it
 * writes a plane every few seconds, so the stored legs only run out and a
 * count read from them falls toward zero while nothing flies less.
 */
export const IN_AIR_SCHEDULE_STALE_SEC = 3 * 3600;

/** What the homepage line reads: /fleet's own pulse, and when the schedule
 * under it was last written. */
export interface HomeInAirData {
  pulse: Pick<FleetPulse, "now" | "asOf" | "sparkline" | "legs">;
  /** The newest schedule write, epoch seconds; null while none is held. */
  scheduleAt: number | null;
}

/**
 * One line under the homepage header: how many Starlink planes the stored
 * schedule has in the air now, linked to /fleet's map and board of them. The
 * number is /fleet's own (`FleetPulse.now`), never counted again here. It
 * says it goes by schedule; with the schedule gone quiet it gives no count;
 * with no flight data at all it is not drawn.
 */
export function HomeInAir({ data }: { data: HomeInAirData }) {
  const { pulse, scheduleAt } = data;
  if (scheduleAt === null || (pulse.sparkline.length === 0 && pulse.legs.length === 0)) {
    return null;
  }
  const href = `/fleet#${IN_THE_AIR_ID}`;
  const box = "mt-2 text-sm text-secondary text-pretty";

  if (pulse.asOf - scheduleAt > IN_AIR_SCHEDULE_STALE_SEC) {
    return (
      <>
        {" "}
        <p id="home-in-air" className={box}>
          Flight schedules were last refreshed {utcDayTime(scheduleAt)}, so there is no count of
          Starlink planes in the air right now.
        </p>
      </>
    );
  }

  const n = pulse.now;
  // The space parts the line from the strip above, and only when the line is drawn.
  return (
    <>
      {" "}
      <p id="home-in-air" className={box}>
        {n > 0 && <span className="status-dot animate-pulse-glow mr-2 inline-block align-middle" />}
        {n === 0 ? (
          "No Starlink planes in the air right now, by their schedules."
        ) : (
          <>
            <StatInline n={n} /> Starlink {n === 1 ? "plane" : "planes"} in the air now, by their
            schedules.
          </>
        )}{" "}
        <a href={href} className={`${LINK} whitespace-nowrap`}>
          {n === 0 ? "See the fleet" : "See where"} →
        </a>
      </p>
    </>
  );
}
