import {
  AHEAD_SHARES,
  type AheadNote,
  NO_NOTE_FROM_HOURS,
  noAhead,
  yesAhead,
} from "../airlines/ahead-shares";
/**
 * The /check-flight answer card, rendered from an /api/check-flight body.
 *
 * One renderer for both sides: the server calls it for a dated permalink so
 * the answer is in the HTML, and the browser bundle calls it when a live
 * re-check comes back. Plain strings (no React) because the browser has no
 * React; every interpolated value goes through esc(). Keep imports
 * dependency-free: this file is bundled for the browser.
 */
import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import { AIRLINE_ASSIGNS, type AircraftTiming, checkAgainNote } from "../airlines/aircraft-timing";
import {
  isPartnerNumber,
  partnerFlightClause,
  partnerWifiUnknown,
} from "../airlines/partner-numbers";
import type { OddsNote } from "../api/odds-note";
import {
  BOOKING_CHECK,
  type UnseenFlight,
  type WireUnseenRoute,
  oddsIfRight,
  unseenLead,
  unseenRouteLead,
  unseenRouteOf,
  unseenRouteRest,
  unseenRule,
} from "../components/check-flight/unseen";
import {
  ageLabel,
  capitalize,
  flightLabel,
  flightPhrase,
  flightShare,
  fmt,
  monthDay,
  oddsWithRest,
  probTier,
  utcDayTime,
  wholeDates,
  zonedDeparture,
  zonedIsoDate,
} from "../components/ui/format";
import {
  type ListedDoubt,
  doubtLegend,
  doubtWord,
  sharedDoubt,
} from "../components/ui/listed-doubt";
import { TONE_TEXT, type Tone, toneColor } from "../components/ui/tone-classes";
import type { RouteDropReason, RouteLineMiss, RouteUnread } from "../observability/view-words";
import { type SeatbackLiveTv, seatbackLiveTv } from "../utils/aircraft-specs";
import { toIata } from "../utils/airport-code";
import { inFlyingOrder } from "../utils/leg-order";
import { legQuery } from "./answer-path";
import { esc } from "./esc";
import {
  type Cities,
  type LegAnswer,
  type LegOdds,
  legAnswersHtml,
  legCities,
  legsApart,
  oddsWord,
} from "./leg-odds";
import { meterHtml } from "./meter";
import { oddsNoteHtml } from "./odds-note";
import { shareControlHtml } from "./share";
import {
  UNLIKELY,
  type UsualPlane,
  usualPlaneBasis,
  usualPlaneBrief,
  usualPlaneWhy,
} from "./usual-plane";

interface WireFlight {
  tail_number?: string | null;
  aircraft_type?: string | null;
  flight_number?: string | null;
  ua_flight_number?: string | null;
  departure_airport?: string | null;
  arrival_airport?: string | null;
  departure_time?: number | null;
  operated_by?: string | null;
  fleet_type?: string | null;
}

interface WireSegment {
  tail_number: string;
  aircraft_model?: string | null;
  origin?: string | null;
  destination?: string | null;
  departure_time?: number | null;
  hasStarlink: boolean | null;
  verified_wifi?: string | null;
  verified_at?: number | null;
}

interface WireAlternative extends ListedDoubt {
  flight_number: string;
  departure_time: number;
  tail_number: string;
  aircraft_type?: string | null;
}

/** One leg of `legs`, the wire's list on a yes or no that leaves out a leg of its date. */
export interface WireDayLeg {
  origin: string;
  destination: string;
  /** False for a leg we know only from the number's other days: it may not fly on this one. */
  scheduled: boolean;
  /** Listed as cancelled that date, or, where one plane's schedule alone says so, maybe. */
  cancelled?: true;
  possibly_cancelled?: true;
  /** A read showed it gone, and we hold no plane to name on it. */
  left?: true;
  departure_time: number | null;
  /** Null while we hold no plane for the leg. */
  tail_number: string | null;
  hasStarlink: boolean | null;
  /** The leg's own odds, where its plane is unknown and we have them. */
  probability?: number;
  /** Past departures those odds rest on. */
  n_observations?: number;
}

/** The subset of the /api/check-flight body the card reads. */
export interface CheckFlightBody {
  hasStarlink?: boolean | null;
  confidence?: string;
  message?: string;
  reason?: string;
  error?: string;
  prediction?: {
    probability: number;
    confidence?: string;
    n_observations?: number;
    /** Those of them still to leave, on the plane down to fly them. */
    n_planned?: number;
  };
  /** Whose planes the odds are about, on a number partners may fly too. */
  partner_note?: string;
  flights?: WireFlight[];
  /** Every leg of the date, on a yes or no that isn't for all of them. */
  legs?: WireDayLeg[];
  /** What the airports asked for matched; "unscoped" where the answer isn't
   * about them. With the day the number was last seen on the leg, where its
   * odds aren't this leg's (UnseenRoute). */
  leg?: { match?: string } & WireUnseenRoute;
  fallback?: { segments?: WireSegment[] };
  /** The scheduled aircraft a type answer names. */
  assignment?: { tail_number?: string | null };
  /** Why an unverified plane counts, each with its sentence: one reading of
   * ours, a flight out of a fit line, or the community sheet's listing. */
  first_read?: { note: string };
  shop_exit?: { note: string };
  listing?: { note: string };
  /** The planes in the answer, on any of its legs, that the community sheet
   * lists with Starlink and our checks don't confirm, each with its sentence. */
  not_confirmed?: Array<{ tail_number: string; last_read_at: number | null; note: string }>;
  /** The airline's own dated count, where it and not our tail list decided the answer. */
  airline_count?: {
    airline?: string;
    aircraft?: string;
    connected?: number;
    total?: number;
    as_of?: string;
  };
  sameDayAlternatives?: WireAlternative[];
  /** Every leg asked about is listed as cancelled. */
  cancelled?: boolean;
  /** The same, where only one plane's schedule says so. */
  possibly_cancelled?: boolean;
  /** The legs listed as cancelled: all of them where `cancelled` or
   * `possibly_cancelled`, else the ones beside the legs this answer is about. */
  cancelled_legs?: Array<{ origin: string; destination: string; confirmed?: boolean }>;
  /** The live lookup lists the number on these days, before and after the
   * date asked, and not on it. */
  not_listed?: { previous: string; next: string };
  /** The live lookup did not answer: these are the planes an earlier one saw, and when. */
  read_back?: { seen_at: number };
  /** When we read the schedule this answer rests on, sent only where that is
   * too long ago for an answer as of now. */
  schedule_read_at?: number;
}

type MaybeCancelled = { confirmed?: boolean };

/** Legs by how sure we are: the ones a lookup has as cancelled, then the ones
 * that only may be. A sentence about both gives each kind its own words. */
export const cancelledKinds = <T extends MaybeCancelled>(legs: readonly T[]): T[][] =>
  [legs.filter((l) => l.confirmed), legs.filter((l) => !l.confirmed)].filter((k) => k.length > 0);

/** "is listed as cancelled" for a flight a lookup has so. For one that a
 * plane's own schedule alone has so, "may be cancelled": it may have gone to
 * another plane. */
export function cancelledClause(legs: readonly MaybeCancelled[], past = false): string {
  if (!legs.every((l) => l.confirmed)) return past ? "may have been cancelled" : "may be cancelled";
  const verb = legs.length > 1 ? (past ? "were" : "are") : past ? "was" : "is";
  return `${verb} listed as cancelled`;
}

/** Why it only may be cancelled, in the sentence after cancelledClause's; "" where it is listed so. */
export function cancelledDoubt(legs: readonly MaybeCancelled[], past = false): string {
  if (legs.every((l) => l.confirmed)) return "";
  return past
    ? "One plane's schedule said so, but another plane may have flown it."
    : "One plane's schedule says so, but another plane may fly it.";
}

/** The planes a forecast rests on: "the aircraft on 5 recent UA100 flights". Of
 * the `n` flights, `planned` are still to leave with a plane down to fly them. */
function aircraftOn(n: number, planned: number, fn: string): string {
  const flights = (k: number) => `flight${k === 1 ? "" : "s"}`;
  const flown = n - planned;
  if (planned === 0) return `the aircraft on ${fmt(n)} recent ${fn} ${flights(n)}`;
  return flown === 0
    ? `the aircraft assigned to ${fmt(planned)} upcoming ${fn} ${flights(planned)}`
    : `the aircraft on ${fmt(flown)} recent ${fn} ${flights(flown)} and ${fmt(planned)} upcoming`;
}

/** Under this many flights the count is said beside each leg's odds too: it is
 * then the only word of how little they rest on. */
const FEW_FLIGHTS = 5;

/** What a forecast rests on. `beside` each leg's own odds it gives no count: that
 * is of every leg together, and readers took it for one of theirs. */
export function oddsBasis(n: number, planned: number, fn: string, beside: boolean): string {
  if (!beside || n < FEW_FLIGHTS) return `Based on ${aircraftOn(n, planned, fn)}.`;
  const when = planned === 0 ? "recent" : planned === n ? "upcoming" : "recent and upcoming";
  return `Based on the aircraft ${planned === n ? "assigned to" : "on"} ${when} ${fn} flights.`;
}

export const ANSWER_TONES = [
  "yes",
  // Listed with Starlink and not verified: never in a yes's words or colours.
  "probably",
  // On our list alone, at an airline whose site shows no Wi-Fi: "Likely yes".
  "likely_yes",
  "partial",
  "no",
  // Listed with Starlink, read otherwise by our checks: hasStarlink is false,
  // and the plane's own page says "Not confirmed".
  "unconfirmed",
  "likely",
  "maybe",
  "unlikely",
  "unknown",
] as const;
export type AnswerTone = (typeof ANSWER_TONES)[number];

/** One leg of the number on the date asked, as the server's own tables hold it. */
export interface DayLeg {
  origin: string;
  destination: string;
  departure_time: number | null;
  /** The aircraft we hold on the leg that date, if any. */
  tail: string | null;
  /** Null for an aircraft we haven't checked, and for a leg with none known. */
  starlink: boolean | null;
  /** Held for this date; false for a leg known only from the number's recent routes. */
  dated: boolean;
  /** The feed lists the leg as cancelled that date; no aircraft is named on it. */
  cancelled?: true;
  /** With `cancelled`: a lookup of the flight has it so, not one plane's list alone. */
  confirmed?: boolean;
  /** A read showed it gone, which takes its plane off the schedule: none is still to come. */
  left?: true;
  /** A plane a read too old to name it now found on the leg (tail is then
   * null): what that read said, and when it was made (unix seconds). */
  lastRead?: { tail: string; starlink: boolean | null; at: number; unconfirmed?: string };
  /** The plane is on the community sheet's Starlink list and our checks don't
   * confirm it: what each says, in a sentence. Said as "not confirmed". */
  unconfirmed?: string;
  /** Its date is over where it leaves: no plane is still to come for it. */
  over?: true;
  /** Beside a yes or no, for a leg with no plane known: the odds its own page gives. */
  odds?: { probability: number; n_observations: number };
}

/**
 * The other flights on one route that are likely to have Starlink, as that
 * route's page ranks them (src/api/route-next.ts): what a no or odds answer
 * offers as its next step. The server reads it from its tables; the browser
 * re-check keeps it, since its answer comes from an API that carries no route.
 */
export interface RouteNext {
  origin: string;
  destination: string;
  /** The date the route page is opened at; absent when it can't take one. */
  date?: string;
  /** The page's own route (its leg, else the number's leading route), which
   * an odds answer, naming no route of its own, is for. */
  lead?: true;
  /** Likely flights other than the one asked: number, and the chance the
   * route page ranks it by (1 for a Starlink plane already assigned). */
  flights: Array<{ fn: string; p: number }>;
}

/** A route the server read for the line and left out, and why: kept so the
 * view count can say why a card drew no line (RouteLineMiss). */
export interface RouteDropped {
  origin: string;
  destination: string;
  /** As RouteNext's: the page's own route. */
  lead?: true;
  why: RouteDropReason;
}

/** The leg a no's one plane is assigned to, from the server's verdict: the
 * API body names the plane in a sentence and carries no route. */
export interface AssignedLeg {
  tail: string;
  aircraft: string | null;
  origin: string;
  destination: string;
  departure_time: number | null;
}

