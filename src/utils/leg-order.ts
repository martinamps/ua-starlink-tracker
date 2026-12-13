/**
 * The order the legs of one flight number fly on one day: scheduled departure
 * first, a leg with no known departure after every timed one, and equal or
 * missing times settled by departure airport, then arrival airport. Rows of
 * one leg (two planes read on one departure) keep the order they came in:
 * the reader ranks those itself, newest first, and the first is the one an
 * answer names.
 *
 * The readers hand legs back in whatever order serves their own query: the
 * schedule by when each plane was last read, the flight log newest first and
 * then by its key, whose departure airport sorts SLC→IAD after IAD→BOS. Every
 * list a person or caller reads goes through this one rule instead, so a
 * through flight always reads in the order it flies. Rows, lookup segments and
 * the page's own legs spell the same fields differently; each spelling is read.
 */

export interface FlyingLeg {
  departure_time?: number | null;
  departure_airport?: string | null;
  arrival_airport?: string | null;
  origin?: string | null;
  destination?: string | null;
}

const text = (a: string | null | undefined, b: string | null | undefined): number =>
  (a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0;

export function flyingOrder(a: FlyingLeg, b: FlyingLeg): number {
  const at = a.departure_time ?? null;
  const bt = b.departure_time ?? null;
  if (at !== bt) {
    if (at === null) return 1;
    if (bt === null) return -1;
    return at - bt;
  }
  return (
    text(a.departure_airport ?? a.origin, b.departure_airport ?? b.origin) ||
    text(a.arrival_airport ?? a.destination, b.arrival_airport ?? b.destination)
  );
}

/** A copy of `legs` in the order they fly (flyingOrder); the sort is stable. */
export function inFlyingOrder<T extends FlyingLeg>(legs: Iterable<T>): T[] {
  return [...legs].sort(flyingOrder);
}
