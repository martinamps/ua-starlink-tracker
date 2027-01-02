/**
 * /route-planner: list every nonstop on the pair first (/api/route-flights),
 * then ask /api/plan-route and draw each itinerary as a path of legs colored
 * by their Starlink odds. The search lives in ?origin=&destination= rather
 * than /route-planner/O/D: that path is the route page, and it 404s for pairs
 * without data, so a reload would lose the search.
 */
import type { RouteFlightBoard, RouteFlightRow } from "../api/route-flights";
import {
  everyLegReadsYes,
  legReadsYes,
  shownAtLeastOne,
  shownJoint,
  shownLegProbability,
} from "../components/itinerary-odds";
import { onStarlinkPlane, rankForecast, rankGroup } from "../components/route-flights-copy";
import {
  capitalize,
  flightLabel,
  formatDuration,
  monthDay,
  noStarlinkPlaneSeen,
  probLabel,
  probTier,
  seenOnDays,
  weekdayName,
} from "../components/ui/format";
import { isoDateDaysAgo, unixNow } from "../database/sql/windows";
import type { PlanVia } from "../observability/view-words";
import { orList, placeCodeAirports } from "../utils/airport-aliases";
import { unusedDateNote } from "../utils/board-date";
import { readRoutePair } from "../utils/typed-route";
import type { AirportBox, attachAirportBox } from "./airport-picker";
import { esc } from "./esc";
import { HINT_ERROR, HINT_PLAIN } from "./hint-classes";
import { renderRouteFlights } from "./route-flights";
import { setAddress } from "./set-address";
import { ANSWER_TIMEOUT_MS, inTime } from "./timed-fetch";
import { UNLIKELY, type UsualPlane, usualPlaneBrief } from "./usual-plane";
import {
  arrivedFresh,
  arrivedPlanView,
  countPlanView,
  onceLookedAt,
  planFound,
} from "./view-count";

interface Leg {
  /** Usual local times at each end ("8:15 AM"), when on record. */
  typical_departure?: string;
  typical_arrival?: string;
  /** Days from the local date it leaves on to the one it lands on, when not the same. */
  arrival_day_offset?: number;
  /** Origin-local date the leg flies, on a dated search. */
  date?: string;
  /** "usual" once seen on 3 days; else the times are one or two sightings. */
  time_basis?: "usual" | "next" | "last_seen";
  days_seen?: number;
  /** False when the flight was logged, but never on `date`'s weekday. */
  runs_on_date?: boolean;
  /** True: the times are `date`'s own. False: `date`'s schedule is in, and no Starlink plane has the flight. */
  seen_on_date?: boolean;
  usual_probability?: number;
  odds_note?: string;
  route: string;
  flight_number: string;
  probability: number;
  confidence: string;
  n_observations: number;
  /** Those of them still to leave, on the plane down to fly them. */
  n_planned?: number;
  /** Flying time; null when unknown, so the itinerary's totals are null too. */
  duration_hours?: number | null;
  /** On a dated search: the leg's plane is assigned and verified Starlink. */
  confirmed?: boolean;
  /** Its flight page says "Unlikely" in place of odds, and why. */
  usual_plane?: UsualPlane;
  /** This host's answer page for the flight, dated when the search was. */
  page?: string;
}

interface Itinerary {
  legs: Leg[];
  via: string[];
  coverage: "full" | "partial";
  joint_probability: number;
  at_least_one_probability: number;
  total_flight_hours?: number | null;
  /** Σ leg odds × leg hours, a leg on a plane known to have no Starlink left
   * out: with total_flight_hours, the figure the list is ranked by. */
  expected_starlink_hours?: number | null;
  /** "same_day": each connection leaves after the previous leg usually lands. */
  schedule?: "same_day" | "unknown";
  connection_minutes?: Array<number | null>;
  /** Door to door, connections included; null when the legs' times aren't known. */
  elapsed_hours?: number | null;
}

interface Baseline {
  duration_hours?: number;
  duration_source?: "great_circle" | "sparse_history" | string;
  /** No Starlink plane seen on the nonstop this week: `probability` is no odds of it. */
  starlink_unseen?: boolean;
  probability: number;
  /** 0 when `probability` is a fleet share; absent from an answer cached before the key. */
  n_observations?: number;
  /** false: the nonstop it names was seen on one day only (the route board's "seen once"). */
  established?: boolean | null;
  /** As a leg's. */
  usual_plane?: UsualPlane;
  /** Today's nonstops on record were all due to leave by now. */
  departed?: true;
  /** On a dated search, what the figure reads for that day: its assigned plane, or installs by then. */
  on_date?: {
    date: string;
    basis: "starlink" | "no_starlink" | "unassigned" | "projected";
    tail?: string;
    /** `tail` is on the community sheet's list, and our checks don't confirm it. */
    unconfirmed?: true;
  };
}

/** /api/plan-route's body, as far as the page draws it. */
export interface PlanBody {
  itineraries?: Itinerary[];
  baseline?: Baseline | null;
  message?: string;
  /** The API's refusal of the search itself (an airport it does not know). */
  error?: string;
  /** The airline has moved many flight numbers to other routes by the searched
   * day, and a flight listed may be one of them: said in place of scheduleNote. */
  moved_note?: string;
  /** Sent, null included, once both airports are on record and the trip was planned. */
  page?: unknown;
}

