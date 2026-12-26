import { monthDay } from "../ui/format";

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

export const unseenRule = (u: UnseenFlight): string =>
  u.lastSeen === null
    ? "Check the number. If it's right, every aircraft that flies it has Starlink."
    : "It may no longer fly. If it does, every aircraft that flies it has Starlink.";
