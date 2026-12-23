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

/**
 * A copy of `rows` with whole legs (departure and arrival airport) in the
 * order they fly, each leg placed by the row the reader put first for it.
 * Inside a leg the reader's order stands, so a leg read twice (a swap, a
 * retimed departure) still leads with the newest read: only which leg comes
 * first moves, never which plane a leg names.
 */
export function legsInFlyingOrder<T extends FlyingLeg>(rows: readonly T[]): T[] {
  const legs = new Map<string, T[]>();
  for (const r of rows) {
    const key = `${r.departure_airport ?? r.origin ?? ""}>${r.arrival_airport ?? r.destination ?? ""}`;
    const held = legs.get(key);
    if (held) held.push(r);
    else legs.set(key, [r]);
  }
  return [...legs.values()].sort((a, b) => flyingOrder(a[0], b[0])).flat();
}

/**
 * Legs of one number with no schedule yet, each after the leg it follows on
 * from (SFO→ORD, then ORD→IAD): with no times, flyingOrder has only the
 * airports' names to go by. Timed legs keep their order, and so does a round
 * trip's first leg, since either end could be where the day starts.
 */
export function chainedLegs<
  T extends { origin: string; destination: string; departure_time?: number | null },
>(legs: readonly T[]): T[] {
  const left = [...legs];
  if (left.some((l) => l.departure_time != null)) return left;
  const out: T[] = [];
  while (left.length > 0) {
    const from = out.at(-1)?.destination;
    let next = left.findIndex((l) => l.origin === from);
    if (next < 0) next = left.findIndex((l) => !left.some((o) => o.destination === l.origin));
    out.push(...left.splice(Math.max(next, 0), 1));
  }
  return out;
}