/** Said above the whole answer, the nonstop list included (unusedDateNote, moved_note, scheduleNote). */
export const dateNoteHtml = (note: string | null | undefined): string =>
  note ? `<p class="mb-6 text-sm text-secondary text-pretty">${esc(note)}</p>` : "";

const TIER_COLOR = {
  likely: "var(--color-success)",
  maybe: "var(--color-warn)",
  unlikely: "var(--color-neutral)",
} as const;
const probColor = (p: number) => TIER_COLOR[probTier(p)];
const isLikely = (p: number) => probTier(p) === "likely";

const fmtHours = (h: number) => (h >= 1 ? `${h.toFixed(1)}h` : `${Math.round(h * 60)}m`);

function probBars(prob: number, color: string): string {
  const filled = Math.max(1, Math.round(prob * 5));
  let html = `<span class="prob-bars" style="color:${color}">`;
  for (let i = 1; i <= 5; i++) {
    html += `<span class="prob-bars__bar${i > filled ? " prob-bars__bar--off" : ""}"></span>`;
  }
  return `${html}</span>`;
}

/** The page path the API vouched for, re-checked so a stray value can't become an off-site link. */
const LEG_PAGE =
  /^\/check-flight\/[A-Z0-9]{3,8}(\/\d{4}-\d{2}-\d{2})?(\?origin=[A-Z0-9]{3}&destination=[A-Z0-9]{3})?$/;

/**
 * The leg's flight number, as a link to its answer page when the API sent one:
 * that page holds the plane-swap answer and the calendar watch.
 */
function legFlight(leg: Leg): string {
  const fn = esc(leg.flight_number);
  if (!leg.page || !LEG_PAGE.test(leg.page)) return fn;
  return `<a href="${esc(leg.page)}" class="leg-link"><span>${fn}<span class="sr-only"> flight details</span></span><span aria-hidden="true" class="text-accent">›</span></a>`;
}

function renderLeg(leg: Leg): string {
  const p = shownLegProbability(leg);
  const color = probColor(p);
  const [from, to] = leg.route.split("-").map(esc);
  // An assigned verified plane reads as its flight page reads it.
  const usual = leg.usual_plane;
  const label = legReadsYes(leg)
    ? "Yes"
    : usual
      ? UNLIKELY
      : flightLabel(leg.probability, leg.n_observations);
  const any = leg.flight_number === "(any)";
  const planned = leg.n_planned ?? 0;
  const seen = leg.n_observations - planned;
  const checks = `${seen} check${seen === 1 ? "" : "s"}${planned ? `, ${planned} assigned` : ""}${leg.confidence === "low" ? " · low confidence" : ""}`;
  const basis = any
    ? "We know no flight here that connects. Find one before you count on this trip."
    : leg.confirmed
      ? "Starlink plane assigned · planes can be swapped"
      : usual
        ? capitalize(usualPlaneBrief(usual))
        : leg.usual_probability !== undefined
          ? `Usually ${flightLabel(leg.usual_probability, leg.n_observations)}, based on ${checks}`
          : leg.seen_on_date === false
            ? `Its usual odds, based on ${checks}`
            : `Based on ${checks}`;
  const route = `<span class="text-muted">${from} → ${to}</span>`;
  const edge = any ? "var(--color-border)" : color;
  return `<div class="flex items-center justify-between py-2 border-l-2 pl-3 ml-1" style="border-color:${edge}"><div class="text-sm"><div class="font-mono text-secondary">${any ? "" : `${legFlight(leg)} `}${route}</div><div class="text-xs text-muted">${basis}</div></div><div class="flex items-center gap-2">${probBars(p, color)}<span class="text-xs min-w-10 text-right tabular-nums" style="color:${color}">${label}</span></div></div>`;
}

const TIMING_ROW = "text-xs text-muted pl-3 ml-1";

/** The day a leg lands on, by arrival_day_offset; nothing is said of its own. */
const LANDS_ON: Partial<Record<number, string>> = {
  [-1]: " the day before",
  1: " the next day",
  2: " two days later",
};

/**
 * The leg's times, dated when it flies on another day than the trip starts.
 * "Usually" only for a time seen on several days, as the route board says it,
 * and never for the day's own time; a flight never seen on the leg's weekday
 * says that too, and one no Starlink plane is down for that day says what
 * that leaves open.
 */
function legTimes(leg: Leg, tripDate: string | undefined): string {
  if (!leg.typical_departure) return "";
  const day = leg.date && leg.date !== tripDate ? esc(monthDay(leg.date)) : "";
  const landsOn = LANDS_ON[leg.arrival_day_offset ?? 0] ?? "";
  const lands = leg.typical_arrival ? `, lands ${esc(leg.typical_arrival)}${landsOn}` : "";
  // Beside the day it lands on, its own day stands with the hour it leaves.
  const [leavesOn, dated] = !day ? ["", ""] : landsOn ? [` on ${day}`, ""] : ["", ` · ${day}`];
  const own = leg.seen_on_date === true;
  const thin = !own && leg.time_basis !== undefined && leg.time_basis !== "usual";
  const seen = thin ? ` · ${seenOnDays(leg.days_seen)}` : "";
  // runs_on_date is only sent beside the leg's date.
  const off =
    leg.runs_on_date === false ? ` · not seen on ${weekdayName(leg.date as string)}s` : "";
  const said = leg.odds_note
    ? esc(leg.odds_note)
    : leg.seen_on_date === false && leg.date
      ? `No Starlink plane is assigned to it on ${esc(monthDay(leg.date))} so far. It may fly on another plane, or not at all.`
      : "";
  const unassigned = said ? `<div class="${TIMING_ROW}">${said}</div>` : "";
  return `<div class="${TIMING_ROW}">${own || thin ? "L" : "Usually l"}eaves ${esc(leg.typical_departure)}${leavesOn}${lands}${dated}${seen}${off}</div>${unassigned}`;
}