export interface AnswerContext {
  flightNumber: string;
  /** YYYY-MM-DD the viewer asked about. */
  date: string;
  /** Whole UTC days from today to `date`; negative is past. */
  daysOut: number;
  /** Said under a forecast for a date months ahead: the installs its odds leave
   * out (src/api/far-date-note.ts); absent elsewhere. */
  laterInstalls?: string;
  /** IANA zone of the flight's usual departure airport: its clock decides
   * whether `date` has passed and renders times when the body names no airport. */
  origin?: string | null;
  originZone?: string | null;
  /** The zones of the other airports the number leaves from, on a page about
   * no one leg: `date` has passed once it is over at every one. */
  otherZones?: string[];
  nowSec: number;
  airlineName: string;
  /** How a listed, unsettled tail reads for this airline (listedWording's
   * status); the united wording when absent. */
  listedStatus?: string;
  /** Set where the airline's site shows a flight's aircraft and never its
   * Wi-Fi, so no answer here rests on a check: the aircraft families every
   * one of which has Starlink, with whose they are (wholeStarlinkTypes). */
  wholeTypes?: Record<string, string>;
  /** Who names what the answer reads, and about when (aircraftTiming);
   * United's when absent. */
  aircraftTiming?: AircraftTiming;
  /** IANA zone for an airport code, undefined when unmapped. */
  zoneFor: (airport: string) => string | undefined;
  liveTv: Record<SeatbackLiveTv, string> | null;
  watchEnabled: boolean;
  routePlannerEnabled: boolean;
  /** /fleet/{tail} serves on this host, for the planes we list. */
  tailPages: boolean;
  /** Partners that fly this airline's numbers on their own planes (Hawaiian,
   * on Alaska's AS800-999): a plane they operate has no page on this host. */
  partnerOperators?: string[];
  /** The date's legs beyond those a yes names, on a page with no leg chosen. */
  dayLegs?: DayLeg[];
  /** The route of a no whose body names its plane only in a sentence. */
  assignedLeg?: AssignedLeg;
  /** Routes with flights likely to have Starlink, for the line under a no
   * or odds answer; absent where no route has one. */
  routeNext?: RouteNext[];
  /** Routes read for the line and left out, with why; absent where none was. */
  routeDropped?: RouteDropped[];
  /** Why no route was read for the line at all; absent where they were read. */
  routeUnread?: RouteUnread;
  /** Said under a forecast's basis where its odds rest mostly on other planes
   * than one now flying the route (src/api/odds-note.ts); absent elsewhere. */
  oddsNote?: OddsNote;
  /** Said under a forecast's basis for a number the airline has just moved, or
   * may have, to another route (src/outlook/renumbering.ts), or for one whose
   * odds go by its other routes alone (offRouteNote); absent elsewhere. */
  movedNote?: string;
  /** Said in place of a forecast's figure, and why: the flight nearly always
   * gets a type without Starlink (src/api/usual-plane.ts). By leg ("SFO-EWR")
   * too, for those whose plane we don't know. Absent elsewhere. */
  usualPlane?: UsualPlane;
  usualPlanes?: Record<string, UsualPlane>;
  /** The legs' own odds of a number asked with no airport, in place of a
   * forecast's one figure where they are far apart (legsApart); absent elsewhere. */
  legOdds?: LegOdds[];
  /** Beside a yes or no: the odds its body leaves out, of a leg at 0% or 100%. */
  legsAtEnds?: LegOdds[];
  /** Aircraft types by tail, for the legs a body gives a no without one. */
  planeTypes?: Record<string, string>;
  /** On the page of a number asked with no airport: its airports' cities. The
   * card then opens on each flight of the date with its own answer, where one
   * answer isn't true of all (leg-odds.ts). */
  cities?: Cities;
  /** In place of a forecast's basis where its odds are lower than usual, no
   * Starlink plane being down to fly it: the usual odds, and why. */
  lowOddsNote?: string;
  /** In place of a forecast's basis where that is no recent flights: what its
   * odds rest on (src/api/odds-rest.ts). */
  oddsRest?: string;
  /** The airline's code where an answer hours ahead says how often such an
   * answer lasted (hasAheadShares); absent for the others. */
  aheadShares?: string;
  /** The legs of the date a read showed gone, each with the plane it left on
   * (leftKey): an answer about them is in the past tense. Absent for none. */
  leftOn?: string[];
  /** The answer's aircraft is a logged sighting read back, last seen then
   * (unix seconds); absent for an answer made now. */
  seenAt?: number;
  /** A type rule's yes, or the estimate for a new number, is for one we never
   * saw fly, or not lately. */
  unseen?: UnseenFlight;
  /** Host for webcal:// links. */
  host: string;
  /** This answer's own page: canonical host, with its date and leg. Absent
   * where the answer has no page of its own. */
  shareUrl?: string;
  /** The leg the page answers; absent for the whole flight. */
  leg?: { origin?: string; destination?: string };
  /** The flight-change notice's public key, beside the calendar offer; absent
   * while its switch is off, and the card is then the one it always was. */
  noticeKey?: string;
}

export interface FlightAnswer {
  tone: AnswerTone;
  /** Plain-text answer sentence, also used for the page title on dated views. */
  headline: string;
  html: string;
  /** True when the answer names an assigned aircraft; a live re-check can't improve it. */
  firm: boolean;
  /** Every leg the answer is about has left: no plane on it can change now. */
  left?: true;
  /** Set on an answer given far enough ahead to say how far to trust it. */
  ahead?: AheadNote;
  /** A partial answer's Starlink legs ("ORD → FLL"), for surfaces that print a figure. */
  yesLegs?: string[];
  /** The legs a no is for ("LAX → MCO"), where it isn't for the whole day;
   * those not confirmed, on an answer that says no of none. */
  noLegs?: string[];
  /** What we hold of the legs that the headline leaves out, short enough for a
   * preview: all beside a no's, and beside a yes's those that may not fly.
   * Beside a flight we haven't seen: what is true if it flies. */
  rest?: string;
  /** A forecast's figure as its headline prints it ("74%", "<1%"). Kept where
   * the headline says "Unlikely" in its place (`unlikely`). */
  odds?: string;
  unlikely?: true;
  /** The flights of the date whose planes we don't know, named with the others
   * beside a yes or no: a look-up of the number may settle them. */
  unknownLegs?: Array<{ origin: string; destination: string }>;
  /** A no or odds card that drew no route line: why, for its view count.
   * Never drawn: what a person reads doesn't change with it. */
  routeMiss?: RouteLineMiss;
}

const WATCH_MAX_DAYS_OUT = 330;

/** Past this many days ahead no airline here sells the date: United's calendar
 * opens about 11 months out, the furthest of the others within a year. A day
 * over the year, since daysOut counts UTC days. */
const ON_SALE_MAX_DAYS_OUT = 366;

/** Said of a date nobody can have booked. Odds count at most three weeks of
 * installs (PROJECTION_HORIZON_DAYS), and a type rule only the fleet's now. */
export const NOT_ON_SALE_NOTE =
  "The date isn't on sale yet, so this answer is for flights around now. Check again nearer the day.";

const notOnSale = (ctx: Pick<AnswerContext, "daysOut">) => ctx.daysOut > ON_SALE_MAX_DAYS_OUT;

/** Departure clock at the airport, like a boarding pass: "Sun, Sep 21" / "8:38 AM PDT".
 * Without an airport it falls back to the flight's usual origin, then UTC. */
function departs(unix: number, airport: string | null | undefined, ctx: AnswerContext) {
  const zone = airport ? ctx.zoneFor(toIata(airport)) : (ctx.originZone ?? undefined);
  return zonedDeparture(unix, zone);
}

/**
 * Has `date` ended at the departure airport? A UTC comparison calls a US
 * evening flight "yesterday" hours before it leaves; with no known zone the
 * last place on Earth still on `date` (UTC-12) decides.
 */
export function datePassed(
  ctx: Pick<AnswerContext, "date" | "daysOut" | "nowSec" | "originZone" | "otherZones">
) {
  if (ctx.originZone) {
    return [ctx.originZone, ...(ctx.otherZones ?? [])].every(
      (zone) => ctx.date < zonedIsoDate(ctx.nowSec, zone)
    );
  }
  return ctx.daysOut < -1;
}

/** verified_wifi 'None' means no Wi-Fi installed; it is never a provider name. */
function wifiPhrase(v: string | null | undefined): string {
  const w = String(v ?? "").trim();
  if (!w || /^none$/i.test(w)) return "no Wi-Fi";
  if (/^non-starlink$/i.test(w)) return "Wi-Fi that isn't Starlink";
  return `${w} Wi-Fi`;
}

const ANSWER_TONE: Record<AnswerTone, Tone> = {
  yes: "success",
  probably: "info",
  likely_yes: "info",
  partial: "warn",
  likely: "success",
  maybe: "warn",
  no: "neutral",
  unconfirmed: "warn",
  unlikely: "neutral",
  unknown: "neutral",
};

// Written out whole so the Tailwind scanner finds every class verbatim.
const TONE_CARD: Partial<Record<Tone, string>> = {
  success: "border-success/50 bg-success/10",
  warn: "border-warn/40 bg-warn/5",
};
const NEUTRAL_CARD = "border-subtle bg-surface-elevated";

/** A no reads as plainly as a yes: neutral headlines stay primary, not muted. */
const headlineClass = (tone: Tone) => (tone === "neutral" ? "text-primary" : TONE_TEXT[tone]);

/** The card headline's colour for an answer, for a surface that prints the
 * headline outside the card (the homepage's remembered flights). */
export const answerHeadlineClass = (answer: AnswerTone) => headlineClass(ANSWER_TONE[answer]);

function row(label: string, valueHtml: string): string {
  return `<div class="flex flex-wrap gap-x-3"><dt class="w-24 shrink-0 text-muted">${esc(label)}</dt> <dd class="min-w-0 flex-1 basis-40 text-secondary">${valueHtml}</dd></div> `;
}

const tail = (t: string | null | undefined) =>
  `<span class="font-mono text-primary">${esc(t)}</span>`;

/** A plane on our Starlink list, linked to its page where the host has them.
 * Only for listed tails: a fallback segment's tail may be on no roster. */
const listedTail = (
  t: string | null | undefined,
  ctx: AnswerContext,
  operatedBy?: string | null
) =>
  ctx.tailPages &&
  t &&
  /^N[A-Z0-9]{1,5}$/.test(t) &&
  !(operatedBy && ctx.partnerOperators?.includes(operatedBy))
    ? `<a href="${tailPagePath(t)}" class="font-mono text-primary hover:text-accent transition-colors">${esc(t)}</a>`
    : tail(t);

// Joined at run time: written as one template, the address sat whole in the
// browser bundle, and crawlers that read scripts for links requested the
// template itself as a page (a 404 each time).
const tailPagePath = (t: string) => ["", "fleet", esc(t)].join("/");

const typeName = (t: string | null | undefined) => (t ? ` · ${esc(aircraftName(t))}` : "");

/** A leg and the plane it left on, as AnswerContext.leftOn lists them. */
export const leftKey = (origin: string | null | undefined, tail: string | null | undefined) =>
  `${toIata(origin)}|${tail ?? ""}`;

const hasLeft = (
  ctx: Pick<AnswerContext, "leftOn">,
  origin: string | null | undefined,
  tail: string | null | undefined
) => !!ctx.leftOn?.includes(leftKey(origin, tail));

const flightLeft = (f: WireFlight, ctx: AnswerContext) =>
  hasLeft(ctx, f.departure_airport, f.tail_number);

/** Nothing of the day is still to fly beside legs that have left. */
const noneAhead = (others: DayLeg[], ctx: AnswerContext) =>
  others.every((l) => l.left || l.cancelled || l.over || hasLeft(ctx, l.origin, l.tail));

/** The time row's label: the time is the scheduled one, before and after. */
const timeLabel = (left: boolean) => (left ? "Scheduled" : "Departs");

function flightRows(f: WireFlight, ctx: AnswerContext): string {
  const dep = toIata(f.departure_airport);
  const arr = toIata(f.arrival_airport);
  const rows: string[] = [];
  if (dep && arr) rows.push(row("Route", `${esc(dep)} → ${esc(arr)}`));
  if (f.departure_time) {
    const when = departs(f.departure_time, dep, ctx);
    rows.push(row(timeLabel(flightLeft(f, ctx)), `${esc(when.day)}, ${esc(when.time)}`));
  }
  if (f.tail_number) {
    rows.push(
      row(
        "Aircraft",
        `${listedTail(f.tail_number, ctx, f.operated_by)}${typeName(f.aircraft_type)}`
      )
    );
  }
  if (f.operated_by) rows.push(row("Operated by", esc(f.operated_by)));
  return ` <dl class="mt-3 space-y-1.5 text-sm">${rows.join("")}</dl>`;
}

/** A no's Route and Departs rows, labelled as a yes card's are. */
function assignedRows(leg: AssignedLeg, ctx: AnswerContext): string {
  const rows = [row("Route", `${esc(leg.origin)} → ${esc(leg.destination)}`)];
  if (leg.departure_time) {
    const when = departs(leg.departure_time, leg.origin, ctx);
    rows.push(
      row(timeLabel(hasLeft(ctx, leg.origin, leg.tail)), `${esc(when.day)}, ${esc(when.time)}`)
    );
  }
  return ` <dl class="mt-3 space-y-1.5 text-sm">${rows.join("")}</dl>`;
}

