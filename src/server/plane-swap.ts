/**
 * The plane swap a dated answer page names: the log holds two tails for the
 * departure the answer is about, and the aircraft the answer names now is not
 * the first one we saw. Built from stored rows only, on the calendar feed's
 * swap rule (isSwap), so the page and the feed never disagree on whether one
 * happened.
 */

import type { AirlineConfig } from "../airlines/registry";
import { listOnlyTailOf } from "../api/listed-doubt";
import type { PlaneSwap, SwapStarlinkChange } from "../components/check-flight/types";
import type { AssignmentLogRow } from "../database/assignment-log";
import { toIata } from "../utils/airport-code";
import { airportTimezone } from "../utils/airport-tz";
import { isSwap, legRows } from "../utils/ics";
import type { ScopedReader } from "./context";
import { type VerdictWithWindow, watchVerdictFrom } from "./watch";

type SwapReader = Pick<
  ScopedReader,
  | "getTailStarlinkFlag"
  | "getUnverifiedTails"
  | "getUnconfirmedListing"
  | "getUnfinishedTypes"
  | "assignedTails"
>;

function changeOf(from: boolean | null, to: boolean): SwapStarlinkChange {
  if (from === null) return "unknown";
  if (from === to) return "same";
  return to ? "gained" : "lost";
}

/** The side of a swap a doubt is on, null for neither. */
export const swapSide = (from: boolean, to: boolean): "from" | "to" | "both" | null =>
  from ? (to ? "both" : "from") : to ? "to" : null;

/** Distinct departure airports the day's flight flies: one per leg. */
function legsFlown(
  history: readonly AssignmentLogRow[],
  listedDeps: readonly (string | null | undefined)[]
): number {
  const deps = new Set<string>();
  for (const dep of [...history.map((h) => h.departure_airport), ...listedDeps]) {
    if (dep) deps.add(toIata(dep));
  }
  return deps.size;
}

function legOf(row: AssignmentLogRow): { dep: string; arr: string | null } {
  return {
    dep: toIata(row.departure_airport),
    arr: row.arrival_airport ? toIata(row.arrival_airport) : null,
  };
}

/**
 * The swap on one leg's rows, ending on `tail`, the plane the card shows
 * there: null unless that plane is not the first one logged on the leg.
 */
function swapOn(
  cfg: AirlineConfig,
  reader: SwapReader,
  rows: readonly AssignmentLogRow[],
  tail: string,
  shown: boolean | null,
  severalLegs: boolean
): PlaneSwap | null {
  const current = rows.find((r) => r.tail_number === tail);
  if (!current) return null;
  // The first tail logged, as the feed's isSwap reads it: the plane a traveller
  // who checked earliest saw, and the one the Starlink change is measured from.
  const ordered = [...rows].sort(
    (a, b) => a.first_seen - b.first_seen || a.tail_number.localeCompare(b.tail_number)
  );
  const first = ordered[0];
  if (!first || first.tail_number === tail) return null;
  const between = [
    ...new Set(
      ordered
        .filter(
          (r) =>
            r.tail_number !== first.tail_number &&
            r.tail_number !== tail &&
            r.first_seen <= current.first_seen
        )
        .map((r) => r.tail_number)
    ),
  ];
  // A plane its own page calls "Not confirmed" is no yes and no plain no, so
  // a swap from or to it is told as neither gained nor lost.
  const settled = (t: string, starlink: boolean | null) =>
    starlink === false && reader.getUnconfirmedListing(t) ? null : starlink;
  const toStarlink = settled(tail, shown);
  const flag = reader.getTailStarlinkFlag(first.tail_number, first.airline);
  const fromStarlink = settled(first.tail_number, flag === null ? null : flag === 1);
  const unverified = reader.getUnverifiedTails();
  const listOnly = listOnlyTailOf(cfg, reader);
  const sideOf = (doubted: (t: string) => boolean) =>
    swapSide(!!fromStarlink && doubted(first.tail_number), !!toStarlink && doubted(tail));
  const probably = sideOf((t) => unverified.has(t));
  const likely = sideOf(listOnly);
  return {
    from: first.tail_number,
    between,
    to: tail,
    seenAt: current.first_seen,
    zone: airportTimezone(toIata(current.departure_airport)) ?? null,
    toStarlink: toStarlink === true,
    ...(probably ? { probably } : {}),
    ...(likely ? { likely } : {}),
    fromStarlink,
    change: toStarlink === null ? "unknown" : changeOf(fromStarlink, toStarlink),
    leg: severalLegs ? legOf(current) : null,
  };
}

export function planeSwapFor(
  cfg: AirlineConfig,
  reader: SwapReader,
  verdict: VerdictWithWindow,
  history: readonly AssignmentLogRow[],
  /** Departure airports the answer lists for the day, beside the log's. */
  listedDeps: readonly (string | null | undefined)[] = []
): PlaneSwap | null {
  if (history.length < 2) return null;
  const { verdict: seen, leg } = watchVerdictFrom(verdict, history);
  if (seen.state !== "yes" && seen.state !== "no") return null;
  const tail = seen.tail;
  if (!tail || !isSwap(history, seen, leg.dep)) return null;
  return swapOn(
    cfg,
    reader,
    legRows(history, leg.dep),
    tail,
    seen.state === "yes",
    legsFlown(history, listedDeps) > 1
  );
}

/** A leg the answer card names, with the plane it shows on it. */
export interface ShownLeg {
  dep: string | null | undefined;
  tail: string | null | undefined;
  /** As the card says it; null for a plane it calls not checked yet. */
  starlink: boolean | null;
}

/**
 * Swaps on the card's other legs: planeSwapFor covers the leg the verdict is
 * about, and a card that names more legs (a two-leg number asked with no leg
 * chosen) names a plane on each, which can have changed too. Travel order.
 */
export function otherLegSwaps(
  cfg: AirlineConfig,
  reader: SwapReader,
  verdict: VerdictWithWindow,
  history: readonly AssignmentLogRow[],
  shown: readonly ShownLeg[]
): PlaneSwap[] {
  if (history.length < 2) return [];
  const { leg } = watchVerdictFrom(verdict, history);
  // With no leg of its own, planeSwapFor read the whole log as one departure.
  if (!leg.dep) return [];
  const done = new Set([toIata(leg.dep)]);
  const swaps: PlaneSwap[] = [];
  for (const s of shown) {
    if (!s.dep || !s.tail) continue;
    const dep = toIata(s.dep);
    if (done.has(dep)) continue;
    done.add(dep);
    const swap = swapOn(cfg, reader, legRows(history, dep), s.tail, s.starlink, true);
    if (swap) swaps.push(swap);
  }
  const departs = (sw: PlaneSwap) =>
    history.find((h) => h.tail_number === sw.to && toIata(h.departure_airport) === sw.leg?.dep)
      ?.departure_time ?? Number.POSITIVE_INFINITY;
  return swaps.sort((a, b) => departs(a) - departs(b));
}
