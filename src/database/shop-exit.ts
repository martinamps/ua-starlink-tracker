/**
 * A United jet leaving a Starlink fit line, as our own flight data shows it.
 *
 * When a fit is done the jet repositions out of the line on a ferry number
 * (UA3850-UA3918: MLB-IAH, IAB-ORD), and the flight lookup our checks already
 * make lists that ferry before united.com shows the new Wi-Fi: on the slow
 * fits of November 2026, one to four days before. The sheet usually lists the
 * jet in the same hours. sql/equipped.ts (evidence 7) counts a listed tail on
 * the two together, for the lines and types whose exits we have measured;
 * this module only keeps the exit, and words it for readers.
 *
 * Every exit out of a station the install pipeline names is kept, whether its
 * line counts or not, so a line can be measured from our own tables before it
 * is trusted. Nothing here asks united.com anything: the flights come from the
 * lookups the flight updater and discovery already make.
 */

import type { Database } from "bun:sqlite";
import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import type { FleetProgressTailRow, SheetModNote } from "../types";
import { airportCountry } from "../utils/airport-geo";
import { airportLocalDate, icaoToIata } from "../utils/airport-tz";
import { error, info } from "../utils/logger";
import { STATION_NAMES, stationPhrase } from "../utils/mod-stations";
import { reconcileFitLineListings } from "./fit-line-listing";
import {
  OPEN_SHOP_EXIT_LINES,
  SHOP_EXIT_LINES,
  SHOP_EXIT_LONGEST_SECS,
  SHOP_EXIT_STANDS_SECS,
  creditSilenceSql,
  shopExitEndSql,
  shopExitLineCounts,
  shopExitLineSql,
} from "./sql/equipped";
import { DAY_SEC, unixNow } from "./sql/windows";

/**
 * United's ferry block: every exit out of a fit line we have seen flew one of
 * these. Through November all were UA3850-UA3899; from 8 Dec fits also left
 * on UA3905 (IAB), UA3908 (SAT), UA3910 (GSO) and UA3918 (MLB), the highest
 * we have seen leave a fit line. The UA3900s also fly ordinary repositions
 * (LHR-EWR, SEA-SFO), so the number alone is no exit: shopExitOf keeps only
 * a departure from a fit station, and only a measured line and type counts.
 */
const FERRY_NUMBERS = { min: 3850, max: 3918 } as const;

/**
 * A later sighting of the same ferry, rescheduled, keeps the exit's first
 * sighting when it leaves within this span of the departure stored; one
 * further apart is another visit. The departure such a sighting moves is held
 * to this span after the first sighting too, so a ferry put back a day at a
 * time cannot carry the clock on: the slowest reschedule we measured, N17306,
 * left 1.6 days after it was first seen.
 */
const SAME_EXIT_SECS = 72 * 3600;

/**
 * A stored ferry missing from a lookup is taken as withdrawn only while it is
 * still this far ahead: nearer its time it may have flown and landed between
 * two lookups, and a lookup lists no landed leg.
 */
const WITHDRAWN_MARGIN_SECS = 3 * 3600;

/** How long an exit answers for a workbook row, which dates no visit. The
 * shortest stay out before a new visit to the same shop that we have seen is
 * 19 days (N69840, Rockford, 30 Nov to 19 Dec 2026). */
const WORKBOOK_ROW_EXIT_SECS = 14 * 86_400;

/**
 * Which of the volunteers' "in the shop" statements still stand beside our
 * own flight data. A ferry we saw leave the shop ends them: the sheet's note
 * and the workbook's cell are cleared by hand, up to two days and more after
 * the jet left (N26909 out of San Antonio, N27526 out of Rockford, Dec 2026).
 * It only takes a statement back. Where the jet's Wi-Fi stands is for the
 * lists and our checks to say, and no count reads this. A test flight back to
 * the same station ends nothing.
 *
 * For /fleet and the type pages only: without the note, a plane's own page
 * would turn from "Not yet" to a flat "No" on a reading older than the fit,
 * and leave search, hours before the sheet lists the jet.
 */
