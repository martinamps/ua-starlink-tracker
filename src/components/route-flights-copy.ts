/**
 * Wording and tones for the "every flight on this route" board, shared by the
 * server-rendered route page and the planner's browser bundle so the two
 * never phrase a row differently. No JSX: browser bundles import it.
 */
import type {
  AssignedStarlink,
  RouteFleetShare,
  RouteFlightAssignment,
  RouteFlightBoard,
  RouteFlightRow,
} from "../api/route-flights";
import { UNLIKELY, usualPlaneBrief } from "../client/usual-plane";
import { flightLabel, fmt, noStarlinkPlaneSeen, probTier, weekdayName } from "./ui/format";
import { LIKELY_LABEL, type ListedDoubt } from "./ui/listed-doubt";
import { PROB_TIER_TONE, type Tone } from "./ui/tone-classes";

/** The assigned plane's answer in words, where it isn't Starlink. */
const NOT_STARLINK: Partial<Record<AssignedStarlink, string>> = {
  none: "No Starlink",
  unknown: "Not checked yet",
};

/** The plane's own page's word for one the sheet lists and our checks don't confirm. */
const UNCONFIRMED = "Not confirmed";

export function assignedWords(a: RouteFlightAssignment): string {
  if (a.probably) return "Probably Starlink (listed, not yet verified)";
  if (a.planned) return "Starlink planned (listed, not confirmed)";
  if (a.likely) return LIKELY_LABEL;
  if (a.unconfirmed) return "Not confirmed to have Starlink";
  return NOT_STARLINK[a.starlink] ?? "Starlink";
}

export function assignedTone(a: RouteFlightAssignment | null | undefined): Tone {
  if (a?.probably || a?.likely) return "info";
  if (a?.unconfirmed) return "warn";
  return a && a.starlink in NOT_STARLINK ? "neutral" : "success";
}

/** A row's group, listed first to last: regulars, flights not seen on the
 * asked weekday, one-offs, numbers that no longer fly the leg. */
export function rankGroup(r: RouteFlightRow): number {
  if (r.not_seen_since) return 3;
  if (!r.established) return 2;
  return r.operates_on_date === false ? 1 : 0;
}

/** What a forecast is ranked on. One that reads "Unlikely" stands after every
 * flight with odds, and before those with none we can give. */
export const rankForecast = (r: Pick<RouteFlightRow, "probability" | "usual_plane">): number =>
  r.usual_plane ? 1e-6 : (r.probability ?? -1);

/** The big cell: the assigned plane's answer, else the forecast. */
export function oddsCell(row: RouteFlightRow): string {
  const a = row.assignment;
  if (a?.probably) return "Probably";
  if (a?.planned) return "Planned";
  if (a?.likely) return "Likely";
  if (a?.unconfirmed) return UNCONFIRMED;
  if (a) return NOT_STARLINK[a.starlink] ?? "Starlink";
  return forecastCell(row);
}

/** The forecast in the cell's words: "93%", or "Unlikely" in place of odds. */
export const forecastCell = (row: RouteFlightRow): string =>
  row.usual_plane ? UNLIKELY : row.odds_label;

export function oddsTone(row: RouteFlightRow): Tone {
  const a = row.assignment;
  if (a) return assignedTone(a);
  // A forecast for a flight we no longer see is no good news in green.
  if (row.usual_plane) return PROB_TIER_TONE.unlikely;
  return row.enough_history && row.probability !== null && !row.not_seen_since
    ? PROB_TIER_TONE[probTier(row.probability)]
    : "neutral";
}

/** "53 recent flights", kept on one line: the plain count. That the latest
 * count most is said in the board's note and the history card; as "weighted
 * to recent" beside the count, no first-time reader followed it. A row with
 * nothing weighed says "too few flights" rather than "0 recent flights". Not
 * "no flights logged": a departure can be logged on the route and still leave
 * nothing to weigh (DEN-COS UA6038 read "last seen 7:11 PM" with one departure
 * logged). */
export function recentFlights(r: Pick<RouteFlightRow, "n_observations" | "n_planned">): string {
  const n = r.n_observations ?? 0;
  if (n === 0) return "too few flights on this route yet";
  return flightsWeighed(n, r.n_planned).replaceAll(" ", "\u00a0");
}

/** "3 recent flights", or "1 recent flight and 2 assigned" where `planned` of
 * the `n` are still to leave with a plane down to fly them. */
export function flightsWeighed(n: number, planned = 0): string {
  const flown = n - planned;
  return `${fmt(flown)} recent flight${flown === 1 ? "" : "s"}${planned ? ` and ${fmt(planned)} assigned` : ""}`;
}

/** "mainline 737/787 fleet, per Alaska": a band's share, and whose count it is. */
export const fleetLabel = (f: RouteFleetShare): string =>
  `${f.band} fleet${f.per ? `, per ${f.per}` : ""}`;

/** "its flights and Alaska's chart": a leg's own departures, the rest priced
 * at the airline's chart. */
export const flownLabel = (f: NonNullable<RouteFlightRow["flown_share"]>): string =>
  `its flights and ${f.per}'s chart`;

/** What the forecast rests on, under the big cell. */
export function oddsBasis(row: RouteFlightRow): string {
  // The line under the list says that planes can be swapped.
  if (row.usual_plane) return usualPlaneBrief({ ...row.usual_plane, may_change: undefined });
  if (row.usual_probability !== undefined) {
    return `no Starlink plane so far, usually ${flightLabel(row.usual_probability, row.n_observations)}`;
  }
  if (row.fleet_share) return fleetLabel(row.fleet_share);
  if (row.flown_share) return flownLabel(row.flown_share);
  return row.basis === "aircraft_type" ? "by type" : recentFlights(row);
}

