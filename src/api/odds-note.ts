/**
 * The note beside odds that come mostly from other planes, for a flight on or
 * after the day an airline starts flying a subfleet it says has Starlink on
 * the route (United's Coastliner, announced-subfleets.ts). One builder for the flight page, the
 * route boards and the assistant tools, so every surface says the same. The figures beside it are never changed.
 */

import { aircraftPageForFamily } from "../airlines/aircraft-pages";
import {
  type AnnouncedSubfleet,
  type OddsPlace,
  type SubfleetOnRoute,
  subfleetOddsNote,
} from "../airlines/announced-subfleets";
import type { AirlineConfig } from "../airlines/registry";
import type { ScopedReader } from "../database/reader";
import { unixNow } from "../database/sql/windows";
import { oddsSubfleet } from "../scripts/starlink-predictor";
import { airportCity } from "../utils/airport-places";
import { error as logError } from "../utils/logger";

export interface OddsNote {
  text: string;
  /** The subfleet's name as the text has it: a page links it to `href`. */
  name: string;
  /** Its section on this airline's own site, which cites the announcement. */
  href: string | null;
}

function subfleetNote(cfg: AirlineConfig, on: SubfleetOnRoute, place: OddsPlace): OddsNote {
  const city = (iata: string) => airportCity(iata) ?? iata;
  const from = city(on.origin);
  const to = city(on.destination);
  return {
    text: subfleetOddsNote(on.sub, cfg.shortName, from, to, on.today, place),
    name: on.sub.name,
    href: subfleetHref(cfg, on.sub),
  };
}

function subfleetHref(cfg: AirlineConfig, sub: AnnouncedSubfleet): string | null {
  const page = aircraftPageForFamily(cfg.code, sub.family);
  return page ? `/fleet/${page.slug}#${sub.name.toLowerCase()}` : null;
}

/** Best-effort: the odds stand without their note. */
function orNone(due: () => OddsNote | null): OddsNote | null {
  try {
    return due();
  } catch (err) {
    logError("Odds note failed", err);
    return null;
  }
}

/** The note beside one flight's odds, or null where none is due. `day` is the
 * asked date; null for an undated ask. */
export function flightOddsNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  leg: { origin?: string | null; destination?: string | null } | null | undefined,
  day: string | null,
  place: "page" | "tool",
  nowSec: number = unixNow()
): OddsNote | null {
  return orNone(() => {
    const on = oddsSubfleet(reader, flightNumber, leg?.origin, leg?.destination, day, nowSec);
    return on && subfleetNote(cfg, on, place);
  });
}

/** The note beside a list of nonstops' odds: due while it is due for any one
 * of them. `flightNumbers` are those the list gives odds, not a plane, for. */
export function routeOddsNote(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumbers: Iterable<string>,
  origin: string,
  destination: string,
  day: string | null,
  nowSec: number = unixNow()
): OddsNote | null {
  return orNone(() => {
    for (const fn of flightNumbers) {
      const on = oddsSubfleet(reader, fn, origin, destination, day, nowSec);
      if (on) return subfleetNote(cfg, on, "board");
    }
    return null;
  });
}