export function shopStays(
  db: Database,
  airline: string,
  now = unixNow()
): {
  /** The note's visit has not ended: no ferry left its station since it began. */
  note: (n: Pick<SheetModNote, "tail" | "station" | "started">) => boolean;
  /** The row says no install that a ferry out of its station has ended. */
  row: (r: Pick<FleetProgressTailRow, "tail" | "state" | "mod_location">) => boolean;
} {
  const exits = new Map(
    (
      db
        .query(
          `SELECT tail_number AS tail, shop_exit_station AS station, shop_exit_at AS departsAt
           FROM united_fleet
           WHERE airline = ? AND shop_exit_station IS NOT NULL AND shop_exit_at <= ?
             AND shop_exit_withdrawn_at IS NULL AND shop_exit_to IS NOT shop_exit_station`
        )
        .all(airline, now) as Array<{ tail: string; station: string; departsAt: number }>
    ).map((e) => [e.tail, e])
  );
  return {
    note: (n) => {
      const e = exits.get(n.tail);
      return !e || e.station !== n.station || stationDay(e, e.departsAt) <= n.started;
    },
    row: (r) => {
      const e = exits.get(r.tail);
      return (
        !e ||
        r.state !== "in_mod" ||
        // A row that names no place is at Wichita, if anywhere (workbookStation).
        (r.mod_location ?? "IAB") !== e.station ||
        e.departsAt + WORKBOOK_ROW_EXIT_SECS <= now
      );
    },
  };
}

export interface ExitFlightInput {
  flight_number: string | null;
  departure_airport: string;
  arrival_airport: string;
  /** Scheduled departure. */
  departure_time: number;
  /** When the flight data has it, the real departure: the clock runs from
   * when the jet left, not when it was due. */
  departed_at?: number | null;
}

export interface ShopExitFlight {
  station: string;
  to: string;
  /** UA3875 */
  flight: string;
  departsAt: number;
}

/**
 * UA3850-UA3918 as United itself flies it (UA3875, UAL3875). A regional
 * partner's callsign (SKW3875) is a United Express number, never a ferry out
 * of a mainline fit line.
 */
export function isFerryNumber(flightNumber: string | null): boolean {
  const n = ferryDigits(flightNumber);
  return n !== null && n >= FERRY_NUMBERS.min && n <= FERRY_NUMBERS.max;
}

function ferryDigits(flightNumber: string | null): number | null {
  const m = (flightNumber ?? "")
    .trim()
    .toUpperCase()
    .match(/^UAL?(\d+)$/);
  return m ? Number(m[1]) : null;
}

/** The earliest ferry departure out of one of `stations` among `flights`. */
export function shopExitOf(
  flights: readonly ExitFlightInput[],
  stations: ReadonlySet<string>
): ShopExitFlight | null {
  let best: ShopExitFlight | null = null;
  for (const f of flights) {
    if (!isFerryNumber(f.flight_number) || !(f.departure_time > 0)) continue;
    const station = icaoToIata(f.departure_airport.trim().toUpperCase());
    if (!stations.has(station)) continue;
    const departsAt = f.departed_at && f.departed_at > 0 ? f.departed_at : f.departure_time;
    if (best && best.departsAt <= departsAt) continue;
    best = {
      station,
      to: icaoToIata(f.arrival_airport.trim().toUpperCase()),
      flight: `UA${ferryDigits(f.flight_number)}`,
      departsAt,
    };
  }
  return best;
}

/** Domestic stations the install pipeline currently names as mod lines. */
export function modStations(db: Database, airline: string): string[] {
  const table = db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fleet_progress_tails'")
    .get();
  if (!table) return [];
  return (
    db
      .query(
        "SELECT DISTINCT mod_location FROM fleet_progress_tails WHERE airline = ? AND mod_location IS NOT NULL"
      )
      .values(airline) as [string][]
  )
    .map(([s]) => s)
    .filter((s) => airportCountry(s) === "US");
}

/**
 * Where an exit is looked for: every line that counts, and every line the
 * install pipeline names, so an unmeasured line's exits are on record when
 * it is measured. The pipeline only widens the search: an exit is the
 * ferry's own departure airport, whatever station the pipeline names for the
 * tail (it named Wilmington, OH for both jets that left Wichita on 7 Dec).
 */
