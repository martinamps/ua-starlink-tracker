/**
 * Lower odds for a United mainline flight that no Starlink plane is down to fly.
 *
 * We read the schedules of United's Starlink planes a few times a day, a day
 * and a half ahead. A flight none of them holds seldom gets one after that, yet
 * its usual odds don't know it. Measured on the flights that then flew, on 109
 * routes at 22 reads, 13-23 Dec 2026, against the usual odds beside them:
 *
 *   never on a Starlink plane, under 18 h to go   8% flew with it   usual 40%
 *   never on a Starlink plane, 18 to 36 h         20%               usual 42%
 *   its Starlink plane taken off, under 18 h      30%               usual 54%
 *
 * Nothing is lowered past 36 hours, where the schedule is still filling (from 40
 * hours on, 58% flew with it, usual 52%), nor for a plane taken off with 18 hours
 * or more to go (47%, usual 54%), nor on Express: its flights missing from the
 * schedule mostly don't run that day, and those that ran had Starlink as often
 * as usual.
 *
 * Each figure divides the flight's odds, not its percent, so a flight that
 * always has Starlink keeps more of it than one that seldom does. Planes read
 * nothing here: the caller says what the schedule holds, and scheduleHeld
 * whether it was read far enough for a flight's absence to mean anything.
 * Pure, so the pages, the APIs and the browser word it alike.
 */
import { capitalize, flightLabel, flightPhrase } from "../components/ui/format";
import { HELD_SEC } from "./schedule-held";

/** Inside this United has mostly settled which plane flies. */
export const SETTLED_SEC = 18 * 3600;

/** "never": no Starlink plane was down for the flight that day. "removed": one
 * was, and has been taken off it. */
export type UnassignedWhy = "never" | "removed";

/** Why a figure is lower than the flight's usual one. */
export interface Unassigned {
  why: UnassignedWhy;
  /** The usual odds it was lowered from. */
  usual: number;
  /** Departures behind the usual odds; 0 for a fleet share, which rounds down. */
  tracked: number;
}

/** What the odds are divided by with `leadSec` from the read to departure; null where they stand. */
function oddsDivisor(why: UnassignedWhy, leadSec: number): number | null {
  if (leadSec >= HELD_SEC) return null;
  if (leadSec < SETTLED_SEC) return why === "never" ? 8 : 3;
  return why === "never" ? 3 : null;
}

/** Certain odds can't be divided: they count as this, as they did in the measure. */
const NEAR_CERTAIN = 0.99;

/** The usual odds lowered for a flight without a Starlink plane; null where
 * they stand, or would print the same. */
export function unassignedOdds(
  { usual, tracked, why }: Unassigned,
  leadSec: number
): number | null {
  const divisor = oddsDivisor(why, leadSec);
  if (divisor === null) return null;
  const p = Math.min(usual, NEAR_CERTAIN);
  const lowered = p / (p + divisor * (1 - p));
  return flightLabel(lowered, tracked) === flightLabel(usual, tracked) ? null : lowered;
}

const NOTE_OPENS = "That's lower than its usual";
const NOTE_ENDS = "Planes can still be swapped.";

/** Why the odds are low, in the one sentence every surface prints beside them. */
export function unassignedNote(u: Unassigned, airline: string): string {
  const why =
    u.why === "removed"
      ? "the Starlink plane that was due to fly it has been taken off it, and we see no other in its place"
      : `we know most of the flights ${airline}'s Starlink planes are due to make around then, and this isn't one of them`;
  return `${NOTE_OPENS} ${flightLabel(u.usual, u.tracked)}: ${why}. ${NOTE_ENDS}`;
}

/** That note, read back from an API's message for the open flight page;
 * undefined where the odds in it are the usual ones. */
export function unassignedNoteIn(message: string | undefined): string | undefined {
  const from = message?.indexOf(NOTE_OPENS) ?? -1;
  const to = message?.indexOf(NOTE_ENDS, from) ?? -1;
  return from < 0 || to < 0 ? undefined : message?.slice(from, to + NOTE_ENDS.length);
}

/** The figure and the note, for an answer given in sentences (the APIs, the calendar). */
export function unassignedAnswer(
  probability: number,
  flightNumber: string,
  u: Unassigned,
  airline: string
): string {
  return `${capitalize(flightPhrase(probability, u.tracked))} Starlink odds for ${flightNumber} that day. ${unassignedNote(u, airline)}`;
}
