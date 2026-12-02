/**
 * The field names in Alaska's flight-status data, kept so a new one is
 * noticed. alaska-status.ts reads eight fields of that data and none of them
 * says what Wi-Fi a plane has; if Alaska ever adds one that does, the first
 * sign is a name this file has not seen before.
 *
 * Names only. A value is never read past its type (to find the names inside
 * it), never stored and never logged. Nothing is fetched here: the names come
 * from answers the verifier already asked for, one call at a time, and the
 * daily report (src/scripts/alaska-field-report.ts) reads what those calls
 * left in `meta`.
 */

/** What alaska-status.ts reads, as paths from the payload's root. */
export const KNOWN_ALASKA_FIELDS: ReadonlySet<string> = new Set([
  "flightNumber",
  "flights",
  "flights[].tailNumber",
  "flights[].carrierCode",
  "flights[].equipmentType",
  "flights[].equipmentName",
  "flights[].operatingAirlineCode",
  "flights[].isHawaiian",
  "flights[].codeshares",
  "flights[].codeshares[].marketingAirlineCode",
  "flights[].codeshares[].marketingFlightNumber",
]);

/** A name that could be about what this site tracks: looked at first. */
export const WIFI_LIKE_FIELD =
  /wi-?fi|starlink|internet|connectiv|amenit|entertain|stream|satellite/i;

// The data is a stranger's: a name is kept only if it is shaped like one, and
// the walk and the store both stop at a size no real payload comes near.
const NAME_SHAPE = /^[A-Za-z_$][A-Za-z0-9_$-]{0,47}$/;
/** How a name must look to be kept: also the reader's rule for a top-level key it logs. */
export const isFieldName = (name: string): boolean => NAME_SHAPE.test(name);
// A key that is a piece of data: an airport, a tail, a flight number, a day
// ("SEA", "N644AS", "as330", "2026-12-02"). No field our reader has met is
// written without a lower-case letter or with two digits in a row.
const DATA_KEY = /^[^a-z]*$|\d\d/;
const MAX_DEPTH = 5;
const MAX_NODES = 5_000;
const MAX_ITEMS_PER_LIST = 5;

/**
 * Every field name in `root`, as a path ("flights[].tailNumber"). A list's
 * items share one path. So do the entries of an object keyed by data (every
 * key an airport, a tail, a day): its keys are values, not names, and each
 * new one would otherwise be kept as a "name" until the store was full. Such
 * an object reads as "byAirport{}", and the names inside its entries are kept.
 * Values are not returned.
 */
export function fieldPaths(root: unknown): string[] {
  const paths = new Set<string>();
  let visited = 0;
  const walk = (value: unknown, path: string, depth: number): void => {
    if (visited > MAX_NODES || depth > MAX_DEPTH || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, MAX_ITEMS_PER_LIST)) walk(item, `${path}[]`, depth);
      return;
    }
    if (typeof value !== "object") return;
    const entries = Object.entries(value);
    if (entries.length > 0 && entries.every(([name]) => DATA_KEY.test(name))) {
      for (const [, inner] of entries.slice(0, MAX_ITEMS_PER_LIST)) {
        if (++visited > MAX_NODES) return;
        walk(inner, `${path}{}`, depth + 1);
      }
      return;
    }
    for (const [name, inner] of entries) {
      if (++visited > MAX_NODES) return;
      if (!NAME_SHAPE.test(name)) continue;
      const here = path ? `${path}.${name}` : name;
      paths.add(here);
      walk(inner, here, depth + 1);
    }
  };
  walk(root, "", 0);
  return [...paths].sort();
}