function exitStations(db: Database): Set<string> {
  return new Set([...modStations(db, "UA"), ...SHOP_EXIT_LINES.map((l) => l.station)]);
}

/**
 * Keep the tail's exit when `flights` (a lookup of the tail's coming legs)
 * holds one. United only, and only for a tail on United's roster. Returns the
 * exit when it is one not seen before. A lookup that no longer lists a stored
 * ferry still well ahead marks it withdrawn, which ends its count. Then our
 * own fit-line listing of the tail follows the exit (fit-line-listing.ts):
 * written where the sheet's fit note ties a new exit, taken away where the
 * ferry was withdrawn. Never throws: a fault here must not fail the lookup
 * that carried the legs.
 */
export function noteShopExit(
  db: Database,
  tail: string,
  airline: string,
  flights: readonly ExitFlightInput[],
  now = unixNow()
): ShopExitFlight | null {
  if (airline !== "UA" || flights.length === 0) return null;
  let exit: ShopExitFlight | null = null;
  try {
    exit = keepShopExit(db, tail, flights, now);
  } catch (err) {
    error(`Shop exit not kept for ${tail}`, err);
    return null;
  }
  reconcileFitLineListings(db, now, tail);
  return exit;
}

function keepShopExit(
  db: Database,
  tail: string,
  flights: readonly ExitFlightInput[],
  now: number
): ShopExitFlight | null {
  const exit = flights.some((f) => isFerryNumber(f.flight_number))
    ? shopExitOf(flights, exitStations(db))
    : null;
  if (!exit) {
    noteWithdrawnFerry(db, tail, flights, now);
    return null;
  }
  const roster = db
    .query(
      `SELECT uf.aircraft_type,
              (SELECT sp.aircraft FROM starlink_planes sp
               WHERE sp.TailNumber = uf.tail_number AND sp.airline = uf.airline LIMIT 1) AS listed_type
       FROM united_fleet uf WHERE uf.tail_number = ? AND uf.airline = 'UA'`
    )
    .get(tail) as { aircraft_type: string | null; listed_type: string | null } | null;
  if (!roster) return null;
  const family = normalizeAircraftType(roster.aircraft_type ?? roster.listed_type);
  // An exit from a line that counts nothing never replaces one from a line
  // that does, for as long as that exit can count, whether or not a
  // listing ties it yet: the sheet's listing or fit note often comes hours
  // after the ferry, and a reposition out of another station in between (a
  // UA3900s leg out of TPA or MCO) would have taken the exit it ties to.
  const keepsCounting = shopExitLineCounts(exit.station, family, exit.departsAt)
    ? ""
    : `AND NOT COALESCE(${MEASURED_STAMP_STANDS}, 0)`;
  // The first sighting of an exit keeps its time; a rescheduled ferry moves
  // only the departure, and a later move stops at SAME_EXIT_SECS past the
  // first sighting (or where it already stood): a ferry first seen further
  // ahead than that keeps its own time. A departure moved later takes the move
  // off what its clock has stood: that time now lies before the ferry.
  const res = db
    .query(
      `UPDATE united_fleet SET
         shop_exit_stood_secs = CASE WHEN ${SAME_EXIT}
           THEN MAX(0, shop_exit_stood_secs - MAX(0, ${MOVED_EXIT_AT} - shop_exit_at)) END,
         shop_exit_seen_at = CASE WHEN ${SAME_EXIT} THEN shop_exit_seen_at ELSE ?4 END,
         shop_exit_at = CASE WHEN ${SAME_EXIT} THEN ${MOVED_EXIT_AT} ELSE ?1 END,
         shop_exit_station = ?2, shop_exit_to = ?5, shop_exit_flight = ?6,
         shop_exit_family = ?7, shop_exit_withdrawn_at = NULL
       WHERE tail_number = ?8 AND airline = 'UA' ${keepsCounting}
       RETURNING shop_exit_seen_at AS seen`
    )
    .get(exit.departsAt, exit.station, SAME_EXIT_SECS, now, exit.to, exit.flight, family, tail) as {
    seen: number;
  } | null;
  if (res?.seen !== now) return null;
  info(
    `Shop exit seen: ${tail} (${family}) ${exit.flight} ${exit.station}-${exit.to} departing ${new Date(exit.departsAt * 1000).toISOString()}`,
    { tail, station: exit.station, family }
  );
  return exit;
}