function liveTvLine(f: WireFlight, ctx: AnswerContext, leg = "", link = true): string {
  if (!ctx.liveTv) return "";
  const tier = seatbackLiveTv(f.fleet_type, f.aircraft_type);
  const more = link
    ? ' <a href="/live-tv" class="text-accent hover:underline">Which planes have live TV</a>'
    : "";
  return ` <p class="mt-3 text-sm text-secondary">${esc(leg)}${esc(ctx.liveTv[tier])}${more}</p>`;
}

const legLabel = (f: WireFlight) => {
  const dep = toIata(f.departure_airport);
  const arr = toIata(f.arrival_airport);
  return dep && arr ? `${dep} → ${arr}` : null;
};

type Pair = { origin: string; destination: string };

const flightPair = (f: WireFlight): Pair | null => {
  const origin = toIata(f.departure_airport);
  const destination = toIata(f.arrival_airport);
  return origin && destination ? { origin, destination } : null;
};

const pairLabel = (p: Pair) => `${p.origin} → ${p.destination}`;
const samePair = (a: Pair, b: Pair) => a.origin === b.origin && a.destination === b.destination;

/** The plane a leg nearly always gets, where none of its type has Starlink. */
const usualPlaneOf = (l: Pair, ctx: AnswerContext): UsualPlane | undefined =>
  ctx.usualPlanes?.[`${l.origin}-${l.destination}`];

/**
 * How each flight's leg reads in the answer. One leg held twice that date on
 * two planes (two departures, or a swap whose new row is minutes off the old)
 * would print one label twice, so those carry their departure time.
 */
function legLabels(flights: WireFlight[], ctx: AnswerContext): (string | null)[] {
  return flights.map((f) => {
    const leg = legLabel(f);
    if (!leg || !f.departure_time) return leg;
    const twice = flights.some(
      (o) => o !== f && legLabel(o) === leg && o.tail_number !== f.tail_number
    );
    return twice ? `${leg} ${departs(f.departure_time, f.departure_airport, ctx).time}` : leg;
  });
}

/**
 * The aircraft a yes names. A number can fly two legs in a day on two planes,
 * and a traveller is on one of them: each leg then carries its own plane, in
 * departure order. One plane, on one leg or on all of them, is named alone.
 */
function yesPlanes(flights: WireFlight[], ctx: AnswerContext): string | null {
  const tails = new Set(flights.map((f) => f.tail_number).filter(Boolean));
  if (tails.size < 2) return flights[0]?.tail_number ?? null;
  const labels = legLabels(flights, ctx);
  return flights
    .flatMap((f, i) =>
      f.tail_number ? [labels[i] ? `${labels[i]} on ${f.tail_number}` : f.tail_number] : []
    )
    .join(", ");
}

/**
 * The date's legs a yes does not cover: a yes lists Starlink legs only, so a
 * leg on another aircraft, or one whose aircraft we don't hold, is absent
 * from it. Dated legs always count. A leg known only from the number's recent
 * routes counts when it connects to a leg already held, and no held leg
 * already fills that place: routes that don't connect are other days'
 * routings. Empty when the yes names no leg to tell the others from.
 */
export function unansweredLegs(
  flights: WireFlight[] | undefined,
  dayLegs: DayLeg[] | undefined
): DayLeg[] {
  if (!flights?.length || !dayLegs?.length) return [];
  const answered: Pair[] = [];
  for (const f of flights) {
    const p = flightPair(f);
    if (!p) return [];
    answered.push(p);
  }
  const others: DayLeg[] = [];
  const held = () => [...answered, ...others];
  const fresh = (l: DayLeg) => l.origin !== l.destination && !held().some((h) => samePair(h, l));
  for (const l of dayLegs) if (l.dated && fresh(l)) others.push(l);
  const connects = (l: DayLeg) =>
    held().some(
      (h) =>
        (l.destination === h.origin && !held().some((o) => o.destination === h.origin)) ||
        (l.origin === h.destination && !held().some((o) => o.origin === h.destination))
    );
  for (let grew = true; grew; ) {
    grew = false;
    for (const l of dayLegs) {
      if (!l.dated && fresh(l) && connects(l)) {
        others.push(l);
        grew = true;
      }
    }
  }
  return others;
}

/**
 * Legs in the order they are flown: by departure time where every leg has
 * one, else by how they connect (a leg nothing else arrives at leads).
 */
export function inTravelOrder<T extends Pair & { departure_time?: number | null }>(legs: T[]): T[] {
  return legs.every((l) => l.departure_time) ? inFlyingOrder(legs) : asTheyConnect(legs);
}

/** Legs as they connect, those that nothing arrives for in the order given. */
function asTheyConnect<T extends Pair>(legs: T[]): T[] {
  const left = [...legs];
  const out: T[] = [];
  while (left.length > 0) {
    const last = out[out.length - 1];
    const i = Math.max(
      0,
      last
        ? left.findIndex((l) => l.origin === last.destination)
        : left.findIndex((l) => !left.some((o) => o !== l && o.destination === l.origin))
    );
    out.push(...left.splice(i, 1));
  }
  return out;
}

/** The legs a yes does not cover, placed in travel order around the legs it does. */
export function uncoveredInOrder(flights: WireFlight[], dayLegs: DayLeg[] | undefined): DayLeg[] {
  const others = unansweredLegs(flights, dayLegs);
  if (others.length < 2) return others;
  const covered = flights.flatMap((f) => {
    const p = flightPair(f);
    return p ? [{ ...p, departure_time: f.departure_time }] : [];
  });
  return inTravelOrder<Pair & { departure_time?: number | null }>([...covered, ...others]).filter(
    (l): l is DayLeg => others.includes(l as DayLeg)
  );
}

/** Why a leg's plane has no answer: no check of it, or, where nothing we read
 * shows Wi-Fi, no list that names it. */
const UNREAD_PLANE = "which we haven't checked";
const UNLISTED_PLANE = "which isn't on our list of Starlink aircraft";
const unreadPlane = (ctx: Pick<AnswerContext, "wholeTypes">) =>
  ctx.wholeTypes ? UNLISTED_PLANE : UNREAD_PLANE;
/** The same, for the Wi-Fi row. */
const unreadWifi = (ctx: Pick<AnswerContext, "wholeTypes">) =>
  ctx.wholeTypes ? "Not on our list of Starlink aircraft" : "Not checked yet";

/** What a yes names where too many like it were swapped away to call it had. */
const PLANNED = "a Starlink plane planned";

/** How a listed plane reads where our checks can settle it and haven't
 * (listedWording). An answer resting on one says "Probably", never "Yes". */
export const LISTED_UNVERIFIED = "listed, not yet verified";

/**
 * How sure a yes is, in the words after its plane. "Verified" is a check that
 * read the plane's Wi-Fi; where no check can, it says why the plane counts:
 * its type, or our list.
 */
function yesStatus(flights: WireFlight[], verified: boolean, ctx: AnswerContext): string {
  const listed = ctx.listedStatus ?? LISTED_UNVERIFIED;
  const { wholeTypes } = ctx;
  if (!wholeTypes) return verified ? "verified" : listed;
  const whole = flights.map((f) => {
    const owner = f.aircraft_type && wholeTypes[normalizeAircraftType(f.aircraft_type)];
    return owner ? `every ${owner} ${aircraftName(f.aircraft_type)}` : null;
  });
  return whole.length > 0 && whole.every((w) => w !== null)
    ? `${[...new Set(whole)].join(" and ")} has it`
    : listed;
}

/** Our list alone names the plane, and no check of ours can settle it. */
const listedOnly = (status: string, ctx: AnswerContext) =>
  !!ctx.wholeTypes && status === ctx.listedStatus;

type LastReadLeg = DayLeg & Required<Pick<DayLeg, "lastRead">>;
const hasLastRead = (l: DayLeg): l is LastReadLeg => !!l.lastRead;

/** What we hold of a leg the yes does not cover, as a clause of the headline. */
function otherLegClause(l: DayLeg, unread: string, readWhen: (l: LastReadLeg) => string): string {
  const leg = pairLabel(l);
  if (l.cancelled) return `${leg} ${cancelledClause([l])}`;
  if (!l.tail && hasLastRead(l)) {
    return `${leg} was on ${l.lastRead.tail} when we last read it, ${readWhen(l)}`;
  }
  if (l.left) return `${leg} has already left`;
  // Not held for this date: the number flew it beside these legs on another.
  if (!l.dated) {
    return l.over
      ? `it may also have flown ${leg} (no aircraft on record)`
      : `it may also fly ${leg} (no aircraft yet)`;
  }
  if (!l.tail) {
    return l.over
      ? `we have no aircraft on record for ${leg}`
      : `we have no aircraft for ${leg} yet`;
  }
  if (l.unconfirmed) return `not confirmed on ${leg} (${l.tail})`;
  return l.starlink === false ? `not on ${leg} (${l.tail})` : `${leg} is on ${l.tail}, ${unread}`;
}

/** A leg still ahead that the number flew beside these on other days, with
 * nothing held for this date: it may not fly at all. */
const mayFly = (l: DayLeg) =>
  !l.dated && !l.over && !l.left && !l.cancelled && !l.tail && !l.lastRead;

/** A yes's verb: past once every leg it is for has left. */
const haveStarlink = (flights: WireFlight[], ctx: AnswerContext) =>
  `${flights.length > 0 && flights.every((f) => flightLeft(f, ctx)) ? "had" : "has"} Starlink`;

/**
 * The headline of a yes that holds for some of the date's legs only. It names
 * the legs it is for and says what we hold of each other leg, and never
 * opens with a yes: a traveller on the other leg would read it as theirs. A
 * leg that may not fly has its own line in the card (mayFlyLines).
 */
function partialHeadline(
  on: string,
  flights: WireFlight[],
  others: DayLeg[],
  status: string,
  ctx: AnswerContext,
  planned: boolean
): string {
  const labels = legLabels(flights, ctx);
  const tails = new Set(flights.map((f) => f.tail_number).filter(Boolean));
  const [onlyTail] = tails;
  const yes =
    tails.size === 1
      ? `${[...new Set(labels)].join(" and ")} (${onlyTail}, ${status})`
      : `${flights.map((f, i) => (f.tail_number ? `${labels[i]} on ${f.tail_number}` : labels[i])).join(", ")} (${status})`;
  const has = planned
    ? `has ${PLANNED}`
    : `${status === LISTED_UNVERIFIED ? "probably " : listedOnly(status, ctx) ? "likely " : ""}${haveStarlink(flights, ctx)}`;
  return `${on} ${has} on ${yes}${otherLegsClauses(
    others.filter((l) => !mayFly(l)),
    ctx.nowSec,
    unreadPlane(ctx)
  )}`;
}

/**
 * What a partial yes says after the legs it covers: the legs without
 * Starlink or not confirmed to have it, then each leg it can't answer. The page's headline and the
 * assistant's text both end on it, so the two never tell the legs apart
 * differently; the page leaves a leg that may not fly to its own line. An
 * old read is told by its age, unless `readWhen` words it: a calendar keeps
 * the text for hours, and "25 hours ago" would go stale there.
 */
export function otherLegsClauses(
  others: DayLeg[],
  nowSec: number,
  unread: string = UNREAD_PLANE,
  readWhen = (l: LastReadLeg) => ageLabel(l.lastRead.at, nowSec)
): string {
  const clauses = others.map((l) => otherLegClause(l, unread, readWhen));
  const isNo = (c: string) => /^not (confirmed )?on /.test(c);
  const nos = clauses.filter(isNo);
  const rest = clauses.filter((c) => !isNo(c));
  return `${nos.map((c) => `, ${c}`).join("")}${rest.map((c) => `; ${c}`).join("")}`;
}

const oddsWords = (o: NonNullable<DayLeg["odds"]>) =>
  `${flightPhrase(o.probability, o.n_observations)} chance of Starlink`;

/**
 * What an answer for some of the date's legs says of each other leg: the
 * APIs' sentence, the assistant's no and the calendar event all print this.
 * The card's rows and the page's preview (restInBrief) say the same from
 * `legs`. A leg not held for this date is never said to fly on it: of those we
 * name, about six in ten do (legsHeldTogether). A cancelled leg is left out:
 * the sentence beside this one, cancelledLegsNote, is about it.
 */
export function restOfDaySentences(rest: DayLeg[]): string {
  return rest
    .filter((l) => !l.cancelled)
    .map((l) => {
      const leg = pairLabel(l);
      if (l.left) return `${leg} has already left.`;
      if (!l.tail && l.over) {
        return l.dated
          ? `We have no aircraft on record for ${leg}.`
          : `This number may also have flown ${leg} that day, as on some other days. We have no aircraft on record for that leg.`;
      }
      if (!l.dated) {
        return `This number may also fly ${leg} that day, as on some other days. We have no aircraft for that leg yet${l.odds ? `: ${oddsWords(l.odds)} if it flies` : ""}.`;
      }
      if (!l.tail) {
        return `We have no aircraft for ${leg} yet${l.odds ? `: ${oddsWords(l.odds)}` : ""}.`;
      }
      if (l.unconfirmed) return `${leg} is on ${l.tail}, not confirmed to have Starlink.`;
      if (l.starlink === null) return `${leg} is on ${l.tail}, which we haven't checked.`;
      return `${leg} is on ${l.tail}, ${l.starlink ? "with" : "without"} Starlink.`;
    })
    .join(" ");
}