/** A row's one marker, when it has one. */
export function rowMarker(row: RouteFlightRow, board: RouteFlightBoard): string | null {
  if (!row.established) return "seen once";
  if (row.operates_on_date === false && board.weekday) return `not seen ${board.weekday}`;
  return null;
}

/** One mark on a verified assignment, explained once in the legend. */
export const VERIFIED_MARK = "✓";
export const VERIFIED_LEGEND = `${VERIFIED_MARK} Starlink confirmed on that plane.`;

export function assignmentPill(row: RouteFlightRow): string | null {
  const a = row.assignment;
  if (!a) return null;
  return a.starlink === "verified" ? `${a.label} ${VERIFIED_MARK}` : a.label;
}

/** "Tue Dec 29 only: Starlink", on a list for no one day: what the next
 * plane has, after the one day it is for. */
export function nextPlane(row: RouteFlightRow): string | null {
  const a = row.assignment;
  if (!a) return null;
  const cell = oddsCell(row);
  const has = cell.includes("Starlink") ? cell : `Starlink ${cell.toLowerCase()}`;
  return `${a.label.split(" · ")[0]} only: ${has}`;
}

/** The row's aircraft: the assigned plane's own type when it is known, else
 * the types the flight usually flies on this leg. The usual types are history,
 * so beside a tail of another type (UA5496, usually a CRJ550, on United's first
 * CRJ450) they read as that plane's type, which it isn't. */
export function rowAircraft(row: RouteFlightRow): string[] {
  const own = row.assignment?.aircraft_name;
  return own ? [own] : row.aircraft_types;
}

export function hasVerifiedRow(board: RouteFlightBoard): boolean {
  return board.flights.some((f) => f.assignment?.starlink === "verified");
}

/** The board's empty state, or null when it has rows. */
export function emptyBoardMessage(board: RouteFlightBoard): string | null {
  if (board.flights.length > 0) return null;
  return board.starlink_unseen ? noStarlinkPlaneSeen(board.airline) : "No nonstop seen this week.";
}

/** The board without the numbers that no longer fly the leg: what a sentence
 * about a reader's choice of nonstops speaks of. */
export const stillFlying = (board: RouteFlightBoard): RouteFlightBoard => ({
  ...board,
  flights: board.flights.filter((f) => !f.not_seen_since),
});

/** The board's flights with a Starlink plane assigned that hasn't left yet,
 * soonest first: what the route's description and lead sentence count. A plane
 * we haven't checked is none of them. */
export function upcomingStarlink(
  board: RouteFlightBoard
): ({ fn: string; t: number } & ListedDoubt)[] {
  return board.flights
    .flatMap((f) =>
      f.assignment && !f.assignment.past && !(f.assignment.starlink in NOT_STARLINK)
        ? [
            {
              fn: f.flight_number,
              t: f.assignment.departure_time,
              ...(f.assignment.probably ? { probably: true as const } : {}),
              ...(f.assignment.likely ? { likely: true as const } : {}),
              ...(f.assignment.planned ? { planned: true as const } : {}),
            },
          ]
        : []
    )
    .sort((a, b) => a.t - b.t);
}

/** The row with the best odds printed as a figure, among flights whose next
 * departure has no plane assigned yet: an assigned row's big cell already
 * answers for it, and "None" or "Depends on aircraft" is no figure to quote.
 * A figure priced by aircraft type ("~>99%") counts: a new flight with no
 * history of its own can be the route's best bet. */
export function bestOddsRow(board: RouteFlightBoard): RouteFlightRow | null {
  let best: RouteFlightRow | null = null;
  for (const f of stillFlying(board).flights) {
    if (f.assignment && !f.assignment.past) continue;
    if (f.probability === null || f.probability <= 0 || f.usual_plane) continue;
    if (!/^~?[<>≥]?\d/.test(f.odds_label)) continue;
    if (!best || f.probability > (best.probability ?? 0)) best = f;
  }
  return best;
}

/** "St. Kitts (SKB)": the origin as the server named it, else its code. */
export const originPlace = (board: Pick<RouteFlightBoard, "origin" | "origin_city">): string =>
  board.origin_city ? `${board.origin_city} (${board.origin})` : board.origin;

/** The row's next plane is known to have Starlink: it stands above any odds (rankOdds). */
export const onStarlinkPlane = ({ assignment: a }: RouteFlightRow): boolean =>
  !!a && !a.past && !(a.starlink in NOT_STARLINK);

/** How a board's rows are ordered (rankOdds). Starlink planes are named only
 * where a row has one: over a list of odds alone, "flights with a Starlink
 * plane first" had readers take the top flight for one of them. On a chosen
 * day the surest of several stand first (planeDoubt), so their times jump. */
export function boardOrder(rows: readonly RouteFlightRow[], date: string | null): string {
  const planes = rows.filter(onStarlinkPlane).length;
  if (rows.length === 1) return "";
  if (!planes) return ", best odds first";
  return `, ${date && planes > 1 ? "the surest Starlink planes" : "flights with a Starlink plane"} first, then by odds`;
}

/** The line under a list's heading. `place`: whose clock its times are on. */
export function boardLine(board: RouteFlightBoard, place: string): string {
  const n = board.flights.length;
  const head = `${fmt(n)} ${board.airline} nonstop${n === 1 ? "" : "s"} seen on this route in the past week${boardOrder(board.flights, board.date)}. ${board.utc_times ? "Times in UTC" : `Times local to ${place}`}.`;
  return board.date && board.flights.some((f) => f.operates_on_date === false)
    ? `${head} Flights not seen on a ${weekdayName(board.date)} are listed last.`
    : head;
}

/** The route page's: its rows give the leaving times alone. */
export const boardDek = (board: RouteFlightBoard): string => boardLine(board, originPlace(board));