/**
 * A good read of the sheet or of united.com ends a silence of both: what each
 * exit's clock stood in it is kept with the exit (shopExitEndSql). Called
 * before that read is recorded, in the same transaction, since the silence is
 * measured from the read before it (source-health.ts).
 */
export function creditShopExitSilence(db: Database, now = unixNow()): void {
  db.query(`UPDATE united_fleet ${creditSilenceSql("?1")}`).run(now);
}

/**
 * A lookup that lists legs past the stored ferry's time but not the ferry,
 * while the ferry is still well ahead, says it was cancelled or retimed off
 * the ferry block: the jet has not left the line, so its count ends now.
 */
function noteWithdrawnFerry(
  db: Database,
  tail: string,
  flights: readonly ExitFlightInput[],
  now: number
): void {
  const stored = db
    .query(
      `SELECT shop_exit_at FROM united_fleet
       WHERE tail_number = ? AND airline = 'UA' AND shop_exit_withdrawn_at IS NULL
         AND shop_exit_at > ?`
    )
    .get(tail, now + WITHDRAWN_MARGIN_SECS) as { shop_exit_at: number } | null;
  if (!stored) return;
  if (!flights.some((f) => f.departure_time >= stored.shop_exit_at)) return;
  db.query(
    "UPDATE united_fleet SET shop_exit_withdrawn_at = ? WHERE tail_number = ? AND airline = 'UA'"
  ).run(now, tail);
  info(`Shop exit withdrawn: ${tail}, its ferry no longer listed`, { tail });
}

// ?1 the departure, ?2 the station, ?3 the span one exit's sightings fall in.
const SAME_EXIT = `shop_exit_at IS NOT NULL AND shop_exit_station IS ?2
           AND ABS(shop_exit_at - ?1) <= ?3`;

const MOVED_EXIT_AT = "MIN(?1, MAX(shop_exit_at, shop_exit_seen_at + ?3))";

// The stored exit is from a line and type that count, not withdrawn, and
// can still count at ?4, the lookup's clock.
const MEASURED_STAMP_STANDS = `${shopExitLineSql("united_fleet")}
           AND shop_exit_withdrawn_at IS NULL
           AND ${shopExitEndSql("united_fleet", "?4")} > ?4`;

/** The exit as a reader is told it, from the stamp's own columns. */
export interface ShopExitFacts {
  station: string;
  to: string | null;
  flight: string | null;
  departsAt: number;
  /** Set only when a lookup made before the ferry was due no longer listed it. */
  withdrawnAt?: number;
  /** When the count ends (shopExitEndSql). Set only where that is later than
   * five days after the ferry: for a time neither source could be read. */
  endsAt?: number;
  /** Set only while neither can be: the last good read of either. `endsAt` is
   * then the latest day the count can end. */
  unreadSince?: number;
  /** Set only when the listing counted is our own fit-line listing
   * (fit-line-listing.ts): the sheet's fit note ties the exit, and the sheet
   * does not list the jet yet. */
  fitLine?: true;
}

/** shopExitColumnsSql's columns (sql/equipped.ts). */
export interface ShopExitColumns {
  /** 1 while the count stands on the listing's shop exit alone. */
  shop_exit: number;
  shop_exit_at: number | null;
  shop_exit_station: string | null;
  shop_exit_to: string | null;
  shop_exit_flight: string | null;
  shop_exit_withdrawn_at?: number | null;
  shop_exit_ends_at?: number | null;
  shop_exit_unread_since?: number | null;
  /** 1 where the listing is our own fit-line listing (shopExitFactColumnsSql). */
  shop_exit_fit_line?: number | null;
}

function exitFacts(r: Partial<ShopExitColumns>): ShopExitFacts | null {
  if (r.shop_exit_at == null || !r.shop_exit_station) return null;
  const late = (r.shop_exit_ends_at ?? 0) > r.shop_exit_at + SHOP_EXIT_STANDS_SECS;
  return {
    station: r.shop_exit_station,
    to: r.shop_exit_to ?? null,
    flight: r.shop_exit_flight ?? null,
    departsAt: r.shop_exit_at,
    ...(r.shop_exit_withdrawn_at != null ? { withdrawnAt: r.shop_exit_withdrawn_at } : {}),
    ...(late ? { endsAt: r.shop_exit_ends_at as number } : {}),
    ...(late && r.shop_exit_unread_since != null ? { unreadSince: r.shop_exit_unread_since } : {}),
    ...(r.shop_exit_fit_line === 1 ? { fitLine: true as const } : {}),
  };
}

