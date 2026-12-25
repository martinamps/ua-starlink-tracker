/**
 * What a flight page says of readings that showed the aircraft and never its
 * Wi-Fi (FlightFacts.aircraftSite). "7 of 7 Wi-Fi checks" was wrong twice
 * there: nothing read the Wi-Fi, and a plane of a type still being fitted is
 * left out of both numbers, so the first always looked like all of them. Each
 * kind of aircraft is counted on its own instead, never as a share. It never
 * says that a type "always" has Starlink: a new delivery can end that.
 */
import { fmt, shortDate } from "../ui/format";
import type { FlightFacts } from "./types";

const WITH = "an aircraft with Starlink";
const WITHOUT = "an aircraft without Starlink";

type Counts = Pick<FlightFacts, "observedStarlink" | "observedTotal">;

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${fmt(n)} times`);

/** "3 times on an aircraft with Starlink", "once on an aircraft with Starlink
 * and once on one without it". */
function seenOn({ observedStarlink: s, observedTotal: n }: Counts): string {
  if (s === 0) return `${times(n)} on ${WITHOUT}`;
  const on = `${times(s)} on ${WITH}`;
  return s < n ? `${on} and ${times(n - s)} on one without it` : on;
}

/** For the search description, which already names the flight. */
export const sightingsShort = (f: Counts): string => `Seen ${seenOn(f)}.`;

/** The standing answer of a number with nothing better to go by. */
export function sightingsAnswer(f: Counts & Pick<FlightFacts, "flightNumber">): {
  sentence: string;
  figure: string;
  caption: string;
} {
  const { observedStarlink: s, observedTotal: n } = f;
  const mixed = s > 0 && s < n;
  return {
    sentence: `We saw ${f.flightNumber} ${seenOn(f)}.`,
    figure: mixed ? "Depends" : `${fmt(n)} time${n === 1 ? "" : "s"}`,
    caption: mixed ? "On the aircraft that flies it" : `Seen on ${s > 0 ? WITH : WITHOUT}`,
  };
}

/** The history block's line. `last` is the newest sighting with Starlink. */
export function sightingsHistory(f: FlightFacts): string | null {
  if (!f.aircraftSite || f.observedTotal === 0) return null;
  const seen = f.observedSince ? `Since ${shortDate(f.observedSince)}, seen` : "Seen";
  // Beside two kinds of aircraft, "last" alone would not say which.
  const which = f.observedStarlink < f.observedTotal ? "last with Starlink" : "last";
  const last = f.lastStarlink
    ? ` (${which} ${f.lastStarlink.tail}, ${shortDate(f.lastStarlink.checked_at)})`
    : "";
  return `${seen} ${seenOn(f)}${last}. We go by the aircraft's type: ${f.aircraftSite} doesn't show its Wi-Fi.`;
}
