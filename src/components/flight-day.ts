import { toIata } from "../utils/airport-code";
import { departureDay } from "../utils/airport-tz";

/**
 * The day and the leg a list's row names, for the link beside them to its
 * flight's undated page: src/client/flight-day.ts turns them into that day's
 * address when the link is pressed. Never an address here: a crawler lifts
 * those out of the markup, and every day of every flight would be one.
 */
export function flightDay(
  origin: string,
  destination: string | null,
  departureSec: number
): { "data-day": string } {
  const leg = [toIata(origin), toIata(destination)];
  const named = leg.every((code) => /^[A-Z]{3}$/.test(code)) ? leg : [];
  return { "data-day": [departureDay(origin, departureSec), ...named].join(" ") };
}