/** The facts of a row's exit while the count stands on it alone; null otherwise. */
export function shopExitFactsOf(
  r: Partial<ShopExitColumns> | null | undefined
): ShopExitFacts | null {
  return r?.shop_exit === 1 ? exitFacts(r) : null;
}

/** The facts of an uncounted listing's exit whose count ended (shopExitEndedSql). */
export function shopExitTakenBackOf(
  r: Partial<ShopExitColumns> & { shop_exit_ended?: number }
): ShopExitFacts | null {
  return r.shop_exit_ended === 1 ? exitFacts(r) : null;
}

/**
 * The calendar day at the fit line: a 21:00 ferry out of Melbourne, FL on 6
 * Dec is a 6 Dec ferry, not the 7th it is in UTC. Day five and a correction
 * are dated the same way, so every date in a note is the station's.
 */
const stationDay = (e: Pick<ShopExitFacts, "station">, sec: number) =>
  airportLocalDate(e.station, sec) ?? new Date(sec * 1000).toISOString().slice(0, 10);

/** "ferry flight UA3875 from MLB (Melbourne, FL) to IAH on 2026-12-06" */
function exitPhrase(e: ShopExitFacts): string {
  const flight = e.flight ? `ferry flight ${e.flight}` : "a ferry flight";
  return `${flight} from ${stationPhrase(e.station)}${e.to ? ` to ${e.to}` : ""} on ${stationDay(e, e.departsAt)}`;
}

/** What the day a count ended or ends is to its ferry. */
function endPhrase(e: ShopExitFacts, site: string): string {
  if (e.endsAt === undefined) return "five days after that flight";
  return e.endsAt >= e.departsAt + SHOP_EXIT_LONGEST_SECS
    ? `${SHOP_EXIT_LONGEST_SECS / DAY_SEC} days after that flight`
    : `five days after that flight, not counting the time when neither the sheet nor ${site} could be read`;
}

/**
 * How a shop-exit count is told to a reader while it stands. It names both
 * sources and the day the count ends unless our checks catch up, or, while
 * neither source can be read, that its days stand still and the latest day
 * it can end. It promises only what the code does: the count ends on the clock unless our
 * own reads have confirmed the plane by then (a lasting count, 3 or 5 in
 * sql/equipped.ts), whether or not a read was made.
 */
export function shopExitNote(e: ShopExitFacts, site = "united.com"): string {
  const ends = stationDay(e, shopExitEndsAt(e));
  const phrase = endPhrase(e, site);
  const held =
    e.unreadSince === undefined
      ? null
      : `Neither the sheet nor ${site} could be read since ${stationDay(e, e.unreadSince)}, so the five days this count has from that flight stand still until one of them can, to ${ends} at the latest.`;
  if (e.fitLine) {
    return `Counted on two sources: the community fleet sheet's notes have this aircraft being fitted with Starlink at ${stationPhrase(e.station)}, and our flight data shows it leaving that installation line on ${exitPhrase(e)}. The sheet does not list it with Starlink yet, and our checks of ${site} have not confirmed Starlink on it; the site often lags an installation by a few days. ${held ? `${held} Once they are over, this count ends unless our checks have confirmed Starlink on it by then.` : `Unless our checks confirm Starlink on it by ${ends}, ${phrase}, this count ends then.`} If the sheet lists it meanwhile, that listing keeps it counted past that day unless our checks then read another provider, or no Wi-Fi, on it. Before then, the count is taken back at once if the sheet drops its note, or our checks read another provider on it after that flight.`;
  }
  return `Counted on two sources: the community fleet sheet lists this aircraft with Starlink, and our flight data shows it leaving the Starlink installation line on ${exitPhrase(e)}. Our checks of ${site} have not confirmed Starlink on it yet; the site often lags an installation by a few days. ${held ? `${held} Once they are over, the count is taken back unless our checks have confirmed Starlink on it by then.` : `If our checks still read another provider, or no Wi-Fi, on it on ${ends}, ${phrase}, the count is taken back.`}`;
}

