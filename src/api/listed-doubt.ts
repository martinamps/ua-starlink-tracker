/**
 * The doubt a surface owes a listed plane it names beside others: "probably"
 * where our own checks read that airline's Wi-Fi and haven't settled Starlink
 * on this plane (evidence 5 and 7 of sql/equipped.ts), "likely" where our
 * list alone counts it and no check can confirm it (yesBasis). None for a
 * plane our checks settled, or one of a type every one of which has Starlink.
 */
import { AIRLINES, type AirlineCode, type AirlineConfig } from "../airlines/registry";
import { aircraftOnlySite, yesBasis } from "../airlines/starlink-basis";
import type { ListedDoubt } from "../components/ui/listed-doubt";
import type { ScopedReader } from "../database/reader";

export function listedDoubtOf(
  cfg: AirlineConfig,
  reader: Pick<ScopedReader, "getUnverifiedTails" | "getUnfinishedTypes">
): (plane: { tail_number: string; aircraft_type: string | null }) => ListedDoubt {
  const unverified = reader.getUnverifiedTails();
  const unfinished = reader.getUnfinishedTypes();
  return ({ tail_number, aircraft_type }) => {
    if (unverified.has(tail_number)) return { probably: true };
    return yesBasis(cfg, [aircraft_type], unfinished)?.by === "list" ? { likely: true } : {};
  };
}

/** The same by tail alone, the type read off our records, for the logged rows
 * of an airline's flight: its partner's plane on the number counts too. */
export function listOnlyTailOf(
  cfg: AirlineConfig,
  reader: Pick<ScopedReader, "getUnfinishedTypes" | "assignedTails">
): (tail: string) => boolean {
  if (!aircraftOnlySite(cfg)) return () => false;
  const unfinished = reader.getUnfinishedTypes();
  const { getFleetEntryByTail, getStarlinkPlaneByTail } = reader.assignedTails;
  return (tail) => {
    const type = getFleetEntryByTail(tail)?.aircraft_type ?? getStarlinkPlaneByTail(tail)?.Aircraft;
    return yesBasis(cfg, [type], unfinished)?.by === "list";
  };
}

/** Whether a listed plane of an airline counts on our list alone (yesBasis):
 * the "likely" half of the above, for a list that names each plane's airline. */
export function listOnlyOf(
  reader: Pick<ScopedReader, "getUnfinishedTypes">
): (airline: string | null | undefined, aircraftType: string | null | undefined) => boolean {
  const unfinished = reader.getUnfinishedTypes();
  return (airline, aircraftType) => {
    const cfg = airline ? AIRLINES[airline as AirlineCode] : undefined;
    return !!cfg && yesBasis(cfg, [aircraftType], unfinished)?.by === "list";
  };
}

/** Each plane of a list of several airlines' legs that takes a doubt, by tail. */
export function doubtsByTail(
  reader: Pick<ScopedReader, "getUnverifiedTails" | "getUnfinishedTypes">,
  legs: ReadonlyArray<{ tail: string; airline: string; aircraftType: string | null }>
): Record<string, ListedDoubt> {
  const unverified = reader.getUnverifiedTails();
  const listOnly = listOnlyOf(reader);
  const doubts: Record<string, ListedDoubt> = {};
  for (const l of legs) {
    if (unverified.has(l.tail)) doubts[l.tail] = { probably: true };
    else if (listOnly(l.airline, l.aircraftType)) doubts[l.tail] = { likely: true };
  }
  return doubts;
}
