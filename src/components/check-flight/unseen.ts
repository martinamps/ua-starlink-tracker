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

/**
 * After "We haven't seen UA954 yet." A flight that hasn't started, or that
 * nobody has looked up, reads the same here as a typing slip, so a passenger
 * whose booking has the number isn't told to doubt it.
 */
export const BOOKING_CHECK = "If it's on your booking, the number is right. If not, check it.";

export const unseenRule = (u: UnseenFlight): string =>
  u.lastSeen === null
    ? "If it's on your booking, the number is right, and every aircraft that flies it has Starlink. If it isn't, check the number."
    : unseenPreview(u);

/** The same in a dated page's search description, whose words are changed
 * apart from the page's. */
export const unseenPreview = (u: UnseenFlight): string =>
  u.lastSeen === null
    ? "Check the number. If it's right, every aircraft that flies it has Starlink."
    : "It may no longer fly. If it does, every aircraft that flies it has Starlink.";

/**
 * Above the numbers United flies itself or as United Express (OWN_NUMBERS):
 * the block it sells partners' flights under, UA8839 on Lufthansa's plane. Not
 * all of it: our own planes fly a charter or a ferry there now and then.
 */
export const isPartnerNumber = (fn: string): boolean => /^UA[7-9]\d{3}$/.test(fn);

/** Said of an unseen one, whose ticket may well be right: nothing here knows
 * the partner's plane, and the odds are those of United's mainline. */
export const partnerNumberNote = (fn: string): string =>
  `We haven't seen ${fn} yet. UA7000 to UA9999 are mostly flights that partner airlines fly, and our estimate is only for United's own planes.`;
