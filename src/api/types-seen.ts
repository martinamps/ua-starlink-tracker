import { afterCount, aircraftName } from "../airlines/aircraft-families";
import type { LatestFlight } from "./latest-flights";

/**
 * The types seen on a number, newest first: `seen`, those of the planes our
 * Wi-Fi checks caught on it, with any the latest departures flew and no check
 * caught put ahead of them. From the checks alone, UA1141's line left out the
 * 757 that had flown all eight departures listed above it.
 */
export function withTypesFlown(seen: string[], latest: readonly LatestFlight[]): string[] {
  const checked = new Set(seen.map(aircraftName));
  const flown = latest.flatMap((f) => (f.type && !f.assigned ? [f.type] : []));
  return [...[...new Set(flown)].filter((t) => !checked.has(t)).map(afterCount), ...seen];
}