/**
 * Time on the ground before leg `i`: the planner only shows a connection that
 * leaves after the previous leg usually lands, and says so when it can't tell.
 */
function connectionRow(it: Itinerary, i: number): string {
  if (i === 0 || it.legs[i].flight_number === "(any)" || it.legs[i - 1].flight_number === "(any)") {
    return "";
  }
  const hub = esc(it.legs[i].route.split("-")[0]);
  const minutes = it.connection_minutes?.[i - 1];
  if (typeof minutes === "number") {
    return `<div class="${TIMING_ROW}">${formatDuration(minutes * 60) ?? "0m"} to connect in ${hub}</div>`;
  }
  return `<div class="${TIMING_ROW}">Connection time in ${hub} not on record: check the flights connect</div>`;
}

function legRows(it: Itinerary): string {
  const tripDate = it.legs.find((l) => l.date)?.date;
  return it.legs
    .map((leg, i) => `${connectionRow(it, i)}${renderLeg(leg)}${legTimes(leg, tripDate)}`)
    .join("");
}

function flightPath(legs: Leg[]): string {
  const node = (filled: boolean, color: string) =>
    `<span class="flight-path__node${filled ? " flight-path__node--filled" : ""}" style="color:${color}"></span>`;
  const path = legs.map((leg, i) => {
    const p = shownLegProbability(leg);
    const color = probColor(p);
    const live = isLikely(p);
    const next = legs[i + 1];
    const end = !next
      ? color
      : live && isLikely(shownLegProbability(next))
        ? TIER_COLOR.likely
        : TIER_COLOR.unlikely;
    return `${i ? "" : node(true, color)}<span class="flight-path__line${live ? " flight-path__line--live" : ""}" style="color:${color}"></span>${node(!next, end)}`;
  });
  return `<div class="flight-path">${path.join("")}</div>`;
}

/**
 * Starlink time against flying time, read from the legs as shown, like the
 * headline: a leg that says Yes counts all its hours. No percent stands beside
 * the headline's: of two, readers couldn't tell which was their chance. One
 * flight has Starlink all the way or not at all, so its card gives its hours
 * alone. The list is still ranked by the API's expected_starlink_hours, which
 * keeps the swap allowance on confirmed legs.
 */
function starlinkTime(it: Itinerary): string {
  const total = it.total_flight_hours;
  if (typeof total !== "number" || total <= 0) return "";
  const flying = `~${fmtHours(total)} flying`;
  if (everyLegReadsYes(it.legs)) return `${flying}, all on Starlink planes`;
  if (it.legs.length === 1) return flying;
  if (typeof it.expected_starlink_hours !== "number") return "";
  if (it.legs.some((l) => typeof l.duration_hours !== "number")) return "";
  // The API's hours, which leave out a leg on a plane known to have no
  // Starlink, and the swap allowance of each leg that says Yes.
  const expected = it.legs.reduce(
    (sum, l) => sum + (shownLegProbability(l) - l.probability) * (l.duration_hours ?? 0),
    it.expected_starlink_hours
  );
  return `~${fmtHours(expected)} of ${flying} expected on Starlink`;
}

function renderItinerary(it: Itinerary): string {
  const { legs, via = [] } = it;
  const hours = starlinkTime(it);
  // A flight that hardly ever has it makes no trip of Starlink all the way.
  const full = it.coverage === "full" && (legs.length === 1 || !legs.some((l) => l.usual_plane));
  const direct = via.length === 0;
  const origin = esc(legs[0].route.split("-")[0]);
  const dest = esc(legs[legs.length - 1].route.split("-")[1]);
  // Read from the legs as shown, so a leg that says Yes counts as one.
  const headerP = full ? shownJoint(legs) : shownAtLeastOne(legs);
  // A nonstop is one flight: its own number, a share until it has history.
  const headerPct =
    full && everyLegReadsYes(legs)
      ? "Yes"
      : headerP === 0 && legs.some((l) => l.usual_plane)
        ? UNLIKELY
        : legs.length === 1
          ? flightLabel(headerP, legs[0].n_observations)
          : probLabel(headerP);
  const headerLabel = full ? (direct ? "Starlink" : "all legs") : "at least one leg";
  const headerColor = probColor(headerP);
  // The line below gives the hours in the air; how long the trip takes is what
  // a connection is traded against the nonstop by.
  const time =
    typeof it.elapsed_hours === "number"
      ? ` · ~${fmtHours(it.elapsed_hours)} total trip`
      : typeof it.total_flight_hours === "number"
        ? ` · ${fmtHours(it.total_flight_hours)} flying`
        : "";
  const badge = direct
    ? '<span class="text-xs text-accent">Nonstop</span>'
    : `<span class="text-xs text-muted">via <span class="font-mono">${via.map(esc).join("→")}</span> · ${via.length} stop${via.length > 1 ? "s" : ""}${time}</span>`;
  const airports = `<span>${origin}</span>${via.map((v) => `<span class="text-center flex-1">${esc(v)}</span>`).join("")}${direct ? '<span class="flex-1"></span>' : ""}<span>${dest}</span>`;
  return `<div class="itin-card bg-surface border border-subtle rounded-lg p-4 mb-3 hover:border-accent/50 transition-colors"><div class="flex items-center justify-between mb-3">${badge}<div class="font-display text-right" style="color:${headerColor}">${headerPct} <span class="text-xs text-muted font-normal">${headerLabel}</span></div></div>${hours && `<div class="text-xs text-muted mb-3">${hours}</div>`}<div class="mb-3"><div class="flex items-center gap-2 text-xs font-mono text-muted mb-1">${airports}</div>${flightPath(legs)}</div><div class="space-y-1">${legRows(it)}</div></div>`;
}