/** The same for a link's preview, whose line is cut at 158 characters: the
 * legs the headline doesn't name, each in as few words as keep its odds whole. */
const restInBrief = (rest: DayLeg[]): string =>
  rest
    .filter((l) => l.starlink !== false && !l.unconfirmed)
    .map((l) => {
      const leg = pairLabel(l);
      if (l.cancelled) return `${leg} ${cancelledClause([l])}.`;
      if (l.left) return `${leg} has already left.`;
      if (l.tail) return `${leg}: ${l.tail}, not checked.`;
      if (!l.odds) return l.dated ? `${leg}: no aircraft yet.` : `${leg} may fly: no aircraft yet.`;
      const odds = flightPhrase(l.odds.probability, l.odds.n_observations);
      return l.dated ? `${leg}: ${odds} chance.` : `If flown, ${leg}: ${odds}.`;
    })
    .join(" ");

const wireOdds = (l: WireDayLeg | undefined): Pick<DayLeg, "odds"> =>
  typeof l?.probability === "number"
    ? { odds: { probability: l.probability, n_observations: l.n_observations ?? 0 } }
    : {};

/** The date's legs as the answer itself lists them. */
export const answerLegs = (body: CheckFlightBody): DayLeg[] => {
  const notes = notConfirmed(body);
  return (body.legs ?? []).map((l): DayLeg => {
    const unconfirmed = l.hasStarlink !== true && l.tail_number && notes.get(l.tail_number);
    return {
      origin: toIata(l.origin),
      destination: toIata(l.destination),
      departure_time: l.departure_time,
      tail: l.tail_number,
      starlink: l.hasStarlink,
      dated: l.scheduled,
      ...(unconfirmed ? { unconfirmed } : {}),
      ...(l.cancelled || l.possibly_cancelled
        ? { cancelled: true, confirmed: l.cancelled === true }
        : {}),
      ...(l.left ? { left: true } : {}),
      ...wireOdds(l),
    };
  });
};

/** The date's legs on a no that isn't for all of them, split by what the card
 * says of them: the plane it describes (`named`), the no's legs, the rest. */
function partNo(body: CheckFlightBody, named: (l: DayLeg) => boolean) {
  const legs = answerLegs(body);
  const open = legs.filter((l) => l.unconfirmed);
  const nos = legs.filter((l) => l.starlink === false && !l.unconfirmed);
  if (nos.length + open.length === 0) return null;
  if (nos.length === legs.length || open.length === legs.length) return null;
  const rest = legs.filter((l) => !named(l));
  return {
    noLegs: [...new Set(nos.map(pairLabel))],
    /** The legs on a plane that is not confirmed. */
    openLegs: [...new Set(open.map(pairLabel))],
    // cancelledLegsHtml ends the card with the cancelled ones.
    others: rest.filter((l) => !l.cancelled),
    rest: restInBrief(rest),
  };
}

/** The legs a no's surfaces print beside its figure: its own, or, where none of
 * them is a plain no, the ones not confirmed. */
const partLegs = (part: NonNullable<ReturnType<typeof partNo>>) => ({
  noLegs: part.noLegs.length > 0 ? part.noLegs : part.openLegs,
});

/** The headline of a no: for the flight, or for the legs it is about. Not final
 * where such planes are often swapped for one with Starlink. On a plane that
 * is listed and not confirmed it says so, and what to do about it: someone at
 * a gate reads this line and no other. */
const noHeadline = (
  ctx: AnswerContext,
  part: ReturnType<typeof partNo>,
  ahead: AheadNote | null,
  unconfirmed: boolean,
  left: boolean
): string => {
  const day = monthDay(ctx.date, ctx.nowSec);
  const openLegs = listed(part?.openLegs ?? [], "or");
  if (part ? part.noLegs.length === 0 : unconfirmed) {
    return `Not confirmed — don't count on Starlink for ${[ctx.flightNumber, openLegs].filter(Boolean).join(" ")} on ${day}`;
  }
  const open = ahead?.unsure;
  return part
    ? `No Starlink ${open ? "so far " : ""}on ${ctx.flightNumber} ${listed(part.noLegs, "or")} on ${day}${openLegs && `, not confirmed on ${openLegs}`}`
    : open
      ? `${ctx.flightNumber} on ${day} has no Starlink plane planned so far`
      : `No — ${ctx.flightNumber} on ${day} ${left ? "didn't" : "doesn't"} have Starlink`;
};

/** A leg's plane from a read too old to name it now: the read, dated, and no Wi-Fi answer. */
function lastReadHtml(r: NonNullable<DayLeg["lastRead"]>): string {
  const plane = r.unconfirmed
    ? `${tail(r.tail)}, a plane not confirmed to have Starlink`
    : r.starlink === false
      ? `${tail(r.tail)}, a plane without Starlink`
      : tail(r.tail);
  return `Not confirmed now. Our last read, ${esc(utcDayTime(r.at))}, had ${plane}`;
}

/** The leg's own page for the date. */
const legHref = (l: DayLeg, ctx: AnswerContext) =>
  `/check-flight/${encodeURIComponent(ctx.flightNumber)}/${encodeURIComponent(ctx.date)}?origin=${encodeURIComponent(l.origin)}&destination=${encodeURIComponent(l.destination)}`;

/** "UA2213 also flies ORD → DCA on some days. If it does on Dec 26, the chance
 * of Starlink is about 6%." A leg that may not fly gets a line and its check,
 * not the rows of one we hold: every row would say again that we don't know. */
const mayFlyLines = (others: DayLeg[], ctx: AnswerContext): string =>
  others
    .filter(mayFly)
    .map((l) => {
      const day = monthDay(ctx.date, ctx.nowSec);
      const unlikely = usualPlaneOf(l, ctx);
      const then = unlikely
        ? `If it does on ${day}, Starlink is unlikely: it's ${usualPlaneBrief(unlikely)}.`
        : l.odds
          ? `If it does on ${day}, the chance of Starlink is ${flightPhrase(l.odds.probability, l.odds.n_observations)}.`
          : `We have no aircraft for that leg on ${day} yet.`;
      return ` <p data-may-fly class="mt-3 text-sm text-secondary">${wholeDates(esc(`${ctx.flightNumber} also flies ${pairLabel(l)} on some days. ${then}`))} <a href="${esc(legHref(l, ctx))}" rel="nofollow" class="text-accent hover:underline">Check ${esc(pairLabel(l))}</a></p>`;
    })
    .join("");

/** The legs a partial answer does not cover, each with what we hold and its
 * own page; those that may not fly have mayFlyLines. Under a card that opens
 * on every leg (`top`), only what those rows leave out: a leg's plane. */
function otherLegsHtml(legs: DayLeg[], ctx: AnswerContext, top = false): string {
  const others = legs.filter((l) => (top ? l.tail || l.lastRead : !mayFly(l)));
  if (others.length === 0) return "";
  const blocks = others
    .map((l) => {
      if (l.cancelled) {
        return ` <dl class="mt-3 space-y-1.5 text-sm">${row("Route", esc(pairLabel(l)))}${row("Status", l.confirmed ? "Listed as cancelled" : "May be cancelled")}</dl>`;
      }
      const rows = [
        row("Route", esc(pairLabel(l))),
        ...(l.dated ? [] : [row("That day", "May not fly. We know this leg from other days")]),
        l.left
          ? row("That day", "Has already left")
          : row(
              "Aircraft",
              l.tail ? tail(l.tail) : l.lastRead ? lastReadHtml(l.lastRead) : "Not known to us yet"
            ),
        ...(l.tail
          ? [
              l.unconfirmed
                ? row("Starlink", "Not confirmed")
                : row("Wi-Fi", l.starlink === false ? "No Starlink" : unreadWifi(ctx)),
            ]
          : []),
        ...(l.odds
          ? [
              row(
                "Odds",
                esc(
                  `${usualPlaneOf(l, ctx) ? UNLIKELY : capitalize(oddsWords(l.odds))}${l.dated ? "" : ", if it flies"}`
                )
              ),
            ]
          : []),
      ];
      const why =
        l.tail && l.unconfirmed
          ? ` <p class="mt-2 text-sm text-secondary">${notConfirmedHtml(l.tail, l.unconfirmed, ctx)}</p>`
          : "";
      if (top) {
        return `${legHeading(l, ctx)} <dl class="mt-2 space-y-1.5 text-sm">${rows.join("")}</dl>${why}`;
      }
      return ` <dl class="mt-3 space-y-1.5 text-sm">${rows.join("")}</dl>${why} <p class="mt-3 text-sm"><a href="${esc(legHref(l, ctx))}" rel="nofollow" class="text-accent hover:underline">Check ${esc(pairLabel(l))} on its own</a></p>`;
    })
    .join("");
  if (top) return blocks;
  const one = others.length === 1;
  const heading = others.some((l) => l.dated)
    ? `The other ${one ? "leg" : "legs"} that day`
    : `${one ? "Another leg" : "Other legs"} it may fly that day`;
  return ` <div class="mt-4"><h3 class="text-sm font-semibold text-primary">${heading}</h3>${blocks}</div>`;
}

/** Live TV goes by aircraft type: legs on types that differ each get their own line. */
function liveTvLines(flights: WireFlight[], ctx: AnswerContext): string {
  const first = flights[0] ?? {};
  if (!ctx.liveTv) return "";
  const tier = (f: WireFlight) => seatbackLiveTv(f.fleet_type, f.aircraft_type);
  const labels = legLabels(flights, ctx);
  const labelled = flights.flatMap((f, i) => (labels[i] ? [{ f, label: labels[i] }] : []));
  if (labelled.length < 2 || labelled.every(({ f }) => tier(f) === tier(labelled[0].f))) {
    return liveTvLine(first, ctx);
  }
  return labelled
    .map(({ f, label }, i) => liveTvLine(f, ctx, `${label}: `, i === labelled.length - 1))
    .join("");
}

/** Zones of the contiguous US, whose airports' ICAO codes are K plus the IATA
 * code. HNL is PHNL and YVR is CYVR: a K there names no airport. */
const K_ZONES =
  /^America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Detroit|Boise|Indiana\/|Kentucky\/|North_Dakota\/)/;
/** The airports in those zones whose code is another: Kalispell, FCA, is KGPI.
 * Every one we place, from OurAirports' airports.csv of 26 Dec 2026. */
const NOT_K =
  /^(AZA|BKG|BLD|BYW|CLD|DSI|DTR|ESD|FCA|FRD|HHH|MQT|NPT|OCE|SCE|TIJ|TKF|TSM|USA|UST|YAM|YUM|YXX)$/;

/** The flight on FlightAware: that day's leg where both airports' codes there
 * are known, else the number's own page, which lists its days. */
function flightAwareLink(f: WireFlight, ctx: AnswerContext): string {
  if (!f.flight_number) return "";
  const dep = toIata(f.departure_airport);
  const arr = toIata(f.arrival_airport);
  const utcDate = f.departure_time
    ? new Date(f.departure_time * 1000).toISOString().slice(0, 10).replace(/-/g, "")
    : ctx.date.replace(/-/g, "");
  const icao = (c: string) =>
    K_ZONES.test(ctx.zoneFor(c) ?? "") && !NOT_K.test(c) ? `K${c}` : null;
  const [from, to] = [icao(dep), icao(arr)];
  const page = `https://www.flightaware.com/live/flight/${encodeURIComponent(f.flight_number)}`;
  const url = from && to ? `${page}/history/${utcDate}/${from}/${to}` : page;
  return ` <p class="mt-3 text-sm"><a href="${esc(url)}" target="_blank" rel="nofollow noopener noreferrer" class="text-accent hover:underline">View on FlightAware</a></p>`;
}

/** What the day's other flights are called, here and in the calendar entry: a
 * plain "Starlink flights" only while we are sure of one of them. */
export function alternativesTitle(list: readonly ListedDoubt[]): string {
  const doubt = sharedDoubt(list);
  if (doubt === "planned") return "Starlink planned on this route that day";
  return doubt
    ? `${capitalize(doubt)} Starlink on this route that day`
    : "Starlink flights on this route that day";
}

