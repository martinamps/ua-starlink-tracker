/**
 * What a yes rests on where the airline's own site never shows Wi-Fi.
 * alaskaair.com names the aircraft on a flight and its type, so a reading of
 * it logged as "Starlink" is the type rule's word (alaska-verifier.ts), never
 * a Wi-Fi check. Pages word those yeses by what was read: the type, or the
 * list that names the tail. United's check reads the Wi-Fi, and Qatar's
 * answers come from its schedule by type and name no tail, so neither is here.
 */
import { AIRCRAFT_FAMILY_KEYS, aircraftName, normalizeAircraftType } from "./aircraft-families";
import { AIRLINES, type AirlineCode, type AirlineConfig, VERIFIER_SITE } from "./registry";

export type StarlinkBasis =
  /** Every aircraft of the type has Starlink; `airline` is whose type it is. */
  { by: "type"; airline: string } | { by: "list" };

/** The site we look a flight up on that shows its aircraft and not its Wi-Fi;
 * null for an airline we read no such site for. */
export function aircraftOnlySite(cfg: Pick<AirlineConfig, "verifierBackend">): string | null {
  return cfg.verifierBackend === "alaska-json" ? VERIFIER_SITE["alaska-json"] : null;
}

/** The basis of a yes for this aircraft; null where aircraftOnlySite is. A type
 * in `unfinished` (getUnfinishedTypes) has a plane the airline doesn't count
 * yet, so there only our list stands behind the yes. */
export function starlinkBasis(
  cfg: AirlineConfig,
  aircraftType: string | null | undefined,
  unfinished: readonly string[]
): StarlinkBasis | null {
  if (!aircraftOnlySite(cfg)) return null;
  return aircraftType &&
    cfg.typeDeterministicWifi?.(aircraftType) === "confirmed" &&
    !unfinished.includes(normalizeAircraftType(aircraftType))
    ? { by: "type", airline: cfg.shortName }
    : { by: "list" };
}

/**
 * The aircraft families every one of which has Starlink, with whose they are,
 * on the flights this airline sells (its partners' included): what the browser
 * needs to say "every Alaska E175 has it". Null where aircraftOnlySite is.
 */
export function wholeStarlinkTypes(
  cfg: AirlineConfig,
  unfinished: readonly string[]
): Record<string, string> | null {
  if (!aircraftOnlySite(cfg)) return null;
  const whole: Record<string, string> = {};
  for (const code of [cfg.code, ...(cfg.operatingPartners ?? [])] as AirlineCode[]) {
    for (const family of AIRCRAFT_FAMILY_KEYS) {
      const basis = starlinkBasis(AIRLINES[code], family, unfinished);
      if (basis?.by === "type") whole[family] ??= basis.airline;
    }
  }
  return whole;
}

/** What stands behind a yes, over every plane it names. */
export type YesBasis =
  /** Each plane is of a type every one of which has Starlink: "every Alaska E175". */
  | { by: "type"; every: string[] }
  /** One of them at least counts because our list names it, and nothing confirms it. */
  | { by: "list" };

/**
 * Whether an airline's yes says what it rests on: a plain yes by type, "likely
 * yes" from our list alone. Alaska only, whose mainline is part fitted.
 * Hawaiian's planes with Starlink are whole types, and its answers are not
 * reworded yet: adding "HA" here gives them the same words.
 */
export const yesSaysBasis = (cfg: Pick<AirlineConfig, "code">): boolean => cfg.code === "AS";

/** The basis of a yes that names planes of these types; null for an airline
 * whose yes doesn't say it (yesSaysBasis). */
export function yesBasis(
  cfg: AirlineConfig,
  aircraftTypes: readonly (string | null | undefined)[],
  unfinished: readonly string[]
): YesBasis | null {
  const whole = yesSaysBasis(cfg) ? wholeStarlinkTypes(cfg, unfinished) : null;
  if (!whole) return null;
  const every = aircraftTypes.map((type) => {
    const owner = type && whole[normalizeAircraftType(type)];
    return owner ? `every ${owner} ${aircraftName(type)}` : null;
  });
  return every.length > 0 && every.every((e) => e !== null)
    ? { by: "type", every: [...new Set(every)] }
    : { by: "list" };
}