/** The nonstop every connection is traded against: without it a 9h two-stop
 * at 94% reads as strictly better than a 5.7h nonstop. Under a list of the
 * nonstops it gives the hours alone: each has its odds and its plane there, and
 * one flight's "~90%" beside five that say "Starlink" reads as a doubt. */
function baselineHtml(b: Baseline | null | undefined, listed: boolean): string {
  if (!b || typeof b.duration_hours !== "number") return "";
  const hours = `~${fmtHours(b.duration_hours)}`;
  const seen =
    b.duration_source === "sparse_history"
      ? "only occasionally"
      : b.established === false
        ? "once this week"
        : "";
  const said = b.starlink_unseen
    ? `${esc(noStarlinkPlaneSeen("United"))} Nonstop flying time: ${hours}.`
    : b.duration_source === "great_circle"
      ? `No United nonstop on this pair, so every option connects (${hours} straight-line for reference).`
      : b.departed
        ? "Today's nonstops that we know of were due to leave already."
        : `Nonstop${seen && ` seen ${seen} (may not run on your date)`}: ${listed ? "" : b.usual_plane ? `Starlink unlikely (${esc(usualPlaneBrief(b.usual_plane))}) · ` : `~${flightLabel(b.probability, b.n_observations ?? 1)} Starlink · `}${hours} flying${listed ? "" : baselineDay(b)}`;
  return `<div class="text-xs text-muted mb-3 leading-relaxed">${said}</div>`;
}

/** The nonstop's plane on the searched day, as its dated flight page names it. */
function baselineDay(b: Baseline): string {
  const d = b.on_date;
  if (!d || d.basis === "projected") return "";
  const plane =
    d.basis === "starlink"
      ? "a Starlink plane is assigned"
      : d.basis === "unassigned"
        ? "no Starlink plane so far"
        : `on ${esc(d.tail ?? "a plane")}, ${d.unconfirmed ? "not confirmed to have Starlink" : "no Starlink so far"}`;
  return ` · ${esc(monthDay(d.date))}: ${plane}`;
}

/** Said where the schedule's line stands: four of four readers of a plan with
 * no date took the list for their own day until a second look, and about one
 * trip with a stop in four can't be flown on a given day. */
const NO_DATE =
  "No date chosen, so these are usual times and odds, and a flight may not run every day. Add your date above for that day's flights.";

/** Rows of a day this close may lack a plane because the airline runs none
 * with Starlink there, not because its schedule is still to come. */
const SCHEDULE_DAYS = 2;

/** Days are counted as in the western US, a third of a day behind UTC: in its
 * evening, when UTC is a day on, the readers' tomorrow is still tomorrow. */
const US_WEST = 0.33;

/** A flight with a Starlink plane this seldom (the planner's own floor,
 * MIN_LEG_PROBABILITY) shows none on most days, whatever has come in. */
const SELDOM = 0.3;

/** A leg of a trip, or a nonstop's row. */
type Listed = Pick<Leg, "seen_on_date" | "usual_probability" | "usual_plane"> &
  Partial<Pick<RouteFlightRow, "assignment">> & { probability: number | null };

/** On the day's schedule, or known to be missing from it. */
const isIn = (f: Listed): boolean =>
  (f.assignment ?? f.seen_on_date ?? f.usual_probability) !== undefined;

/** Its hours of the day aren't in: it shows its usual time, and may not fly. */
const waits = (f: Listed): boolean => !isIn(f) && !f.usual_plane && (f.probability ?? 0) >= SELDOM;

/**
 * Said above the whole answer while the searched day's schedule is still to
 * come: its times and odds are what each flight usually has.
 *
 * A day comes in plane by plane and hour by hour. Once any flight listed is on
 * it, the note says that we have part of it, for as long as another waits. One
 * that waits is enough: a trip needs each of its flights. The day named is the
 * searched one where a flight of it waits, else the day after, on which a
 * later leg can fly. For today and tomorrow, some of whose hours are always
 * in, the note never says that we have none, and a nonstop without a plane is
 * no sign of a gap: on most, no Starlink plane is assigned.
 *
 * An answer of nonstops alone has no legs to tell by, and Alaska's have no
 * day: with no plane on any of them, the note waits for a day beyond any
 * schedule.
 *
 * `date` is the day searched for, "" for none. It is asked for because the
 * answer can't always tell: the board is null when its request fails or an
 * airport's time zone isn't known, and a leg without a known time has no day
 * on a dated search either.
 */
