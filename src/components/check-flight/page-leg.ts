import type { FlightFacts } from "./types";

type Leg = { origin?: string; destination?: string };
type Pair = { origin: string; destination: string };
type Facts = Pick<FlightFacts, "routes" | "askedLeg">;

const isPair = (leg: Leg | null): leg is Pair => !!leg?.origin && !!leg.destination;

/** The flight the page names in its title, structured data and share picture:
 * the one it was opened for, else the number's first route. Null where the
 * page was opened for a flight the number isn't seen to fly. */
export function pageLeg(facts: Facts): Leg | null {
  if (facts.askedLeg !== undefined) return facts.askedLeg;
  const first = facts.routes[0];
  return first ? { origin: first.departure_airport, destination: first.arrival_airport } : null;
}

/** pageLeg where it names both airports. */
export function pageLegPair(facts: Facts): Pair | null {
  const leg = pageLeg(facts);
  return isPair(leg) ? leg : null;
}

/** The route whose other flights the page lists: pageLeg's, or the number's
 * first where the page names none. */
export function pageRoute(facts: Facts): Pair | null {
  return pageLegPair(facts) ?? pageLegPair({ routes: facts.routes });
}

/** " (SFO → NRT)" after a flight number, or nothing. */
export function legLabel(leg: Leg | null | undefined): string {
  if (!leg) return "";
  if (leg.origin && leg.destination) return ` (${leg.origin} → ${leg.destination})`;
  return leg.origin ? ` (from ${leg.origin})` : leg.destination ? ` (to ${leg.destination})` : "";
}
