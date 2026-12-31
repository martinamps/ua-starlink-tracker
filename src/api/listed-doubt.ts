/**
 * The doubt a surface owes a listed plane it names beside others: "probably"
 * where our own checks read that airline's Wi-Fi and haven't settled Starlink
 * on this plane (evidence 5 and 7 of sql/equipped.ts), "likely" where our
 * list alone counts it and no check can confirm it (yesBasis). None for a
 * plane our checks settled, or one of a type every one of which has Starlink.
 */
import { AIRLINES, type AirlineCode, type AirlineConfig } from "../airlines/registry";
import { yesBasis } from "../airlines/starlink-basis";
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