export function scheduleNote(
  itins: Itinerary[],
  board: Pick<RouteFlightBoard, "date" | "flights"> | null,
  date: string,
  nowSec = unixNow()
): string | null {
  const rows = board?.flights ?? [];
  if (!date) return itins.length || rows.length ? NO_DATE : null;
  const legs = itins.flatMap((it) => it.legs);
  const part = [...legs, ...rows].some(isIn);
  const isAfter = (day: string, days: number) => day > isoDateDaysAgo(US_WEST - days, nowSec);
  const day =
    (isAfter(date, part ? 1 : SCHEDULE_DAYS) &&
      rows.some((r) => !part || (waits(r) && !rankGroup(r))) &&
      date) ||
    legs
      // A leg after the date line can leave on the day before the searched one.
      .flatMap((l) => (!part || waits(l) ? (l.date! < date ? date : l.date) : []))
      .sort()[0];
  if (!day) return null;
  const only = part || !isAfter(day, 1);
  return `We ${only ? "have only part of" : "don't have"} the ${monthDay(day)} schedule ${
    only
      ? "so far. A flight with no plane assigned shows its usual time"
      : "yet. Times and odds are what each flight usually has"
  }, so check that it flies that day before you book.`;
}

/**
 * Points from the nonstop list down to a trip with a stop, where that trip's
 * odds of Starlink on every flight beat each nonstop's. The plan puts a
 * nonstop worth taking first, so elsewhere the list is of poor ones, and on a
 * phone it fills the screen: readers took its best and saw no connection.
 */
export function stopLine(
  plan: PlanBody | "lost" | "refused",
  board: Pick<RouteFlightBoard, "date" | "flights">
): string {
  const [first] = (typeof plan === "object" && plan.itineraries) || [];
  if (!first?.via.length || first.coverage !== "full") return "";
  if (first.legs.some((l) => l.usual_plane)) return "";
  const p = shownJoint(first.legs);
  // A plane of the next days is no answer to a search for no day.
  const beaten = (r: RouteFlightRow) => (board.date && onStarlinkPlane(r)) || rankForecast(r) >= p;
  if (board.flights.some(beaten)) return "";
  const n = first.legs.length;
  return `<p class="mt-2 text-sm"><a href="#route-results" class="text-accent hover:underline">With a stop: ${p === 1 ? "yes," : `${probLabel(p)} that`} ${n === 2 ? "both" : `all ${n}`} flights have it ↓</a></p>`;
}

const sentence = (text: string): string => `<p class="text-sm text-muted">${esc(text)}</p>`;

/** The card a one-sentence answer is drawn in. */
const NOTE_CARD = '<div class="bg-surface border border-subtle rounded-lg p-6 text-center"';

/**
 * Itineraries in the API's order, its one nonstop first. When the nonstop board
 * above has rows, it speaks for the nonstops: that one is no card, and an empty
 * plan says nothing more. The two were often different flights (UA1102 as "#1"
 * at 53%, under a list led by UA2175 at 58%), since the plan's is picked from
 * flights with a Starlink plane in the coming schedule, by how sure that plane
 * is. Readers who saw both doubted the page. That holds without a date too: the
 * board is then listed by the usual odds the plan's pick goes by. The cards
 * carry no numbers either: a "#1" on a trip with a stop reads as the page's
 * pick over the list.
 */
export function renderResults(
  out: Pick<HTMLElement, "innerHTML">,
  data: PlanBody,
  boardHasRows: boolean
): void {
  const itins = (data.itineraries ?? []).filter((it) => it.via.length || !boardHasRows);
  if (itins.length === 0) {
    if (boardHasRows) {
      // The board answers the nonstop; say why no connection is offered beside it.
      out.innerHTML = data.message ? sentence(data.message) : "";
      return;
    }
    // A sparse nonstop's budget yields to the fastest connection, so an empty
    // result there also means no connection has Starlink legs.
    const soft = /great_circle|sparse_history/.test(data.baseline?.duration_source ?? "");
    const message =
      data.message ||
      (soft
        ? "No connection between these airports has Starlink on its legs."
        : "No same-day connection adds meaningful Starlink time without a long detour.");
    out.innerHTML = `${NOTE_CARD}>${sentence(message)}${baselineHtml(data.baseline, false)}</div>`;
    return;
  }
  const baseline = itins[0].via.length ? baselineHtml(data.baseline, boardHasRows) : "";
  out.innerHTML = `${baseline}${itins.map(renderItinerary).join("")}`;
}

/** The status the server answers past its per-minute cap on API calls from one address. */
const REFUSED_STATUS = 429;

/** Fails on a refusal and on the server's own failure: neither is a word about the route. */
function answered<R extends Pick<Response, "status">>(r: R): R {
  if (r.status === REFUSED_STATUS || r.status >= 500) throw new Error(`HTTP ${r.status}`);
  return r;
}

/**
 * The plan call's answer. A call the server refused, or failed, carries no
 * plan, and read as one it drew "No same-day connection…": a sentence about
 * the route, where nothing had been looked up.
 */
export async function readPlan(
  r: Pick<Response, "status" | "json">
): Promise<PlanBody | "refused"> {
  if (r.status === REFUSED_STATUS) return "refused";
  return (await answered(r).json()) as PlanBody;
}

/**
 * A refused search says so, and when to try again: the cap is counted over a
 * minute. The nonstop board may still stand above it, from the browser's own
 * copy of an earlier answer.
 */