function alternativesHtml(
  list: WireAlternative[] | undefined,
  ctx: AnswerContext,
  origin?: string | null
) {
  if (!list?.length) return "";
  const legend = doubtLegend(list);
  const items = list
    .map(
      (a) =>
        `<li><a href="/check-flight/${encodeURIComponent(a.flight_number)}/${encodeURIComponent(ctx.date)}" class="text-accent hover:underline">${esc(a.flight_number)}</a> at ${esc(departs(a.departure_time, origin, ctx).time)} · ${listedTail(a.tail_number, ctx)}${doubtWord(a) ? ` ${doubtWord(a)}` : ""}${typeName(a.aircraft_type)}</li> `
    )
    .join("");
  return ` <div class="mt-4"><h3 class="text-sm font-semibold text-primary">${alternativesTitle(list)}</h3> <ul class="mt-1 space-y-1 text-sm text-secondary">${items}</ul>${legend ? ` <p class="mt-1 text-xs text-muted">${legend}</p>` : ""}</div>`;
}

type RouteLineFor =
  | { no: true; origin?: string | null; destination?: string | null }
  | { odds: number };

/**
 * One line under a no or odds answer: the other flights on its route likely
 * to have Starlink, on that route's page. A no counts every one; odds count
 * those that beat its own figure, or its leg's where the answer lists them. No line where none does, so it never
 * leads to a page that has nothing better to show: `miss` then says which
 * rule left it out, for the answer's view count alone.
 */
export function routeLine(
  ctx: AnswerContext,
  answer: RouteLineFor
): { html: string; miss?: RouteLineMiss } {
  const none = (miss: RouteLineMiss) => ({ html: "", miss });
  if (!ctx.routePlannerEnabled) return none("off");
  // A day already over has no flight left to take instead.
  if (datePassed(ctx)) return none("passed");
  if (ctx.routeUnread) return none(ctx.routeUnread);
  const routes = ctx.routeNext ?? [];
  // A no that names its route goes by that route alone.
  const named = "no" in answer && answer.origin ? answer : null;
  const byName = !!named;
  const want = named?.destination
    ? { origin: toIata(named.origin), destination: toIata(named.destination) }
    : null;
  const pick = <T extends { origin: string; destination: string; lead?: true }>(list: T[]) =>
    byName
      ? want
        ? list.find((r) => r.origin === want.origin && r.destination === want.destination)
        : undefined
      : list.find((r) => r.lead);
  const route = pick(routes);
  if (!route) {
    const dropped = pick(ctx.routeDropped ?? []);
    if (dropped) return none(dropped.why);
    // A no on a route the server never read: a re-check found another plane.
    return none(want ? "other_route" : "no_route");
  }
  if (!/^[A-Z]{3}$/.test(route.origin) || !/^[A-Z]{3}$/.test(route.destination)) {
    return none("no_route");
  }
  // On its route a leg listed under the answer is held to its own odds.
  const leg = ctx.legOdds?.find(
    (l) => l.origin === route.origin && l.destination === route.destination
  );
  const own = leg?.usualPlane ? 0 : leg?.probability;
  // Nothing reads as better than "over 99%", though another's 100% is more.
  const beats = (p: number, odds: number) => odds <= 0.99 && p > odds;
  const n =
    "no" in answer
      ? route.flights.length
      : route.flights.filter((f) => beats(f.p, own ?? answer.odds)).length;
  if (n === 0) return none("no" in answer ? "none_likely" : "not_better");
  const path = `/route-planner/${route.origin}/${route.destination}${route.date ? `?date=${encodeURIComponent(route.date)}` : ""}`;
  const flights = `${n === 1 ? "the" : fmt(n)} ${route.origin} → ${route.destination} flight${n === 1 ? "" : "s"}`;
  const text =
    "no" in answer
      ? `See ${flights} likely to have Starlink`
      : `See ${flights} with better Starlink odds`;
  return {
    html: ` <p data-route-next="${"no" in answer ? "no" : "odds"}" class="mt-3 text-sm"><a href="${esc(path)}" rel="nofollow" class="text-accent hover:underline">${esc(text)}</a></p>`,
  };
}

/** routeLine's line alone. */
export const routeNextLine = (ctx: AnswerContext, answer: RouteLineFor): string =>
  routeLine(ctx, answer).html;

/** A card's routeMiss, where its route line left one. */
const missOf = (line: { miss?: RouteLineMiss } | null) =>
  line?.miss ? { routeMiss: line.miss } : {};

/** Anchor of the calendar offer, for links from the undated flight page. */
export const CALENDAR_OFFER_ID = "flight-calendar";

/** The feed serves this flight and date: same gate as /cal (src/server/watch.ts). */
export const calendarOffered = (
  ctx: Pick<
    AnswerContext,
    "watchEnabled" | "date" | "daysOut" | "nowSec" | "originZone" | "otherZones"
  >
) => ctx.watchEnabled && !datePassed(ctx) && ctx.daysOut <= WATCH_MAX_DAYS_OUT;

// Each sentence claims only what the feed does (src/utils/ics.ts): the event is
// re-rendered from our rows on every fetch, and the app decides when to fetch.
const CALENDAR_LEAD_FIRM =
  "The event shows this answer and changes if we see a different aircraft on the flight.";
const CALENDAR_LEAD_PENDING =
  "The event shows today's answer, then the aircraft and a yes or no once we see it assigned, usually about 2 days before departure. It changes again if the aircraft is swapped.";
/** Alaska doesn't say which of its 737s and 787s have Starlink, so its plane's
 * own answer can be that type's count, no yes or no. */
const calendarLead = (ctx: AnswerContext, firm: boolean) =>
  firm
    ? CALENDAR_LEAD_FIRM
    : ctx.airlineName === "Alaska Airlines"
      ? CALENDAR_LEAD_PENDING.replace("a yes or no", "its answer")
      : CALENDAR_LEAD_PENDING;
const CALENDAR_LAG =
  "Your calendar app fetches changes on its own schedule, from about hourly to once a day, so this is not an instant alert.";

const CALENDAR_BUTTON =
  "inline-flex min-h-11 items-center rounded border border-neutral bg-base px-3 text-sm text-primary transition-colors hover:border-accent hover:text-accent focus:outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/50";

const CALENDAR_TITLE = "Add this flight to your calendar";

// On a phone the offer folds to one row, so the first screen holds the answer,
// the odds and the form's date box; tapping the row opens it in place. From sm
// up the stylesheet shows the fold's content and hides its row, so a wider
// screen reads the offer as before; the page script then sets it open too
// (src/client/entries/check-flight.ts). A browser that can't style
// ::details-content shows the row there until the fold opens, by the script
// or a click, and hides it once open, so the title never shows twice.
const CALENDAR_FOLD = "sm:details-content:[content-visibility:visible]";
const CALENDAR_SUMMARY =
  "flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-primary hover:text-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 [&::-webkit-details-marker]:hidden sm:group-open/cal:hidden sm:supports-[selector(::details-content)]:hidden";
const CHEVRON =
  '<svg class="h-4 w-4 flex-shrink-0 text-muted transition-transform group-open/cal:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>';

/**
 * The calendar offer. The two subscriptions keep fetching the feed; the file
 * is imported once and never fetched again, so it is set apart and says so.
 * On a page for one leg the address names it, so that the entry is for the
 * flight on the page and not for the number's first one that day.
 */
