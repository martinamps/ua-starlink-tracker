import type { FleetPulse } from "../../types";
import { IN_THE_AIR_ID, QuietSchedule, inAirNow } from "../fleet/in-the-air";
import { LINK, StatInline } from "../layout";

/** What the homepage line reads: /fleet's own pulse, when the schedule under
 * it was last written, and the request's clock second. */
export interface HomeInAirData {
  pulse: Pick<FleetPulse, "until" | "sparkline" | "legs">;
  /** The newest schedule write, epoch seconds; null while none is held. */
  scheduleAt: number | null;
  /** The second the line counts at; /fleet counts at its own request's. */
  now: number;
}

/**
 * One line under the homepage header: how many Starlink planes the stored
 * schedule has in the air now, linked to /fleet's map and board of them. The
 * count is /fleet's own (`inAirNow` over the same memoised legs, at the
 * request's second), so the two pages agree at the same moment. It says it
 * goes by schedule; with the schedule gone quiet it gives no count; with no
 * flight data at all it is not drawn.
 */
export function HomeInAir({ data }: { data: HomeInAirData }) {
  const { pulse, scheduleAt, now } = data;
  if (scheduleAt === null || (pulse.sparkline.length === 0 && pulse.legs.length === 0)) {
    return null;
  }
  const href = `/fleet#${IN_THE_AIR_ID}`;
  const box = "mt-2 text-sm text-secondary text-pretty";

  const { n, quiet } = inAirNow(pulse, scheduleAt, now);
  if (quiet) {
    return (
      <>
        {" "}
        <p id="home-in-air" className={box}>
          <QuietSchedule scheduleAt={scheduleAt} />
        </p>
      </>
    );
  }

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