export function renderRefused(out: Pick<HTMLElement, "innerHTML">): void {
  out.innerHTML = `${NOTE_CARD} role="alert"><p class="text-sm text-secondary">Too many searches from your connection in the last minute, so this search was not finished. Please try again in a minute.</p></div>`;
}

/** Three letters, or a four-letter ICAO spelling: what the boxes took before names. */
const CODE_SHAPED = /^[A-Za-z]{3,4}$/;
const NAME_MAX = 40;

/**
 * City names in the two boxes. The page arrives taking codes only, and works
 * that way with no script. Here the boxes are opened to names, and the picker
 * with its names table (a separate bundle, `data-picker-src` on the form) is
 * fetched when a visitor first touches a box, so a page view that never
 * searches by name never pays for the table.
 */
export function wireAirportNames(
  form: HTMLFormElement,
  boxes: HTMLInputElement[],
  /** The boxes arrive holding a search the page has already answered. */
  searched = false
): (box: HTMLInputElement) => Promise<string | null> {
  const src = form.dataset.pickerSrc;
  const asTyped = (box: HTMLInputElement) => Promise.resolve(box.value.trim().toUpperCase());
  if (!src) return asTyped;
  const prefer = (form.dataset.busyAirports ?? "").split(" ").filter(Boolean);
  const servedHere = new Set((form.dataset.servedAirports ?? "").split(" ").filter(Boolean));
  const served = (code: string) => servedHere.has(code);
  const status = document.getElementById("airport-status");
  const announce = (text: string) => {
    if (status) status.textContent = text;
  };
  const parts = (box: HTMLInputElement) => ({
    list: document.getElementById(`${box.id}-list`),
    hint: document.getElementById(`${box.id}-hint`),
  });
  for (const box of boxes) {
    const { list, hint } = parts(box);
    if (!list || !hint) return asTyped;
    box.maxLength = NAME_MAX;
    box.placeholder = "City or code";
    box.setAttribute("role", "combobox");
    box.setAttribute("aria-autocomplete", "list");
    box.setAttribute("aria-expanded", "false");
    box.setAttribute("aria-controls", list.id);
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", list.dataset.label ?? "Matching airports");
    box.setAttribute("aria-describedby", hint.id);
  }
  // The script now says what a box lacks, under the box: the browser's own
  // "fill out this field" stopped the form before a route typed whole into
  // From could be split across the two (splitTypedRoute).
  form.noValidate = true;
  const attached = new Map<HTMLInputElement, AirportBox>();
  // A code sent before the picker arrived: it must not open a list over the results.
  const sentAsTyped = new Map<HTMLInputElement, string>();
  if (searched) for (const box of boxes) sentAsTyped.set(box, box.value);
  let loading: Promise<void> | null = null;
  let tries = 0;
  const load = () => {
    loading ??= new Promise<void>((done) => {
      const script = document.createElement("script");
      // An address of its own for each new try: at the same one the browser
      // waits on the request that hangs.
      script.src = tries ? `${src}?${tries}` : src;
      tries++;
      const late = setTimeout(() => script.onerror?.(""), ANSWER_TIMEOUT_MS);
      script.onload = () => {
        clearTimeout(late);
        const attach = (window as unknown as { attachAirportBox?: typeof attachAirportBox })
          .attachAirportBox;
        for (const box of boxes) {
          const { list, hint } = parts(box);
          if (attach && list && hint) {
            const openNow = sentAsTyped.get(box) !== box.value;
            attached.set(
              box,
              attach({ input: box, list, hint, announce, prefer, openNow, served })
            );
          }
        }
        done();
      };
      // Offline, blocked, or on a connection that hangs: the boxes still take
      // codes, and the next name sent asks for the list again rather than
      // failing until a reload.
      script.onerror = () => {
        clearTimeout(late);
        script.onload = null;
        script.remove();
        loading = null;
        done();
      };
      document.head.append(script);
    });
    return loading;
  };
  form.addEventListener("focusin", load, { once: true });
  form.addEventListener("pointerdown", load, { once: true });
  // A press on the search button leaves the focus in the box, as a press on
  // the list does. On a phone the open list holds the button down the page:
  // were the box to blur, the list would close and the button move away from
  // under the finger before the tap landed. Sending the form closes the list.
  form.querySelector('[type="submit"]')?.addEventListener("mousedown", (e) => e.preventDefault());
  // The line under a box while the picker is not there to write it.
  const say = (box: HTMLInputElement, text: string, error = false) => {
    const { hint } = parts(box);
    if (hint) {
      hint.textContent = text;
      hint.className = error ? HINT_ERROR : HINT_PLAIN;
    }
    if (error) box.setAttribute("aria-invalid", "true");
    else box.removeAttribute("aria-invalid");
  };
  return async (box) => {
    const typed = box.value.trim();
    // An empty box sent the form nowhere, and said nothing.
    if (!typed) {
      const which = `Enter where you're flying ${box === boxes[0] ? "from" : "to"}: a city or an airport code.`;
      say(box, which, true);
      announce(which);
      box.focus();
      return null;
    }
    // Letters shaped like a code that name a city (NYC, typed fast or arriving
    // in the address) are no code: they wait for the list like any name.
    const cityAirports = attached.has(box) ? null : placeCodeAirports(typed);
    // A code never waits on the table.
    if (!attached.has(box) && !cityAirports && CODE_SHAPED.test(typed)) {
      sentAsTyped.set(box, box.value);
      // A "did not load" line from an earlier try no longer applies, under
      // the box or in the status line.
      say(box, "");
      announce("");
      return typed.toUpperCase();
    }
    if (!attached.has(box)) {
      say(box, "Looking up airports…");
      announce("Looking up airports.");
    }
    await load();
    const picker = attached.get(box);
    if (picker) {
      const code = picker.resolve();
      // The count of matches from the typing is not left behind a settled box.
      if (code) announce("");
      return code;
    }
    // Without the list, the city's airports are still known: one is searched,
    // several are named for the visitor to type.
    if (cityAirports?.length === 1) {
      box.value = cityAirports[0];
      say(box, "");
      announce("");
      return cityAirports[0];
    }
    if (cityAirports) {
      const which = `${typed.toUpperCase()} covers several airports. Enter ${orList(cityAirports)}.`;
      say(box, which, true);
      announce(which);
      box.focus();
      return null;
    }
    const failed = "The airport list did not load. Enter a 3-letter airport code, or try again.";
    say(box, failed, true);
    announce(failed);
    box.focus();
    return null;
  };
}