function watchRow(ctx: AnswerContext, firm: boolean): string {
  if (!calendarOffered(ctx)) return "";
  const leg = legQuery(ctx.leg);
  const path = `/cal/${encodeURIComponent(ctx.flightNumber)}/${encodeURIComponent(ctx.date)}.ics${leg ? `?${leg}` : ""}`;
  const webcal = `webcal://${ctx.host}${path}`;
  const google = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`;
  const heading = `${CALENDAR_OFFER_ID}-title`;
  const add = '<span class="sr-only">Add to </span>';
  return ` <section id="${CALENDAR_OFFER_ID}" aria-labelledby="${heading}" class="mt-3 border-t border-subtle sm:mt-4 sm:pt-4"><details class="group/cal ${CALENDAR_FOLD}"><summary class="${CALENDAR_SUMMARY}">${CALENDAR_TITLE}${CHEVRON}</summary> <h3 id="${heading}" class="text-sm font-semibold text-primary max-sm:sr-only">${CALENDAR_TITLE}</h3> <p class="mt-1 text-sm text-secondary">${calendarLead(ctx, firm)}</p> <ul class="mt-3 flex flex-wrap gap-2"><li><a href="${esc(webcal)}" data-watch="webcal" class="${CALENDAR_BUTTON}">${add}Apple Calendar or Outlook</a></li> <li><a href="${esc(google)}" data-watch="google" target="_blank" rel="noopener noreferrer" class="${CALENDAR_BUTTON}">${add}Google Calendar</a></li></ul> <p class="mt-3 text-xs text-muted">${CALENDAR_LAG} Or <a href="${esc(path)}" data-watch="ics" download${leg ? ' rel="nofollow"' : ""} class="text-accent underline hover:no-underline">download the event as a file</a>, a one-time copy that will not update.</p>${noticeRow(ctx)}</details></section>`;
}

/** The notice control's wrapper, found by the page script. */
export const NOTICE_CONTROL_ID = "flight-notice";

/**
 * "Tell me if this changes", under the calendar offer. Drawn hidden: the
 * page script shows it only where the browser can take a notice, and on an
 * iPhone outside a home-screen site it shows the hint instead, so the
 * calendar above stays the way to follow the flight there.
 */
function noticeRow(ctx: AnswerContext): string {
  if (!ctx.noticeKey) return "";
  return ` <div id="${NOTICE_CONTROL_ID}" data-notice-key="${esc(ctx.noticeKey)}" hidden class="mt-4"><button type="button" data-notice-toggle hidden class="${CALENDAR_BUTTON}">Tell me if this changes</button> <p data-notice-status hidden class="mt-2 text-xs text-muted">${NOTICE_LEAD}</p><p data-notice-ios hidden class="mt-2 text-xs text-muted">On an iPhone, notices work once this site is added to your Home Screen. The calendar above follows the flight without that.</p></div>`;
}

export const NOTICE_LEAD =
  "A browser notice when we see a different aircraft on this flight or its Starlink answer changes, and once when the aircraft is first assigned. No account or email. It stops after departure.";

/** The page's one swap caveat: firm cards carry it, nothing else repeats it. */
export const CHANGE_NOTE = "Aircraft can be swapped before departure.";
const LEFT_NOTE = "This flight has left.";

/** How far to trust an answer hours ahead, straight under its headline: the
 * share is part of the answer, and the card then has no CHANGE_NOTE. */
const aheadLine = (ahead: AheadNote | null) =>
  ahead
    ? `<p data-ahead class="mt-2 text-sm text-secondary">${wholeDates(esc(ahead.brief))}</p>`
    : "";

/** The caveat with its remedy right under it: a calendar event that follows a
 * swap. A flight that has left can't be swapped, and says so instead. */
function swapNote(ctx: AnswerContext, ahead: AheadNote | null, left: boolean): string {
  const said = left
    ? [LEFT_NOTE]
    : [ctx.seenAt && !ahead?.oldRead ? seenNote(ctx.seenAt) : "", ahead ? "" : CHANGE_NOTE].filter(
        Boolean
      );
  const note =
    said.length > 0 ? ` <p class="mt-3 text-sm text-muted">${esc(said.join(" "))}</p>` : "";
  return `${note}${watchRow(ctx, true)}`;
}

/** A read-back sighting dated in UTC: true however late the page is read. */
export const seenNote = (seenAt: number) => `Aircraft as of ${utcDayTime(seenAt)}.`;

/** A no's one aircraft and what it has instead, as the card's rows say it;
 * null for any other answer, and for a no that names several aircraft. */
export function noPlaneLine(body: CheckFlightBody): string | null {
  const segments = body.fallback?.segments ?? [];
  const [only] = segments;
  const open = only && notConfirmed(body).get(only.tail_number);
  if (body.hasStarlink !== false || segments.length !== 1) return null;
  if (open) return open;
  if (only.hasStarlink !== false) return null;
  const type = only.aircraft_model ? ` (${aircraftName(only.aircraft_model)})` : "";
  return `${only.tail_number}${type} has ${wifiPhrase(only.verified_wifi)}.`;
}

/** The planes an answer calls not confirmed, each with the sentence that says why. */
export const notConfirmed = (body: Pick<CheckFlightBody, "not_confirmed">): Map<string, string> =>
  new Map((body.not_confirmed ?? []).map((p) => [p.tail_number, p.note]));

/** What someone at the gate is to make of it, where no headline says so. */
export const UNCONFIRMED_ADVICE = "Don't count on Starlink on this flight.";

/** That sentence, with its plane linked to its own page. */
const notConfirmedHtml = (t: string, note: string, ctx: AnswerContext): string =>
  wholeDates(esc(note)).replace(esc(t), () => listedTail(t, ctx));

const listed = (items: string[], last: string) =>
  items.length < 3
    ? items.join(` ${last} `)
    : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`;

/**
 * The headline of a lookup that found the number's aircraft and can't say no
 * for all of them: at least one is a tail we hold no check for. It names that
 * tail, with its leg where the legs are known, and says no only for the legs
 * whose aircraft we did check. The API answers such a date `hasStarlink:
 * false` once any leg is a checked no, so the unchecked tail can sit anywhere
 * in the list.
 */
function uncheckedHeadline(
  on: string,
  segments: WireSegment[],
  ctx: AnswerContext,
  notes: ReadonlyMap<string, string>
): string {
  const labels = legLabels(
    segments.map((s) => ({
      tail_number: s.tail_number,
      departure_airport: s.origin,
      arrival_airport: s.destination,
      departure_time: s.departure_time,
    })),
    ctx
  );
  // One plane on one leg is the whole flight; a leg label would add nothing.
  const byLeg = segments.length > 1 && labels.every(Boolean);
  const legsOf = (checkedNo: boolean) => {
    const legs = new Map<string, string[]>();
    segments.forEach((s, i) => {
      if ((s.hasStarlink === false) !== checkedNo) return;
      const held = legs.get(s.tail_number) ?? [];
      const label = labels[i];
      if (byLeg && label && !held.includes(label)) held.push(label);
      legs.set(s.tail_number, held);
    });
    return [...legs];
  };
  const unchecked = legsOf(false).map(([t, legs]) =>
    byLeg ? `${t} for ${listed(legs, "and")}` : t
  );
  const nos = legsOf(true).filter(([t]) => !notes.has(t));
  const open = legsOf(true)
    .filter(([t]) => notes.has(t))
    .map(([t, legs]) => `; Starlink not confirmed on ${byLeg ? `${listed(legs, "or")} (${t})` : t}`)
    .join("");
  const no =
    nos.length === 0
      ? ""
      : byLeg
        ? `; no Starlink on ${listed(
            nos.map(([t, legs]) => `${listed(legs, "or")} (${t})`),
            "or"
          )}`
        : `; ${listed(
            nos.map(([t]) => t),
            "and"
          )} ${nos.length === 1 ? "doesn't" : "don't"} have Starlink`;
  return `Not sure yet — ${on} is on ${listed(unchecked, "and")}, ${unreadPlane(ctx)}${no}${open}`;
}

function card(
  answer: AnswerTone,
  headline: string,
  body: string,
  /** What the card opens with where one headline isn't true of every leg (dayLegsTop). */
  top?: string
): string {
  const tone = ANSWER_TONE[answer];
  return `<div class="rounded-lg border p-5 ${TONE_CARD[tone] ?? NEUTRAL_CARD}" data-tone="${answer}">${top || `<h2 class="font-display text-xl ${headlineClass(tone)} text-balance">${wholeDates(esc(headline))}</h2>`} ${body}</div>`;
}

type Said = Pick<LegAnswer, "word" | "note">;
/** How a leg's row words a yes and a no for the legs a card answers: by the
 * leg's own plane, since one may be often swapped and another hardly ever. */
interface LegWords {
  yes: (leg: Pair) => Said;
  no: (leg: DayLeg) => Said;
}

/** A planned plane's answer in firmAnswer's words: "Planned" and "Not so far"
 * where such planes are often swapped. */
const yesSaid = (word: "Yes" | "Probably" | "Likely yes", planned: boolean): Said =>
  planned ? { word: "Planned", note: "can change" } : { word };
const noSaid = (ahead?: AheadNote | null): Said =>
  ahead?.unsure ? { word: "Not so far", note: "can change" } : { word: "No" };

/**
 * A leg's no as its own page words it, by its own plane's `type`. The API's
 * legs carry none, so one that only a re-check names has none here: hours
 * ahead its no says that it can change, which is true on every type.
 */
function legNo(l: DayLeg, ctx: AnswerContext, type?: string | null): Said {
  if (ctx.aheadShares !== AHEAD_SHARES.airline) return noSaid();
  const aircraft_type = type ?? (l.tail ? ctx.planeTypes?.[l.tail] : undefined);
  const { departure_time } = l;
  const farAhead = (departure_time ?? 0) - ctx.nowSec >= NO_NOTE_FROM_HOURS * 3600;
  if (!aircraft_type && farAhead) return { word: "No", note: "can change" };
  return noSaid(noAhead(ctx.aheadShares, [{ aircraft_type, departure_time }], ctx.nowSec));
}

/** Whether the date asked is over where the leg leaves. */
function legOver(l: DayLeg, ctx: AnswerContext): boolean {
  const zone = ctx.zoneFor(l.origin);
  return l.over === true || (!!zone && ctx.date < zonedIsoDate(ctx.nowSec, zone));
}

/** The odds a leg's own page gives: the body's, else the page's (legsAtEnds). */
function ownOdds(l: DayLeg, ctx: AnswerContext): DayLeg["odds"] | null {
  if (l.odds) return l.odds;
  const own = ctx.legsAtEnds?.find((o) => samePair(o, l));
  return own && own.probability !== null
    ? { probability: own.probability, n_observations: own.n_observations }
    : null;
}

/** A leg of the date as its row at the top of the card. */
function legAnswer(l: DayLeg, ctx: AnswerContext, words: LegWords): LegAnswer {
  const over = legOver(l, ctx);
  const said = (): Said & Pick<LegAnswer, "detail"> => {
    if (l.cancelled) return { word: l.confirmed ? "Cancelled" : "May be cancelled" };
    if (l.starlink) return words.yes(l);
    if (l.unconfirmed) return { word: "Not confirmed" };
    if (l.starlink === false) return words.no(l);
    if (l.tail) return { word: ctx.wholeTypes ? "Not on our list" : "Not checked" };
    if (l.left) return { word: "Has left" };
    const odds = over ? null : ownOdds(l, ctx);
    return odds ? oddsWord({ ...odds, usualPlane: usualPlaneOf(l, ctx) }) : { word: "Not known" };
  };
  const row = said();
  const unknown = over
    ? "no plane on record"
    : l.dated
      ? "no plane yet"
      : "no schedule or plane yet";
  const detail = [
    l.departure_time ? departs(l.departure_time, l.origin, ctx).time : "",
    l.tail && (l.left || hasLeft(ctx, l.origin, l.tail)) ? "has left" : "",
    l.tail || l.cancelled || l.left ? "" : unknown,
    row.detail ?? "",
  ].filter(Boolean);
  return {
    origin: l.origin,
    destination: l.destination,
    ...row,
    ...(detail.length > 0 ? { detail: detail.join(", ") } : {}),
  };
}

const legHeading = (l: Pair, ctx: AnswerContext) =>
  ` <h3 class="mt-4 text-sm font-semibold text-primary">${esc(legCities(l, ctx.cities ?? {}))}</h3>`;

/**
 * What the card of a number asked with no airport opens with where its answer
 * isn't for every leg of the date: each leg in flying order, with its own
 * answer. A traveller knows their number and day, not that another flight
 * shares them, and takes the first answer on the page as theirs. Null where
 * one answer holds for all, or the page is about one leg.
 */
function dayLegsTop(
  legs: DayLeg[],
  ctx: AnswerContext,
  words: LegWords
): { html: string; unknown: Pair[] } | null {
  if (!ctx.cities || legs.length < 2) return null;
  // As the number flies them, not by the day's clock: the NRT-KHH half of
  // yesterday's UA837 leaves before today's SFO-NRT.
  const inOrder = asTheyConnect(inTravelOrder(legs));
  const day = monthDay(ctx.date, ctx.nowSec);
  const rows = inOrder.map((l) => legAnswer(l, ctx, words));
  return {
    html: legAnswersHtml(ctx.flightNumber, ctx.date, day, rows, ctx.cities),
    unknown: inOrder
      .filter((l) => !l.tail && !l.cancelled && !l.left && !legOver(l, ctx))
      .map(({ origin, destination }) => ({ origin, destination })),
  };
}

const unknownLegs = (top: ReturnType<typeof dayLegsTop>) =>
  top?.unknown.length ? { unknownLegs: top.unknown } : {};

/** A forecast's rows, each leg's own odds, where those are too far apart for
 * the number's one `figure`; else null. The calendar entry says the same. */
export function legOddsRows(
  figure: number,
  legs: readonly LegOdds[],
  cancelledLegs: readonly (Pair & { confirmed?: boolean })[] = []
): LegAnswer[] | null {
  if (legs.length < 2) return null;
  const off = (l: Pair) =>
    cancelledLegs.find((c) =>
      samePair({ origin: toIata(c.origin), destination: toIata(c.destination) }, l)
    );
  const flying = legs.filter((l) => !off(l));
  if (!legsApart(figure, flying)) return null;
  return legs.map((l): LegAnswer => {
    const pair = { origin: l.origin, destination: l.destination };
    const cancelled = off(l);
    if (cancelled) return { ...pair, word: cancelled.confirmed ? "Cancelled" : "May be cancelled" };
    const { probability, n_observations, usualPlane } = l;
    if (probability === null) return { ...pair, word: "Not known" };
    return { ...pair, ...oddsWord({ probability, n_observations, usualPlane }) };
  });
}

/** What the card opens with for them, in place of its headline. */
function legOddsTop(
  figure: number,
  body: CheckFlightBody,
  ctx: AnswerContext
): { html: string } | null {
  const rows = ctx.cities && legOddsRows(figure, ctx.legOdds ?? [], body.cancelled_legs);
  if (!rows || !ctx.cities) return null;
  const day = monthDay(ctx.date, ctx.nowSec);
  return { html: legAnswersHtml(ctx.flightNumber, ctx.date, day, rows, ctx.cities) };
}

/**
 * The row of a leg whose plane the page didn't know, from the answer its own
 * page would get (`body`, asked for that leg alone): null where that names no
 * plane and no odds, or is not about that leg alone.
 */
export function foundLeg(
  body: CheckFlightBody,
  leg: { origin: string; destination: string },
  ctx: AnswerContext
): LegAnswer | null {
  if (body.leg?.match === "unscoped") return null;
  const usualPlane = usualPlaneOf(leg, ctx);
  const own = {
    ...ctx,
    leg,
    usualPlane,
    dayLegs: undefined,
    legOdds: undefined,
    cities: undefined,
  };
  const answer = answerCard(body, own);
  if (answer.noLegs || answer.yesLegs) return null;
  const pair = { origin: leg.origin, destination: leg.destination };
  if (isOff(body)) {
    return { ...pair, word: body.cancelled ? "Cancelled" : "May be cancelled" };
  }
  const p = body.prediction;
  if (!answer.firm) {
    if (!p || !answer.odds) return null;
    const odds = oddsWord({
      probability: p.probability,
      n_observations: p.n_observations ?? 0,
      ...(answer.unlikely ? { usualPlane } : {}),
    });
    return {
      ...pair,
      ...odds,
      detail: ["no plane yet", odds.detail].filter(Boolean).join(", "),
    };
  }
  const flight = body.flights?.[0];
  const segment = body.fallback?.segments?.[0];
  const time = flight?.departure_time ?? segment?.departure_time;
  const type = flight?.aircraft_type ?? segment?.aircraft_model;
  const detail = [
    time ? departs(time, leg.origin, ctx).time : "",
    answer.left ? "has left" : "",
    type ? aircraftName(type) : "",
  ].filter(Boolean);
  const unsure = answer.ahead?.unsure === true;
  const words: Partial<Record<AnswerTone, Said>> = {
    yes: yesSaid("Yes", unsure),
    probably: yesSaid("Probably", unsure),
    likely_yes: yesSaid("Likely yes", unsure),
    no: noSaid(answer.ahead),
    unconfirmed: { word: "Not confirmed" },
    unknown: { word: ctx.wholeTypes ? "Not on our list" : "Not checked" },
  };
  const said = words[answer.tone];
  return said
    ? { ...pair, ...said, ...(detail.length > 0 ? { detail: detail.join(", ") } : {}) }
    : null;
}

/** The API's lead on a subfleet answer, "~4% Starlink probability: ", which
 * the card's headline already says. The share's edges take no "~". */
export const SHARE_LEAD = /^(?:~\d+|<1|>99)% Starlink probability: /;

function probabilityBar(p: number, answer: AnswerTone, tracked = 1): string {
  return meterHtml(p, {
    color: toneColor(ANSWER_TONE[answer]),
    size: "md",
    className: "mt-3",
    bg: "bg-base",
    label: `${flightLabel(p, tracked)} chance of Starlink`,
  });
}

/** The API's degraded-FR24 sentence, when present; the rest of the message is restated here. */
function degradedNote(message: string | undefined): string | null {
  return message && /couldn't confirm/i.test(message)
    ? "We couldn't confirm the aircraft assignment just now. Try again shortly."
    : null;
}

/** The sentence a forecast card prints after its basis: a degraded lookup's
 * notice, else the swap caveat when an aircraft is already named, else when a
 * firm answer comes. Odds lowered for want of a Starlink plane say why
 * instead. A dated page's meta description prints it too. */
export function forecastNote(body: CheckFlightBody, ctx: AnswerContext): string {
  return (
    degradedNote(body.message) ??
    ctx.lowOddsNote ??
    (body.assignment?.tail_number
      ? CHANGE_NOTE
      : checkAgainNote(ctx.aircraftTiming ?? AIRLINE_ASSIGNS, ctx.airlineName, ctx.daysOut))
  );
}

/** forecastNote as the card prints it, after the installs its odds leave out. Not
 * those beside a note on a move of numbers: odds of an old route aren't said to
 * rise, as on a new one the higher of them came out lower. A date not on sale yet
 * has its own words there; the meta description keeps the sentence for every date. */
const cardNote = (body: CheckFlightBody, ctx: AnswerContext): string =>
  notOnSale(ctx)
    ? NOT_ON_SALE_NOTE
    : `${ctx.laterInstalls && !ctx.movedNote ? `${ctx.laterInstalls} ` : ""}${forecastNote(body, ctx)}`;

/**
 * An answer that rests on the airline's own count at either end of it: none
 * connected, or every one. A count is the airline's and has a date, so the
 * headline says whose it is and when, never our "0%" or our yes. The API's
 * sentence stays under it. Null for any share in between, which reads as odds.
 */
function countedAnswer(
  body: CheckFlightBody,
  ctx: AnswerContext,
  on: string,
  probability: number | null
): FlightAnswer | null {
  const c = body.airline_count;
  if (
    !c ||
    typeof c.airline !== "string" ||
    typeof c.aircraft !== "string" ||
    typeof c.as_of !== "string" ||
    typeof c.connected !== "number" ||
    typeof c.total !== "number"
  ) {
    return null;
  }
  const none = probability !== null && probability <= 0;
  const every = probability === null && c.total > 0 && c.connected >= c.total;
  if (!none && !every) return null;
  const whose = `${c.airline}'s own count (${monthDay(c.as_of, ctx.nowSec)})`;
  const headline = every
    ? `By ${whose}, every ${c.aircraft} is connected — we haven't confirmed the one on ${on}`
    : c.connected <= 0
      ? `Not yet for ${on} — ${whose} has no ${c.aircraft} connected`
      : `Not yet for ${on}, by ${whose}`;
  const tone: AnswerTone = every ? "unknown" : probTier(0);
  const said = capitalize((body.message ?? "").replace(SHARE_LEAD, ""));
  const note = cardNote(body, ctx);
  const next = every ? null : routeLine(ctx, { odds: 0 });
  const html = card(
    tone,
    headline,
    `<p class="mt-3 text-sm text-secondary">${wholeDates(esc(said))} ${esc(note)}</p>${next?.html ?? ""}${watchRow(ctx, false)}`
  );
  return { tone, headline, html, firm: false, ...missOf(next) };
}

/**
 * What an answer said, as the homepage's "Your flights" keeps it and compares
 * it later (src/client/recent-checks.ts). One builder for the flight page, its
 * live re-check and the row's own answer, so all three keep the same facts.
 */
export function answerShown(answer: FlightAnswer, body: CheckFlightBody) {
  return {
    tone: answer.tone,
    firm: answer.firm,
    tails: answerTails(body),
    headline: answer.headline,
    ...(body.hasStarlink === true && answer.ahead?.unsure ? { planned: true as const } : {}),
    ...(answer.odds ? { odds: answer.odds } : {}),
  };
}

/**
 * The aircraft an answer names, sorted: a yes's planes, a no's, or the one a
 * type answer was scheduled on. Empty for an answer that names none.
 */
export function answerTails(body: CheckFlightBody): string[] {
  const named =
    body.hasStarlink === true
      ? (body.flights ?? []).map((f) => f.tail_number)
      : body.hasStarlink === false
        ? [
            ...(body.fallback?.segments ?? []).map((s) => s.tail_number),
            body.message?.match(/assigned to tail (\S+),/)?.[1],
          ]
        : [body.assignment?.tail_number];
  return [...new Set(named.filter((t): t is string => !!t))].sort();
}

/** The answer has a page worth passing on: not a failed lookup, and not a
 * date already over, whose card says only that we can't tell. */
export const shareOffered = (body: CheckFlightBody, ctx: AnswerContext) =>
  !!ctx.shareUrl && !body.error && !datePassed(ctx);

/** Every aircraft that can fly the number has Starlink, by its type alone. */
export const typeRuleYes = (body: CheckFlightBody): boolean =>
  body.confidence === "type" && (body.prediction?.probability ?? 0) >= 1 && !body.airline_count;

/** The answer card, with the share control as its last line for every verdict alike. */
export function renderFlightAnswer(body: CheckFlightBody, ctx: AnswerContext): FlightAnswer {
  const answer = answerCard(body, ctx);
  const last = [
    // A yes says it in its message, and a cancelled flight in its headline.
    body.hasStarlink === true || isOff(body) ? "" : cancelledLegsHtml(body, ctx),
    ctx.shareUrl && shareOffered(body, ctx) ? shareControlHtml(ctx.shareUrl) : "",
  ].join("");
  if (!last) return answer;
  // card() closes with the one </div> this goes in front of.
  return { ...answer, html: `${answer.html.slice(0, -"</div>".length)}${last}</div>` };
}

/** Every leg asked about is cancelled, or may be: the answer names no aircraft and no odds. */
export const isOff = (body: Pick<CheckFlightBody, "cancelled" | "possibly_cancelled">): boolean =>
  body.cancelled === true || body.possibly_cancelled === true;

/** The legs of the number that are cancelled, under an answer about its other legs. */
function cancelledLegsHtml(body: CheckFlightBody, ctx: AnswerContext): string {
  const legs = body.cancelled_legs ?? [];
  if (legs.length === 0) return "";
  const said = cancelledKinds(legs).map(
    (kind) => `${listed(kind.map(pairLabel), "and")} ${cancelledClause(kind)}`
  );
  const text = `${said.join(" and ")}. Check with ${ctx.airlineName}.`;
  return ` <p class="mt-3 text-sm text-secondary">${esc(text)}</p>`;
}

function answerCard(body: CheckFlightBody, ctx: AnswerContext): FlightAnswer {
  const fn = ctx.flightNumber;
  const on = `${fn} on ${monthDay(ctx.date, ctx.nowSec)}`;

  if (body.error) {
    const headline = `We couldn't check ${fn}`;
    return {
      tone: "unknown",
      headline,
      firm: false,
      html: card(
        "unknown",
        headline,
        `<p class="mt-2 text-sm text-secondary">${esc(body.error)}</p>`
      ),
    };
  }

  if (isOff(body)) {
    const legs = body.cancelled_legs ?? [];
    const past = datePassed(ctx);
    const [first = [], ...rest] = cancelledKinds(legs);
    const headline = [
      `${[fn, listed(first.map(pairLabel), "and")].filter(Boolean).join(" ")} on ${monthDay(ctx.date, ctx.nowSec)} ${cancelledClause(first, past)}`,
      ...rest.map((kind) => `${listed(kind.map(pairLabel), "and")} ${cancelledClause(kind, past)}`),
    ].join(" and ");
    const doubt = cancelledDoubt(legs, past);
    const ask = past
      ? `Check with ${ctx.airlineName} for what happened to it.`
      : `Check with ${ctx.airlineName}.`;
    const back = past || doubt ? "" : "If it is put back on, this page shows its aircraft again.";
    const text = [doubt, ask, back].filter(Boolean).join(" ");
    return {
      tone: "unknown",
      headline,
      firm: false,
      html: card("unknown", headline, `<p class="mt-2 text-sm text-secondary">${esc(text)}</p>`),
    };
  }

  if (body.not_listed) {
    const headline = `We find no ${on}`;
    const day = (date: string) =>
      `<a href="/check-flight/${encodeURIComponent(fn)}/${encodeURIComponent(date)}" rel="nofollow" class="text-accent hover:underline">${esc(monthDay(date, ctx.nowSec))}</a>`;
    const { previous, next } = body.not_listed;
    const text = `The schedule we read has it on ${day(previous)} and next on ${day(next)}, so ${esc(monthDay(ctx.date, ctx.nowSec))} may be a day it doesn't fly. We could be missing it: check the date and number with ${ctx.airlineName}.`;
    return {
      tone: "unknown",
      headline,
      firm: false,
      html: card("unknown", headline, `<p class="mt-2 text-sm text-secondary">${text}</p>`),
    };
  }

  if (body.hasStarlink === true) {
    const flights = body.flights ?? [];
    const first = flights[0] ?? {};
    const status = yesStatus(flights, body.confidence !== "likely", ctx);
    // After a re-check the answer's legs are newer than the page's, which add
    // only an old read of a leg's plane and whether its date is over.
    const told = answerLegs(body);
    const others = uncoveredInOrder(flights, told.length > 0 ? told : ctx.dayLegs).map((l) => {
      const sent = l.tail ? undefined : ctx.dayLegs?.find((d) => samePair(d, l));
      return sent ? { ...l, lastRead: sent.lastRead, over: sent.over } : l;
    });
    const partial = others.length > 0;
    const read = flights.map((f) => ({ ...f, last_updated: body.schedule_read_at }));
    const ahead = yesAhead(ctx.aheadShares, read, ctx.nowSec);
    const planned = ahead?.unsure === true;
    const probably = status === LISTED_UNVERIFIED;
    const likely = listedOnly(status, ctx);
    const left = flights.every((f) => flightLeft(f, ctx)) && noneAhead(others, ctx);
    const why = (body.first_read ?? body.shop_exit ?? body.listing)?.note;
    const headline = partial
      ? partialHeadline(on, flights, others, status, ctx, planned)
      : `${planned ? `${on} has ${PLANNED}` : `${probably ? "Probably" : likely ? "Likely yes" : "Yes"} — ${on} ${haveStarlink(flights, ctx)}`} (${[yesPlanes(flights, ctx), status].filter(Boolean).join(", ")})`;
    const legs = flights.map((f) => flightRows(f, ctx)).join("");
    const covered = flights.flatMap((f): DayLeg[] => {
      const pair = flightPair(f);
      if (!pair) return [];
      const { departure_time = null, tail_number: tail = null } = f;
      return [{ ...pair, departure_time, tail, starlink: true, dated: true }];
    });
    const [onLeg] = covered;
    const oneLeg = onLeg && covered.every((l) => samePair(l, onLeg));
    const top = partial
      ? dayLegsTop(
          [...covered.filter((l, i) => covered.findIndex((o) => samePair(o, l)) === i), ...others],
          ctx,
          {
            yes: (l) => {
              const own = read.filter((f) => {
                const pair = flightPair(f);
                return !!pair && samePair(pair, l);
              });
              const known = yesStatus(own, body.confidence !== "likely", ctx);
              return yesSaid(
                known === LISTED_UNVERIFIED
                  ? "Probably"
                  : listedOnly(known, ctx)
                    ? "Likely yes"
                    : "Yes",
                planned && !!yesAhead(ctx.aheadShares, own, ctx.nowSec)?.unsure
              );
            },
            no: (l) => legNo(l, ctx),
          }
        )
      : null;
    const tone: AnswerTone = partial
      ? "partial"
      : probably
        ? "probably"
        : likely
          ? "likely_yes"
          : "yes";
    const html = card(
      tone,
      headline,
      `${top && oneLeg ? legHeading(onLeg, ctx) : ""}${why ? `<p class="mt-2 text-sm text-secondary">${esc(why)}</p>` : ""}${aheadLine(ahead)}${legs}${body.message ? ` <p class="mt-3 text-sm text-secondary">${esc(body.message)}</p>` : ""}${liveTvLines(flights, ctx)}${flightAwareLink(first, ctx)}${otherLegsHtml(others, ctx, !!top)}${top ? "" : mayFlyLines(others, ctx)}${swapNote(ctx, ahead, left)}`,
      top?.html
    );
    return {
      tone,
      headline,
      html,
      firm: true,
      ...(left ? { left } : {}),
      ...(ahead ? { ahead } : {}),
      ...(partial ? { yesLegs: [...new Set(flights.map((f) => legLabel(f) ?? ""))] } : {}),
      ...unknownLegs(top),
      ...(others.some(mayFly) ? { rest: restInBrief(others.filter(mayFly)) } : {}),
    };
  }

  const segments = body.fallback?.segments ?? [];
  const notes = notConfirmed(body);
  if (body.hasStarlink === false && segments.length > 0) {
    const firmNo = segments.every((s) => s.hasStarlink === false || notes.has(s.tail_number));
    const first = segments[0];
    const part = partNo(body, (l) =>
      segments.some((s) => toIata(s.origin) === l.origin && toIata(s.destination) === l.destination)
    );
    const open = firmNo && (part ? part.noLegs.length === 0 : notes.has(first.tail_number));
    const why = [...new Set(segments.map((s) => s.tail_number))]
      .flatMap((t) => {
        const note = notes.get(t);
        return note
          ? `<p class="mt-2 text-sm text-secondary">${notConfirmedHtml(t, note, ctx)}</p>`
          : [];
      })
      .join(" ");
    const ahead =
      firmNo && !open
        ? noAhead(
            ctx.aheadShares,
            segments.map((s) => ({
              aircraft_type: s.aircraft_model,
              departure_time: s.departure_time,
            })),
            ctx.nowSec
          )
        : null;
    const left =
      segments.every((s) => hasLeft(ctx, s.origin, s.tail_number)) &&
      noneAhead(part?.others ?? [], ctx);
    const headline = firmNo
      ? noHeadline(ctx, part, ahead, open, left)
      : uncheckedHeadline(on, segments, ctx, notes);
    const segHtml = segments
      .map((s) => {
        const rows = [row("Aircraft", `${tail(s.tail_number)}${typeName(s.aircraft_model)}`)];
        if (s.origin && s.destination)
          rows.push(row("Route", `${esc(s.origin)} → ${esc(s.destination)}`));
        if (notes.has(s.tail_number)) rows.push(row("Starlink", "Not confirmed"));
        else
          rows.push(
            row(
              "Wi-Fi",
              s.hasStarlink === false
                ? // Without a Wi-Fi check the no is its type's, and dates to no reading.
                  `${esc(wifiPhrase(s.verified_wifi))}${s.verified_at && !ctx.wholeTypes ? `, checked ${esc(ageLabel(s.verified_at, ctx.nowSec))}` : ""}`
                : unreadWifi(ctx)
            )
          );
        return ` <dl class="mt-3 space-y-1.5 text-sm">${rows.join("")}</dl>`;
      })
      .join("");
    const tone: AnswerTone = open ? "unconfirmed" : firmNo ? "no" : "unknown";
    const next = firmNo
      ? routeLine(ctx, { no: true, origin: first.origin, destination: first.destination })
      : null;
    const legs = answerLegs(body);
    const top =
      part || (!firmNo && legs.length > 1)
        ? dayLegsTop(legs, ctx, {
            yes: () => yesSaid("Yes", false),
            no: (l) =>
              legNo(l, ctx, segments.find((s) => s.tail_number === l.tail)?.aircraft_model),
          })
        : null;
    const { origin, destination } = first;
    const about =
      top && segments.length === 1 && origin && destination ? { origin, destination } : null;
    const html = card(
      tone,
      headline,
      `${about ? legHeading(about, ctx) : ""}${why}${aheadLine(ahead)}${segHtml}${otherLegsHtml(part?.others ?? [], ctx, !!top)}${next?.html ?? ""}${top ? "" : mayFlyLines(part?.others ?? [], ctx)}${swapNote(ctx, ahead, left)}${alternativesHtml(body.sameDayAlternatives, ctx, first.origin ?? ctx.origin)}`,
      top?.html
    );
    return {
      tone,
      headline,
      html,
      firm: true,
      ...(left ? { left } : {}),
      ...(firmNo && part ? { ...partLegs(part), rest: part.rest } : {}),
      ...unknownLegs(top),
      ...(ahead ? { ahead } : {}),
      ...missOf(next),
    };
  }

  if (body.hasStarlink === false) {
    const m = body.message?.match(/assigned to tail (\S+), verified as (.+?) WiFi/);
    const assigned = body.legs?.find((l) => l.hasStarlink === false && l.tail_number === m?.[1]);
    const note = m && notes.get(m[1]);
    const part = partNo(
      body,
      (l) =>
        l.starlink === false &&
        l.origin === assigned?.origin &&
        l.destination === assigned?.destination
    );
    const detail = m
      ? note
        ? notConfirmedHtml(m[1], note, ctx)
        : `The assigned aircraft, ${tail(m[1])}, has ${esc(wifiPhrase(m[2]))}.`
      : esc(body.message ?? body.reason ?? "The assigned aircraft doesn't have Starlink.");
    const degraded =
      body.message && /degraded/i.test(body.message)
        ? " We couldn't run the live swap check just now."
        : "";
    // Only for the plane the sentence names: a re-check that found another
    // plane draws no route the server read for the first one.
    const leg: AssignedLeg | null = !m
      ? null
      : ctx.assignedLeg?.tail === m[1]
        ? ctx.assignedLeg
        : assigned
          ? { ...assigned, tail: m[1], aircraft: null }
          : null;
    const open = part ? part.noLegs.length === 0 : !!note;
    const ahead =
      leg && !open
        ? noAhead(
            ctx.aheadShares,
            [
              {
                aircraft_type: leg.aircraft,
                departure_time: leg.departure_time,
                last_updated: body.schedule_read_at,
              },
            ],
            ctx.nowSec
          )
        : null;
    const left = !!leg && hasLeft(ctx, leg.origin, leg.tail) && noneAhead(part?.others ?? [], ctx);
    const headline = noHeadline(ctx, part, ahead, open, left);
    const tone: AnswerTone = open ? "unconfirmed" : "no";
    const origin = body.flights?.[0]?.departure_airport ?? leg?.origin ?? ctx.origin;
    const next = routeLine(ctx, { no: true, origin: leg?.origin, destination: leg?.destination });
    const top = part
      ? dayLegsTop(answerLegs(body), ctx, {
          yes: () => yesSaid("Yes", false),
          no: (l) => legNo(l, ctx, l.tail === leg?.tail ? leg?.aircraft : null),
        })
      : null;
    const html = card(
      tone,
      headline,
      `${top && leg ? legHeading(leg, ctx) : ""}${aheadLine(ahead)}<p class="mt-2 text-sm text-secondary">${detail}${degraded}</p>${leg ? assignedRows(leg, ctx) : ""}${otherLegsHtml(part?.others ?? [], ctx, !!top)}${next.html}${top ? "" : mayFlyLines(part?.others ?? [], ctx)}${swapNote(ctx, ahead, left)}${alternativesHtml(body.sameDayAlternatives, ctx, origin)}`,
      top?.html
    );
    return {
      tone,
      headline,
      html,
      firm: true,
      ...(left ? { left } : {}),
      ...(part ? { ...partLegs(part), rest: part.rest } : {}),
      ...unknownLegs(top),
      ...(ahead ? { ahead } : {}),
      ...missOf(next),
    };
  }

  const pred = body.prediction;
  const hasPred = !!pred && typeof pred.probability === "number";

  // No assignment survives the day, so a past date gets no forecast headline.
  if (datePassed(ctx)) {
    const headline = `${on} has passed`;
    const usual =
      hasPred && pred && ctx.oddsRest
        ? ` ${oddsWithRest(pred.probability, fn, ctx.oddsRest)}`
        : hasPred && pred && (pred.n_observations ?? 0) > 0
          ? ` ${capitalize(flightShare(pred.probability, fn))}.`
          : "";
    return {
      tone: "unknown",
      headline,
      firm: false,
      html: card(
        "unknown",
        headline,
        `<p class="mt-2 text-sm text-secondary">We don't keep old aircraft assignments, so we can't say which aircraft flew it.${esc(usual)}</p>`
      ),
    };
  }

  const counted = countedAnswer(body, ctx, on, hasPred && pred ? pred.probability : null);
  if (counted) return counted;

  // The figure is for the routes the number flies now, so it only follows
  // "if your booking does", and not for today or tomorrow. Nor does a calendar
  // offer then: its event would only repeat this.
  const gone = unseenRouteOf(body.leg);
  if (gone) {
    const headline = unseenRouteLead(fn, gone, ctx.nowSec);
    const ifRight = oddsIfRight(ctx.daysOut, pred?.probability);
    const rest = unseenRouteRest(gone, ifRight);
    const next = routeLine(ctx, {
      no: true,
      origin: gone.origin,
      destination: gone.destination,
    });
    return {
      tone: "unknown",
      headline,
      firm: false,
      rest,
      html: card(
        "unknown",
        headline,
        `<p class="mt-2 text-sm text-secondary">${esc(rest)}</p>${next.html}${ifRight === null ? "" : watchRow(ctx, false)}`
      ),
      ...missOf(next),
    };
  }

  if (!hasPred || !pred) {
    const text =
      body.message ?? body.reason ?? "Starlink depends on the aircraft assigned to the flight.";
    // No later look settles a flight on a partner's plane: it isn't "yet", and
    // a calendar entry would have nothing to tell.
    const partner = isPartnerNumber(fn) && text.includes(partnerWifiUnknown(fn));
    const headline = `Not sure ${partner ? "" : "yet "}about ${on}`;
    return {
      tone: "unknown",
      headline,
      firm: false,
      ...(partner ? { rest: `${partnerFlightClause(fn)}.` } : {}),
      html: card(
        "unknown",
        headline,
        `<p class="mt-2 text-sm text-secondary">${esc(text)}</p>${partner ? "" : watchRow(ctx, false)}`
      ),
    };
  }

  // A type rule is a yes for every aircraft that can fly the number, not a forecast.
  const n = pred.n_observations ?? 0;
  const typeRule = typeRuleYes(body);
  // It knows the number's block, not whether the number flies. No calendar
  // offer: its event would say this until a plane is assigned, if one ever is.
  if (typeRule && ctx.unseen) {
    const headline = unseenLead(fn, ctx.unseen, ctx.nowSec);
    return {
      tone: "unknown",
      headline,
      firm: false,
      rest: unseenRule(ctx.unseen),
      html: card(
        "unknown",
        headline,
        `<p class="mt-2 text-sm text-secondary">${esc(unseenRule(ctx.unseen))}</p>`
      ),
    };
  }
  const byPlanes = body.confidence === "predicted" && !body.assignment?.tail_number;
  const usual = byPlanes ? ctx.usualPlane : undefined;
  const tone: AnswerTone = typeRule ? "yes" : usual ? "unlikely" : probTier(pred.probability);
  const headline = typeRule
    ? `Yes — every aircraft that flies ${fn} has Starlink`
    : usual
      ? `${UNLIKELY} that ${on} has Starlink`
      : `${capitalize(flightPhrase(pred.probability, n))} chance ${on} has Starlink`;
  // The headline already gives the number, so the API's "~N% Starlink probability:" lead goes.
  // Beside odds alone: a type's share, or a named plane, answers another way.
  const top = byPlanes ? legOddsTop(pred.probability, body, ctx) : null;
  const newNumber = byPlanes && n === 0;
  const unseen = newNumber && ctx.unseen?.lastSeen === null;
  const basis = ctx.lowOddsNote
    ? ""
    : body.confidence === "predicted"
      ? (ctx.oddsRest ??
        (n > 0
          ? oddsBasis(n, pred.n_planned ?? 0, fn, !!top)
          : unseen
            ? `We haven't seen ${fn} yet. ${BOOKING_CHECK} The odds are our estimate for flights like it.`
            : `We haven't seen ${fn} yet, so this is our estimate for flights like it.`))
      : capitalize((body.message ?? "").replace(SHARE_LEAD, ""));
  const note = cardNote(body, usual ? { ...ctx, lowOddsNote: undefined } : ctx);
  const partner = body.partner_note
    ? `<p class="mt-3 text-sm text-secondary">${esc(body.partner_note)}</p>`
    : "";
  // A type rule's headline is the whole answer; the API's sentence would repeat it.
  const detail = typeRule
    ? ""
    : usual && !top
      ? `<p class="mt-2 text-primary text-pretty">${esc(usualPlaneWhy("It", usual))}</p> <p class="mt-2 text-sm text-secondary">${esc(usualPlaneBasis(usual))} ${esc(note)}</p>${partner}`
      : `${top ? "" : probabilityBar(pred.probability, tone, n)} <p class="mt-3 text-sm text-secondary">${basis ? `${esc(basis)} ` : ""}${esc(note)}</p>${partner}`;
  const next = typeRule ? null : routeLine(ctx, { odds: usual ? 0 : pred.probability });
  // What a move of the numbers did to the odds: this answer counts none from before it.
  const moved =
    ctx.movedNote && byPlanes && !newNumber && !usual
      ? `<p class="mt-3 text-sm text-secondary">${esc(ctx.movedNote)}</p>`
      : "";
  const planes = byPlanes ? oddsNoteHtml(ctx.oddsNote, "mt-3 text-sm text-secondary") : "";
  // A yes for a type is said of any date; one nobody can book yet says so.
  const today =
    typeRule && notOnSale(ctx)
      ? `<p class="mt-2 text-sm text-secondary">${NOT_ON_SALE_NOTE}</p>`
      : "";
  const html = card(
    tone,
    headline,
    `${detail}${moved}${today}${planes}${next?.html ?? ""}${watchRow(ctx, false)}`,
    top?.html
  );
  return typeRule
    ? { tone, headline, html, firm: false }
    : {
        tone,
        headline,
        html,
        firm: false,
        odds: flightLabel(pred.probability, n),
        ...(usual ? { unlikely: true } : {}),
        ...missOf(next),
      };
}