/** When a shop-exit count ends: five days after the ferry's departure, later
 * for a time neither source could be read, or when the ferry was withdrawn. */
export function shopExitEndsAt(
  e: Pick<ShopExitFacts, "departsAt" | "withdrawnAt" | "endsAt">
): number {
  const end = e.endsAt ?? e.departsAt + SHOP_EXIT_STANDS_SECS;
  return e.withdrawnAt != null ? Math.min(e.withdrawnAt, end) : end;
}

/**
 * What the install log, the feed and the tail page say of a tail whose
 * shop-exit count was taken back. It says what our own checks had shown by
 * then, which shopExitEndedSql makes true: no clean Starlink read before the
 * end, whether or not a check was made.
 */
export function shopExitTakenBackNote(e: ShopExitFacts, site = "united.com"): string {
  const ended = stationDay(e, shopExitEndsAt(e));
  if (e.withdrawnAt != null && e.withdrawnAt === shopExitEndsAt(e)) {
    return `Correction (${ended}): we counted this aircraft on the community sheet's listing and our flight data showing it due to leave the Starlink installation line on ${exitPhrase(e)}. A later lookup, made before that flight was due, no longer listed it, so the count was taken back.`;
  }
  return `Correction (${ended}): we counted this aircraft on the community sheet's listing and our flight data showing it leave the Starlink installation line on ${exitPhrase(e)}. Our checks of ${site} had not read Starlink on it by ${ended}, ${endPhrase(e, site)}, so the count was taken back.`;
}

/** "Melbourne, FL for the 737 MAX 9, and Wichita, KS for the 737 MAX 8":
 * the lines that count, from OPEN_SHOP_EXIT_LINES, for the methodology page;
 * with `fitNote`, only those whose fit note ties an exit. */
export function shopExitLinesPhrase(only: { fitNote?: boolean } = {}): string {
  const byStation = new Map<string, string[]>();
  for (const l of OPEN_SHOP_EXIT_LINES.filter((l) => !only.fitNote || l.fitNote)) {
    byStation.set(l.station, [...(byStation.get(l.station) ?? []), aircraftName(l.family)]);
  }
  return [...byStation]
    .map(
      ([station, types]) => `${STATION_NAMES[station] ?? station} for the ${types.join(" and ")}`
    )
    .join(", and ");
}

/** shopExitTimelineColumnsSql's columns (sql/equipped.ts). */
export interface ShopExitTimelineColumns {
  shop_exit_counted_at?: number | null;
  shop_exit_confirmed_at?: number | null;
}

/**
 * A plane counted on its shop exit, as three dated facts: the ferry out of
 * the fit line, when we counted it, and when our checks of the airline's
 * site first read Starlink on it (null while they have not).
 */
export interface ShopExitTimeline {
  exit: ShopExitFacts;
  countedAt: number;
  confirmedAt: number | null;
}

/** The row's timeline, or null where its exit did not count it or the count
 * was taken back (shopExitTimelineColumnsSql leaves the stamp NULL then). */
export function shopExitTimelineOf(
  r: (Partial<ShopExitColumns> & ShopExitTimelineColumns) | null | undefined
): ShopExitTimeline | null {
  if (r?.shop_exit_counted_at == null) return null;
  const exit = exitFacts({ ...r, shop_exit_withdrawn_at: null });
  return exit
    ? { exit, countedAt: r.shop_exit_counted_at, confirmedAt: r.shop_exit_confirmed_at ?? null }
    : null;
}

/**
 * The one clock of a row or feed entry that tells a timeline: every day it
 * names, its own "found" day, a first flight and a first read among them, is
 * the fit line's local day (YYYY-MM-DD). Each instant then has one day on
 * the row, whichever sentence names it.
 */
export function shopExitDay(t: ShopExitTimeline, sec: number): string {
  return stationDay(t.exit, sec);
}