/**
 * A route typed whole into one box ("SFO EWR", "sfo to ewr", "KSFO-KEWR"),
 * with the other box empty: its two codes go one to each box, so the search
 * runs instead of finding no airport called "SFO EWR". Only codes kept
 * apart: six letters run together are as often a city (NEWARK).
 */
export function splitTypedRoute(origin: HTMLInputElement, destination: HTMLInputElement): void {
  for (const [box, other] of [
    [origin, destination],
    [destination, origin],
  ]) {
    const pair = other.value.trim() ? null : readRoutePair(box.value, false);
    if (!pair) continue;
    origin.value = pair.origin;
    destination.value = pair.destination;
    return;
  }
}

/** The answer counts as in view once its top is this far up the screen. */
const ANSWER_IN_VIEW = 0.8;
/**
 * After a search sent from the stacked form, only an answer already near the
 * top stays put. The visitor has often scrolled down to reach the button (an
 * open airport list holds it below the first screen), and the answer then
 * starts in the lower third: "in view" by the measure above, with the form
 * just used filling the rest of the screen.
 */
const ANSWER_AT_TOP = 0.25;
/** The form's boxes sit side by side from Tailwind's sm up; under it they stack. */
const SIDE_BY_SIDE = "(min-width: 40rem)";
/** A screen worked by touch: its keyboard is drawn over the page while a box holds the focus. */
const TOUCH_SCREEN = "(pointer: coarse)";

/**
 * On a phone the filled form takes the first screen and the answer starts at
 * its bottom edge, so a search looked like it had done nothing. The answer is
 * brought to the top when it starts that low; where it already shows (a wide
 * screen, a short form) nothing moves.
 */
function bringAnswerIntoView(
  board: HTMLElement | null,
  out: HTMLElement,
  smooth: boolean,
  inView = ANSWER_IN_VIEW
): void {
  const target = board && board.childElementCount > 0 ? board : out;
  if (target.childElementCount === 0) return;
  if (target.getBoundingClientRect().top < window.innerHeight * inView) return;
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ block: "start", behavior: smooth && !calm ? "smooth" : "auto" });
}

const NONSTOPS_LOST =
  "We couldn't get the list of nonstops, so one with Starlink may be missing here. Search again to get it.";

