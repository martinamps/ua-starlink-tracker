import { SOURCE_ASSIGNMENT_DAYS } from "../../airlines/aircraft-timing";
import { monthDay, probPhrase } from "../ui/format";

/** A flight number whose type rule says yes, but that our own rows give no
 * reason to think still flies (src/server/unseen-flight.ts). */
export interface UnseenFlight {
  /** When we last saw it (unix seconds); null for a number we never saw. */
  lastSeen: number | null;
}

/**
 * What comes before the type rule's answer: the number exists only as far as
 * we have seen it. Never that the flight doesn't exist: one that starts next
 * month reads the same here as one somebody made up.
 */
export const unseenLead = (fn: string, u: UnseenFlight, nowSec: number): string =>
  u.lastSeen === null
    ? `We haven't seen ${fn} fly`
    : `We haven't seen ${fn} since ${monthDay(u.lastSeen, nowSec)}`;

/**
 * After "We haven't seen UA954 yet." A flight that hasn't started, or that
 * nobody has looked up, reads the same here as a typing slip, so a passenger
 * whose booking has the number isn't told to doubt it.
 */
export const BOOKING_CHECK = "If it's on your booking, the number is right. If not, check it.";

export const unseenRule = (u: UnseenFlight): string =>
  u.lastSeen === null
    ? "If it's on your booking, the number is right, and every aircraft that flies it has Starlink. If it isn't, check the number."
    : "It may no longer fly. If it does, every aircraft that flies it has Starlink.";

/** A route asked about that we last saw its flight number on a while ago, or
 * before the airline moved many of them (src/api/unseen-route.ts). */
export interface UnseenRoute {
  origin: string;
  destination: string;
  /** The day we last saw the number there, YYYY-MM-DD. */
  lastSeen: string;
  /** The routes it flew in the past week, in the order it flies them; before a
   * move that our records show, the ones a plane is down to fly from then. */
  flies: ReadonlyArray<{ origin: string; destination: string }>;
}

/** As /api/check-flight's `leg` carries one. */
export interface WireUnseenRoute {
  origin?: string | null;
  destination?: string | null;
  not_seen_since?: string;
  flies_now?: UnseenRoute["flies"];
}

export const unseenRouteOf = (leg: WireUnseenRoute | null | undefined): UnseenRoute | null =>
  leg?.origin && leg.destination && leg.not_seen_since
    ? {
        origin: leg.origin,
        destination: leg.destination,
        lastSeen: leg.not_seen_since,
        flies: leg.flies_now ?? [],
      }
    : null;

/** What we know and no more: our records miss flights, and the airline can give
 * a number its old route back. */
export const unseenRouteLead = (fn: string, r: UnseenRoute, nowSec: number): string =>
  `We haven't seen ${fn} fly ${r.origin} → ${r.destination} since ${monthDay(r.lastSeen, nowSec)}`;

/** A number lent to charters flies another route each time. */
const MOST_ROUTES_NAMED = 3;

/**
 * The number's own odds, for a date by which it may have the route back. Of the
 * flights United flew a day ahead, at most 1 in 150 were on a route we would
 * have said this of. A later date can lie past a move we can't see yet, and then
 * up to 1 in 10 were. So can the second day: dates count by UTC, and our records
 * show a move only 48 hours before its flights, so through the American evening
 * and night before that they don't yet. Their numbers' odds held up, so a
 * passenger with the right number gets them: of those put at 55%, 48% had
 * Starlink, and of 45%, 42%.
 */
export const oddsIfRight = (daysOut: number, probability: number | undefined): number | null =>
  daysOut >= SOURCE_ASSIGNMENT_DAYS ? (probability ?? null) : null;

/** Where it flies now and what to do about it, with the odds if the booking
 * does say so (oddsIfRight), or that we give none. */
export function unseenRouteRest(r: UnseenRoute, ifRight: number | null): string {
  const names = r.flies.slice(0, MOST_ROUTES_NAMED).map((l) => `${l.origin} → ${l.destination}`);
  const last = names.pop();
  const more = r.flies.length > MOST_ROUTES_NAMED ? ", among others" : "";
  const flew = last
    ? `Our latest records have it on ${names.length > 0 ? `${names.join(", ")} and ` : ""}${last}${more}`
    : "";
  const none = `we give no Starlink odds for ${r.origin} → ${r.destination}`;
  const check = `Flight numbers often move to other routes, so check that your booking shows ${r.origin} → ${r.destination}.`;
  if (ifRight === null)
    return `${flew ? `${flew}, so ${none}` : none.replace("we", "We")}. ${check}`;
  return `${flew ? `${flew}. ` : ""}${check} If it does, we put the chance of Starlink at ${probPhrase(ifRight)}, from the number's other flights. Check again closer to departure, once the aircraft is assigned.`;
}