/**
 * The timeline's days (YYYY-MM-DD), each the fit line's local day, so the
 * three read in one clock and a late-evening ferry keeps its own day.
 * `departed` is false while the ferry is still ahead: our flight data lists
 * it up to a day and a half early, and the count starts then.
 */
export function shopExitTimelineDays(
  t: ShopExitTimeline,
  now = unixNow()
): { left: string; departed: boolean; counted: string; confirmed: string | null } {
  return {
    left: stationDay(t.exit, t.exit.departsAt),
    departed: t.exit.departsAt <= now,
    counted: stationDay(t.exit, t.countedAt),
    confirmed: t.confirmedAt != null ? stationDay(t.exit, t.confirmedAt) : null,
  };
}

/**
 * The feed's sentence for a timeline, in the third person an entry read far
 * from the site needs. The third fact is left out while our checks have not
 * read Starlink: the entry's own note says so.
 */
export function shopExitTimelineSentence(
  t: ShopExitTimeline,
  site = "united.com",
  now = unixNow()
): string {
  const d = shopExitTimelineDays(t, now);
  const flight = t.exit.flight ? `ferry flight ${t.exit.flight}` : "a ferry flight";
  const to = t.exit.to ? ` to ${t.exit.to}` : "";
  const left = `${d.departed ? "left" : "due to leave"} the Starlink installation line on ${flight}${to} on ${d.left}`;
  const confirmed = d.confirmed
    ? `; this tracker's checks of ${site} first read Starlink on it on ${d.confirmed}`
    : "";
  return `Timeline, in local dates at ${stationPhrase(t.exit.station)}: ${left}; counted by this tracker on ${d.counted}${confirmed}.`;
}

/** getLikelyShopExits' row, as far as its words need it. */
export interface LikelyShopExitColumns extends Partial<ShopExitColumns> {
  shop_exit_family?: string | null;
  read_starlink_at?: number | null;
}

/**
 * A plane seen leaving a fit line that no list names, as a reader is told it:
 * the ferry, the day it leaves the likely list unless a list names it first
 * (on a counted exit's clock, shopExitEndsAt), and our first Starlink read
 * since, if any. Every day is the fit line's own.
 */
export interface LikelyShopExit {
  exit: ShopExitFacts;
  readStarlinkAt: number | null;
}

export function likelyShopExitOf(r: LikelyShopExitColumns): LikelyShopExit | null {
  const exit = exitFacts({ ...r, shop_exit_withdrawn_at: null });
  return exit ? { exit, readStarlinkAt: r.read_starlink_at ?? null } : null;
}

/** The likely row's days (YYYY-MM-DD), each the fit line's local day. */
export function likelyShopExitDays(
  l: LikelyShopExit,
  now = unixNow()
): {
  left: string;
  departed: boolean;
  shownUntil: string;
  /** Neither source can be read, so `shownUntil` is the latest day, not the day. */
  atLatest: boolean;
  readStarlink: string | null;
} {
  return {
    left: stationDay(l.exit, l.exit.departsAt),
    departed: l.exit.departsAt <= now,
    shownUntil: stationDay(l.exit, shopExitEndsAt(l.exit)),
    atLatest: l.exit.unreadSince !== undefined,
    readStarlink: l.readStarlinkAt != null ? stationDay(l.exit, l.readStarlinkAt) : null,
  };
}

/**
 * The lines whose exits make a plane likely, each with its record: "737 MAX 9s
 * from Melbourne, FL: 20 of 21; 737 MAX 8s from Wichita, KS: 5 of 6". A
 * closed line makes no plane likely, so it is left out. The figures cover
 * SHOP_EXIT_RECORD's days, which the text around them has to give.
 */
export function shopExitRecordsPhrase(): string {
  return OPEN_SHOP_EXIT_LINES.map(
    (l) =>
      `${aircraftName(l.family)}s from ${STATION_NAMES[l.station] ?? l.station}: ${l.record.starlink} of ${l.record.of}`
  ).join("; ");
}

/** Those records added up: how many planes, and on how many our checks read Starlink. */
export function shopExitRecordTotal(): { starlink: number; of: number } {
  return OPEN_SHOP_EXIT_LINES.reduce(
    (t, { record }) => ({ starlink: t.starlink + record.starlink, of: t.of + record.of }),
    { starlink: 0, of: 0 }
  );
}