export function wireRoutePlanner(): void {
  const form = document.getElementById("route-form") as HTMLFormElement | null;
  const out = document.getElementById("route-results");
  const originInput = document.getElementById("origin") as HTMLInputElement | null;
  const destInput = document.getElementById("destination") as HTMLInputElement | null;
  const dateInput = document.getElementById("travel-date") as HTMLInputElement | null;
  const board = document.getElementById("route-flights");
  // Hidden, and in the page from the start: what a screen reader is told.
  const status = document.getElementById("airport-status");
  if (!form || !out || !originInput || !destInput) return;
  // The server drew this address's search: the page already holds its answer.
  const drawn = form.dataset.drawn !== undefined;
  const codeOf = wireAirportNames(form, [originInput, destInput], drawn);
  const params = new URLSearchParams(window.location.search);
  const named = (params.get("origin") ?? "").toUpperCase().slice(0, NAME_MAX);
  if (drawn) {
    // A reload can restore text typed after the search; the boxes say what
    // the answer below is for.
    originInput.value = originInput.defaultValue;
    destInput.value = destInput.defaultValue;
    if (dateInput) dateInput.value = dateInput.defaultValue;
    if (arrivedFresh()) bringAnswerIntoView(board, out, false);
    if (form.dataset.plan) arrivedPlanView(form.dataset.plan === "found");
  } else if (params.get("origin") && params.get("destination")) {
    originInput.value = named;
    destInput.value = (params.get("destination") ?? "").slice(0, NAME_MAX);
    if (dateInput) dateInput.value = params.get("date") ?? "";
  } else if (named) {
    // An airport page's "plan a trip from here": the origin arrives filled in.
    originInput.value = named;
    destInput.focus();
  }
  // A newer search aborts the one in flight, so a slow answer can't land last.
  let inFlight: AbortController | null = null;
  // A slow answer finds a visitor who has gone back into the form: a press on
  // a box, or more typing. Scrolling then took the box they were in off the
  // top of the screen. The focus alone can't tell: with a mouse the box keeps
  // it from before the search, and that answer is still brought into view.
  // A click, not a pointerdown: a finger that scrolls the page starts on the
  // form more often than not, and is no return to it.
  let backInForm = false;
  for (const back of ["click", "focusin", "input"]) {
    form.addEventListener(back, () => {
      backInForm = true;
    });
  }
  const search = async (via: PlanVia) => {
    splitTypedRoute(originInput, destInput);
    // One box at a time: a box that needs a choice takes the focus.
    const origin = await codeOf(originInput);
    const dest = origin ? await codeOf(destInput) : null;
    if (!origin || !dest) return;
    // The search is on its way, and the box has done its work. On a phone the
    // keyboard stays up for as long as a box holds the focus, over the lower
    // half of the answer. With a mouse the focus stays where it is: a
    // keyboard user keeps their place in the form.
    const held = [originInput, destInput].find((box) => box === document.activeElement);
    if (held && window.matchMedia(TOUCH_SCREEN).matches) held.blur();
    backInForm = false;
    inFlight?.abort();
    const ctrl = new AbortController();
    inFlight = ctrl;
    const date = dateInput?.value ?? "";
    // The box reads empty with a half-typed date in it, and after a link whose
    // date is none. Either way a day was chosen, and we couldn't read it.
    const asked =
      date || (via === "link" && params.get("date")) || (dateInput?.validity?.badInput ? "?" : "");
    // A date the planner leaves out stays in the box and the address, so the
    // link starts to use it once its day is near enough.
    const dateNote = unusedDateNote(asked);
    const pair = `origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(dest)}`;
    const dated = date ? `${pair}&date=${encodeURIComponent(date)}` : pair;
    const query = dateNote ? pair : dated;
    setAddress(`/route-planner?${dated}`);
    if (board) board.innerHTML = "";
    out.innerHTML = '<div class="text-center text-sm text-muted py-8">Finding flights…</div>';
    const get = <T>(url: string, read: (r: Response) => Promise<T>) =>
      inTime(async (signal) => read(await fetch(url, { signal })), { until: ctrl.signal });
    const failed = (what: string) => {
      out.innerHTML = `<div class="text-sm text-danger text-center" role="alert">Couldn't get the ${what}. Check your connection and try again.</div>`;
    };
    // Either can be lost alone, and what is lost was never answered. A null
    // board is an answer: these airports have none, and the plan says why.
    const lost = () => "lost" as const;
    const boardReq = get(`/api/route-flights?${query}&history=1`, async (r) =>
      answered(r).ok ? ((await r.json()) as RouteFlightBoard) : null
    ).catch(lost);
    const planReq = get(`/api/plan-route?${query}`, readPlan).catch(lost);
    Promise.all([boardReq, planReq])
      .then(([nonstops, plan]) => {
        if (ctrl.signal.aborted) return;
        const b = nonstops === "lost" ? null : nonstops;
        const rows = b ? renderRouteFlights(b, stopLine(plan, b)) : "";
        // A plan that lists nothing speaks for the route only beside its
        // nonstops: "No flights with Starlink…" was said of a pair whose next
        // nonstop has it. One with no `page` speaks of the airports alone.
        const unanswered =
          plan === "lost" ||
          (nonstops === "lost" &&
            plan !== "refused" &&
            plan.page !== undefined &&
            !plan.itineraries?.length);
        const note =
          plan === "refused" || unanswered
            ? null
            : [
                nonstops === "lost" && plan.itineraries?.length ? NONSTOPS_LOST : null,
                (plan.page !== undefined ? dateNote : null) ??
                  plan.moved_note ??
                  scheduleNote(plan.itineraries ?? [], b, date),
              ]
                .filter(Boolean)
                .join(" ");
        if (board) board.innerHTML = dateNoteHtml(note) + rows;
        if (plan === "refused") renderRefused(out);
        else if (unanswered) failed(rows ? "connections" : "flights");
        else {
          renderResults(out, plan, rows !== "");
          // An answer to the search, whatever it lists; a refusal and a
          // failure are none, of the nonstop board too: with that unanswered
          // and no connection listed, nobody looked and found none. The
          // search the page ran for its own address is a view only on a
          // fresh arrival, like an answer the server drew.
          const found = plan.error
            ? null
            : planFound(b ? rows !== "" : null, plan.itineraries?.length ?? 0);
          if (found !== null) {
            if (via === "form") onceLookedAt(() => countPlanView(via, found));
            else arrivedPlanView(found);
          }
          // The answer is drawn far from the focus, and silently: say that it
          // has come, or the one sentence that stands in its place. A refusal
          // and a failure speak for themselves, as alerts.
          if (status) {
            const said =
              rows || plan.itineraries?.length
                ? `Flights from ${origin} to ${dest} are listed below the form.`
                : out.textContent;
            status.textContent = note ? `${note} ${said}` : said;
          }
        }
        if (backInForm) return;
        const stacked = !window.matchMedia(SIDE_BY_SIDE).matches;
        bringAnswerIntoView(board, out, true, stacked ? ANSWER_AT_TOP : ANSWER_IN_VIEW);
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        failed("flights");
      });
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    search("form");
  });
  if (!drawn && originInput.value && destInput.value) search("link");
}
