/**
 * Starlink Watch routes: GET /cal/{FN}/{YYYY-MM-DD}[.ics] and the same-day
 * alternatives attached to firm-no check-flight answers. A date already flown
 * answers with a final event for a year (flownFeed), then 404.
 * ?origin=&destination= makes it the entry of one leg, read as the check and
 * the flight's page read them.
 *
 * Served from the DB only: a calendar app re-polls every subscription on its
 * own schedule, so an FR24 call per fetch would turn every subscriber into a
 * scraper. The FR24 lookup is stood in for by the legs check-flight last
 * resolved (logged to flight_assignment_log), so the feed and the page agree.
 */

import {
  buildAirlineFlightNumberVariants,
  buildFlightLookupVariants,
  canonicalPermalinkFor,
  ensureAirlinePrefix,
} from "../airlines/flight-number";
import type { AirlineConfig, SiteConfig } from "../airlines/registry";
import { aircraftOnlySite } from "../airlines/starlink-basis";
import {
  type AnsweredLeg,
  type CancelledLeg,
  DATED_PAGE_READS,
  type FlightVerdict,
  type LegParse,
  type VerdictSummary,
  aheadOf,
  ambiguousLeg,
  answersOtherLeg,
  basisSentence,
  cancelledLegsNote,
  cancelledLegsOn,
  cancelledText,
  countNoteSentence,
  dayLegsBeside,
  everyPlaneHasIt,
  legNote,
  listedWording,
  normalizeAirportCode,
  otherLegNote,
  parseLegQuery,
  readBackSeenAt,
  resolveFlightVerdict,
  saysProbably,
  scheduledFlights,
  selectLeg,
  unscopedLegNote,
  verdictSummary,
  withLeg,
  withoutCancelledLegs,
  yesLegs,
} from "../api/check-flight-core";
import { resolveTailVerdict } from "../api/flight-verdict";
import { flightDateOver, flownDepartureRecords, readOnFlightDay } from "../api/flown-record";
import { legOddsOn, pricedLegs, withRowOdds } from "../api/leg-odds";
import { listOnlyTailOf, listedDoubtOf } from "../api/listed-doubt";
import { oddsRest } from "../api/odds-rest";
import {
  type DayLeg,
  afterShare,
  countOwner,
  legOddsRows,
  oddsBasis,
  uncoveredInOrder,
} from "../client/flight-answer";
import {
  oddsIfRight,
  unseenLead,
  unseenRouteLead,
  unseenRouteRest,
  unseenRule,
} from "../components/check-flight/unseen";
import { flightLabel, lowerFirst, monthDay } from "../components/ui/format";
import {
  type AssignmentLogRow,
  FLOWN_RETENTION_DAYS,
  departureLocalDate,
} from "../database/assignment-log";
import { hasLeft } from "../database/left-departures";
import { unixNow } from "../database/sql/windows";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { unassignedAnswer, unassignedNote } from "../outlook/unassigned-odds";
import {
  describeCarrierPrediction,
  isPartnerAnswer,
  namesScheduledAircraft,
} from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import {
  type FlightDateWindow,
  flightDateWindow,
  isRealIsoDate,
  localDayEndSec,
} from "../utils/airport-tz";
import {
  type EntryLeg,
  type LegsForecast,
  type ListedAlternative,
  type WatchIcsInput,
  type WatchVerdict,
  buildFlownWatchIcs,
  buildWatchIcs,
  entryKey,
  flownConfirmed,
  flownFeedState,
  lastSight,
  legRows,
  watchFeedEnabled,
  watchFeedState,
} from "../utils/ics";
import { type RequestContext, type ScopedReader, tenantConfig } from "./context";
import { CACHE, CORS_ANY_ORIGIN, text } from "./respond";

/** Past this, schedules aren't loaded and the feed would only restate the prior. */
const WATCH_MAX_DAYS_OUT = 330;
/** Alternatives only mean something while the schedule for that day is loaded. */
const ALTERNATIVES_MAX_DAYS_OUT = 1;

function watchNotFound(): Response {
  return text("Not found", "text/plain; charset=utf-8", {
    status: 404,
    cache: CACHE.fiveMinutes,
    headers: { "X-Robots-Tag": "noindex" },
  });
}

export function parseWatchPath(
  cfg: AirlineConfig,
  pathname: string
): { fn: string; date: string } | null {
  const rest = pathname.slice("/cal/".length).replace(/\/+$/, "");
  const [rawFn, rawDate, extra] = rest.split("/");
  if (!rawFn || !rawDate || extra !== undefined) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawFn);
  } catch {
    return null;
  }
  const fn = ensureAirlinePrefix(cfg, decoded);
  const date = rawDate.replace(/\.ics$/i, "");
  if (!canonicalPermalinkFor(cfg).test(fn) || !isRealIsoDate(date)) return null;
  return { fn, date };
}

/** Both ends of a leg; an end we can't read is null. */
interface LegEnds {
  origin: string | null;
  destination: string | null;
}

/** What we hold of the number's day: all of it, or of the leg asked for. */
interface DayHeld {
  /** The ask, as unscoped where it fits more than one of the day's legs. */
  asked: LegParse;
  history: readonly AssignmentLogRow[];
  cancelled: CancelledLeg[];
  /** The leg of the day that the ask met; null for the whole day, and where
   * we hold nothing of the leg. */
  met: LegEnds | null;
}

const endsOf = (r: AssignmentLogRow): LegEnds => ({
  origin: normalizeAirportCode(r.departure_airport),
  destination: normalizeAirportCode(r.arrival_airport),
});
const sameEnds = (a: LegEnds, b: LegEnds) =>
  a.origin === b.origin && a.destination === b.destination;

/** Two rows of one departure: a number's legs from one airport never overlap. */
const oneDeparture = (a: AssignmentLogRow, b: AssignmentLogRow) =>
  endsOf(a).origin === endsOf(b).origin &&
  a.departure_time !== null &&
  b.departure_time !== null &&
  a.departure_time < (b.arrival_time ?? b.departure_time + 1) &&
  b.departure_time < (a.arrival_time ?? a.departure_time + 1);

/**
 * The day cut to the leg asked for, by the check's own rule (selectLeg). Where
 * a departure's destination changed, the row seen last says where it goes, and
 * the planes seen on it before stay in its history.
 */
export function heldOf(
  asked: LegParse,
  history: readonly AssignmentLogRow[],
  cancelled: CancelledLeg[]
): DayHeld {
  const day = { asked, history, cancelled, met: null };
  if (!asked.leg) return day;
  const standing = history.filter(
    (r) => !history.some((o) => o.last_seen > r.last_seen && oneDeparture(o, r))
  );
  const { items, match } = selectLeg<LegEnds>(
    [...standing.map(endsOf), ...cancelled],
    (l) => l.origin,
    (l) => l.destination,
    asked.leg
  );
  if (match === "ambiguous") {
    return { ...day, asked: { leg: undefined, unscoped: ambiguousLeg(asked.leg) } };
  }
  const [met = null] = items;
  if (!met) return { asked, history: [], cancelled: [], met };
  const ours = standing.filter((r) => sameEnds(endsOf(r), met));
  return {
    asked,
    history: history.filter((r) => ours.some((o) => o === r || oneDeparture(o, r))),
    cancelled: cancelled.filter((l) => sameEnds(l, met)),
    met,
  };
}

/**
 * The entry's leg: the one its answer is for, else the one asked for. None on
 * an address without a leg, or with one that can't be read: that is the
 * number's own entry, as ever.
 */
function entryLeg(
  asked: LegParse,
  answered: LegEnds | null | undefined,
  whole: boolean,
  dayLog: readonly AssignmentLogRow[]
): EntryLeg | undefined {
  if (!asked.leg) return undefined;
  const origin = answered?.origin ?? asked.leg.origin;
  const destination = answered?.destination ?? asked.leg.destination;
  return {
    asked: asked.leg,
    route: !whole && origin && destination ? { origin, destination } : null,
    dayLog,
  };
}

interface WatchLeg {
  dep: string | null;
  arr: string | null;
  depUnix: number | null;
  arrUnix: number | null;
}

export type VerdictWithWindow = Exclude<
  FlightVerdict,
  { kind: "invalid_date" } | { kind: "invalid_flight_number" }
>;

/** The feed's view of a verdict, plus the leg its times come from. */
export function watchVerdictFrom(
  verdict: VerdictWithWindow,
  history: readonly AssignmentLogRow[]
): { verdict: WatchVerdict; leg: WatchLeg } {
  const first = [...history].sort(
    (a, b) =>
      (a.departure_time ?? Number.POSITIVE_INFINITY) -
      (b.departure_time ?? Number.POSITIVE_INFINITY)
  )[0];
  const historyLeg: WatchLeg = first
    ? {
        dep: first.departure_airport,
        arr: first.arrival_airport,
        depUnix: first.departure_time,
        arrUnix: first.arrival_time,
      }
    : { dep: null, arr: null, depUnix: null, arrUnix: null };

  // The feed is tail-level; QR answers from the scheduled type, and QR hosts
  // serve no feed (watchFeedEnabled).
  if (verdict.kind.startsWith("qatar")) return { verdict: NONE, leg: historyLeg };
  if (verdict.kind === "cancelled") {
    const [l] = verdict.legs;
    const date = departureLocalDate(l.origin, l.departure_time);
    return {
      verdict: {
        state: "cancelled",
        confirmed: verdict.legs.every((l) => l.confirmed),
        // The final event turns to the past tense, with a higher number (flownFeed).
        message: cancelledText(verdict, date, false),
      },
      leg: {
        dep: l.origin,
        arr: l.destination,
        depUnix: l.departure_time,
        arrUnix: l.arrival_time,
      },
    };
  }
  const s = verdictSummary(verdict);
  const a = s.assignment;
  const leg = a
    ? { dep: a.origin, arr: a.destination, depUnix: a.departure, arrUnix: a.arrival }
    : historyLeg;
  if (a && s.hasStarlink === true) {
    return {
      verdict: {
        state: "yes",
        tail: a.tail,
        aircraft: a.aircraft,
        confidence: s.confidence as "verified" | "type" | "likely",
      },
      leg,
    };
  }
  if (a && s.hasStarlink === false) {
    const part = s.partNo ? { part: { leg: s.partNo.leg, rest: s.partNo.rest } } : {};
    return {
      verdict: {
        state: "no",
        tail: a.tail,
        aircraft: a.aircraft,
        wifi: a.wifi,
        ...(s.unconfirmed ? { unconfirmed: s.unconfirmed.note } : {}),
        ...part,
      },
      leg,
    };
  }
  if (s.probability !== null && s.observations !== null) {
    const said = saidOfRoute(verdict, s.probability) ?? saidOfNumber(verdict.normalized, s);
    return {
      verdict: {
        state: "prediction",
        probability: s.probability,
        observations: s.observations,
        planned: verdict.kind === "prediction" ? verdict.pred.n_planned : undefined,
        ...(said ? { said } : {}),
        ...(verdict.kind === "prediction" && verdict.partnerNote
          ? { partnerNote: verdict.partnerNote }
          : {}),
      },
      leg,
    };
  }
  if (verdict.kind === "no_model" && isPartnerAnswer(verdict.answer)) {
    return { verdict: { state: "none", message: verdict.answer.reason, partner: true }, leg };
  }
  return { verdict: NONE, leg };
}

type SaidInstead = Extract<WatchVerdict, { state: "prediction" }>["said"];

/** What the flight page says of a route the number hasn't been seen on for a while. */
function saidOfRoute(
  { normalized: fn, leg, window }: VerdictWithWindow,
  probability: number
): SaidInstead {
  const gone = leg?.unseenRoute;
  if (!gone) return undefined;
  const now = unixNow();
  return {
    title: `not seen since ${monthDay(gone.lastSeen, now)}`,
    line: `${unseenRouteLead(fn, gone, now)}. ${unseenRouteRest(gone, oddsIfRight(window.daysOut, probability))}`,
  };
}

/** What the number alone answers, in the flight page's words, where that is no odds. */
function saidOfNumber(fn: string, s: VerdictSummary): SaidInstead {
  if (s.unseen) {
    const { lastSeen } = s.unseen;
    const now = unixNow();
    return {
      title: `not seen ${lastSeen === null ? "yet" : `since ${monthDay(lastSeen, now)}`}`,
      line: `${unseenLead(fn, s.unseen, now)}. ${unseenRule(s.unseen)}`,
    };
  }
  return everyPlaneHasIt(s)
    ? {
        title: "Starlink ✅ on every aircraft that flies it",
        line: `Every aircraft that flies ${fn} has Starlink.`,
      }
    : undefined;
}

/** A share of the planes that can fly the number, or a plane that the airline's
 * own count leaves out: the reason on the flight's page, never "no history". */
function saidOfTypes(
  cfg: AirlineConfig,
  verdict: Extract<FlightVerdict, { kind: "no_model" }>,
  date: string,
  now: number
): Extract<WatchVerdict, { state: "prediction" }>["said"] {
  const { probability, airlineCount: count } = verdictSummary(verdict);
  const whose = count && countOwner({ airline: count.airline, as_of: count.asOf }, now);
  return {
    ...(count && probability === 0
      ? {
          title:
            count.connected > 0
              ? `Not yet, by ${whose}`
              : `Not yet: ${whose} has no ${count.aircraft} connected`,
        }
      : {}),
    line: afterShare(describeCarrierPrediction(cfg, verdict.answer, { date })),
    ...(namesScheduledAircraft(verdict.answer) ? { plane: true as const } : {}),
  };
}

const NONE: WatchVerdict = { state: "none", message: null };

/**
 * Same-day Starlink departures on the firm-no leg, or null when the verdict
 * isn't a firm no or the date is past the loaded schedule. Null means "omit
 * the field"; [] means "we looked and found none".
 */
export function sameDayAlternativesFor(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: VerdictWithWindow,
  date: string
): ListedAlternative[] | null {
  if (verdict.kind !== "scheduled_no" && verdict.kind !== "fr24_no") return null;
  const { daysOut } = verdict.window;
  if (daysOut < -1 || daysOut > ALTERNATIVES_MAX_DAYS_OUT) return null;
  const leg =
    verdict.kind === "scheduled_no"
      ? {
          origin: verdict.flights[0].departure_airport,
          destination: verdict.flights[0].arrival_airport,
          at: verdict.flights[0].departure_time,
        }
      : {
          origin: verdict.segments[0].origin,
          destination: verdict.segments[0].destination,
          at: verdict.segments[0].departure_time,
        };
  if (!leg.origin || !leg.destination) return [];
  const doubtOf = listedDoubtOf(cfg, reader, unixNow());
  return reader
    .getSameDayStarlinkAlternatives({
      origin: leg.origin,
      destination: leg.destination,
      dateLocal: date,
      aroundUnix: leg.at,
      exclude: [verdict.normalized],
    })
    .map(({ last_updated, ...a }) => ({ ...a, ...doubtOf({ ...a, last_updated }) }));
}

/** What a yes rests on, for an airline whose yes says it (withBasis). */
function yesBasisWords(verdict: VerdictWithWindow): { typed?: string; likely?: true } {
  const basis = "restsOn" in verdict ? verdict.restsOn : undefined;
  if (!basis) return {};
  return basis.by === "type" ? { typed: basisSentence(basis) } : { likely: true };
}

/** Spread into a check-flight response body; adds nothing unless populated. */
export function sameDayAlternativesField(
  cfg: AirlineConfig,
  reader: ScopedReader,
  verdict: VerdictWithWindow,
  date: string
): { sameDayAlternatives?: ListedAlternative[] } {
  const alternatives = sameDayAlternativesFor(cfg, reader, verdict, date);
  return alternatives === null ? {} : { sameDayAlternatives: alternatives };
}

/**
 * The page's own lookup fetch is the one /api/check-flight caller that renders
 * the Watch row; Sec-Fetch-Site tells it apart from the extension and scripts.
 */
export function recordWatchCtaShown(req: Request, site: SiteConfig, cfg: AirlineConfig): void {
  if (!watchFeedEnabled(site)) return;
  if (req.headers.get("sec-fetch-site") !== "same-origin") return;
  metrics.increment(COUNTERS.WATCH_CTA_SHOWN, {
    airline: normalizeAirlineTag(cfg.code),
    surface: "check_flight",
  });
}

function calendarResponse(ctx: RequestContext, body: string, key: string, cache: string): Response {
  return text(ctx.req.method === "HEAD" ? null : body, "text/calendar; charset=utf-8", {
    cache,
    headers: {
      "Content-Disposition": `inline; filename="starlink-watch-${key}.ics"`,
      "X-Robots-Tag": "noindex",
      ...CORS_ANY_ORIGIN,
    },
  });
}

/** The rows, with a plane that our list alone counts marked, so that a flight
 * that was "likely" before it left is not a plain yes afterwards. */
export function withListedOnly(
  cfg: AirlineConfig,
  reader: ScopedReader,
  rows: readonly AssignmentLogRow[]
): readonly AssignmentLogRow[] {
  const listOnly = listOnlyTailOf(cfg, reader);
  return rows.map((r) =>
    r.starlink === 1 && listOnly(r.tail_number) ? { ...r, starlink_listed: true as const } : r
  );
}

/**
 * The day's logged rows as a final entry tells them, a partner's plane on the
 * number among them. A status first read after the plane left is none for the
 * flight, as on its page (readOnFlightDay).
 */
function flownDayLog(
  cfg: AirlineConfig,
  reader: ScopedReader,
  fn: string,
  date: string,
  cancelled: readonly CancelledLeg[]
): readonly AssignmentLogRow[] {
  const rows = reader.getFlownAssignmentHistory(buildAirlineFlightNumberVariants(cfg, fn), date);
  return withoutCancelledLegs(
    withListedOnly(
      cfg,
      reader,
      rows.map((r) =>
        flownConfirmed(r) && !readOnFlightDay(r, r.departure_time) ? { ...r, starlink: null } : r
      )
    ),
    cancelled
  );
}

/**
 * A date more than a day past, or the day after once the flight is over
 * (allDeparted). A calendar app keeps polling a subscription
 * long after the flight, and a 404 there shows as a failing calendar, so a
 * real flight gets a final event built from our stored rows alone. The date
 * window and the known-number gate keep the answerable URL space bounded.
 */
async function flownFeed(
  ctx: RequestContext,
  cfg: AirlineConfig,
  fn: string,
  date: string,
  asked: LegParse,
  window: FlightDateWindow,
  now: number,
  final: boolean
): Promise<Response> {
  if (window.daysOut < -FLOWN_RETENTION_DAYS) return watchNotFound();
  const dayCancelled = cancelledLegsOn(cfg, ctx.reader, fn, date);
  const dayLog = flownDayLog(cfg, ctx.reader, fn, date, dayCancelled);
  const held = heldOf(asked, dayLog, dayCancelled);
  const { history, cancelled: cancelledLegs } = held;
  const cancellation = ctx.reader.getCancellationChanges(
    buildAirlineFlightNumberVariants(cfg, fn),
    date
  );
  const [first] = history.length === 0 ? cancelledLegs : [];
  const cancelled = first && {
    message: cancelledText({ normalized: fn, legs: cancelledLegs }, date, true),
    dep: first.origin,
    arr: first.destination,
    depUnix: first.departure_time,
    arrUnix: first.arrival_time,
    confirmed: cancelledLegs.every((l) => l.confirmed),
  };
  // By the whole day: a leg we hold nothing of is still on a number we know.
  if (
    final &&
    dayLog.length === 0 &&
    dayCancelled.length === 0 &&
    !ctx.reader.isKnownFlightNumber(buildFlightLookupVariants(cfg, fn))
  ) {
    return watchNotFound();
  }
  metrics.increment(COUNTERS.WATCH_FEED_FETCH, {
    airline: normalizeAirlineTag(cfg.code),
    state: flownFeedState(history, cancelled),
  });
  const body = buildFlownWatchIcs({
    canonicalHost: ctx.site.canonicalHost,
    fn,
    date,
    history,
    cancelled,
    cancellation,
    leg: entryLeg(asked, held.met, !held.asked.leg, dayLog),
    legNote: flownLegNote(fn, held),
    every: await everyPlaneFlyingHasIt(cfg, ctx.reader, fn, date, held.asked, now),
    interim: !final,
    now,
  });
  return calendarResponse(
    ctx,
    body,
    entryKey(fn, date, asked.leg),
    final ? CACHE.day : CACHE.fifteenMinutes
  );
}

/** Is the number answered yes for any plane that can fly it, as its page says
 * of a date with no record? Only a site that answers by type ever does. */
async function everyPlaneFlyingHasIt(
  cfg: AirlineConfig,
  reader: ScopedReader,
  fn: string,
  date: string,
  asked: LegParse,
  now: number
): Promise<boolean> {
  if (!aircraftOnlySite(cfg)) return false;
  const verdict = await resolveFlightVerdict(
    cfg,
    reader,
    fn,
    date,
    withLeg({ now, ...DATED_PAGE_READS }, asked)
  );
  return verdict.kind === "no_model" && everyPlaneHasIt(verdictSummary(verdict));
}

/** What a flown entry says where it isn't for just the leg asked for, in the
 * check's own words (legNote); "" where it is, or none was asked for. */
function flownLegNote(fn: string, { asked, met }: DayHeld): string {
  if (asked.unscoped) return unscopedLegNote(fn, asked.unscoped.reason);
  if (!asked.leg) return "";
  return otherLegNote(fn, {
    origin: asked.leg.origin ?? null,
    destination: asked.leg.destination ?? null,
    answered: met,
  });
}

type DepartedRow = Pick<
  AssignmentLogRow,
  "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time" | "departed_at"
>;

/**
 * The UTC day after the date, the flight is over: every departure we logged
 * for it has left, every logged arrival is in, and the date has ended at each
 * airport the legs touch. The page turns final when the date ends at the
 * flight's own airport; by the UTC date alone the feed stayed live for up to a
 * day longer, giving odds and "not confirmed" next to a page that named the
 * plane. The live path can't answer then anyway: the schedule rows have left
 * upcoming_flights.
 *
 * Logged times are scheduled times and the log holds only legs of planes we
 * looked at, so the times alone would call a delayed flight, or one with a
 * later leg we hold no row for, final while the plane can still swap. A later
 * leg of the same number on that date leaves from an airport an earlier leg
 * reached, before the date ends there; waiting for every touched airport's
 * local day to end covers it and most delays. A row without a time keeps the
 * feed live.
 */
export function allDeparted(history: readonly DepartedRow[], date: string, now: number): boolean {
  if (history.length === 0) return false;
  const airports = new Set<string>();
  for (const r of history) {
    if (r.departure_time === null || r.departure_time > now) return false;
    if (r.arrival_time !== null && r.arrival_time > now) return false;
    airports.add(toIata(r.departure_airport));
    if (r.arrival_airport) airports.add(toIata(r.arrival_airport));
  }
  for (const a of airports) if (now < localDayEndSec(a, date)) return false;
  return true;
}

/**
 * Has every departure we logged for the date left (hasLeft)? A flight hours
 * late, or one that leaves after midnight, is past its scheduled times and its
 * date with its plane still at the gate; the final event would say that it
 * flew, on a plane that can still change.
 */
export function allLeft(history: readonly DepartedRow[], now: number): boolean {
  const byAirport = new Map<string, DepartedRow[]>();
  for (const r of history) {
    const dep = toIata(r.departure_airport);
    byAirport.set(dep, [...(byAirport.get(dep) ?? []), r]);
  }
  return [...byAirport.values()].every((rows) => hasLeft(rows, now));
}

/**
 * The plane last seen on each departure, asked for again where our reading of
 * it is missing or stale (resolveTailVerdict): someone keeps this flight in a
 * calendar. A listed plane is on the verifier's own round.
 */
function requeueNamedTails(
  reader: ScopedReader,
  rows: readonly AssignmentLogRow[],
  now: number
): void {
  for (const { record } of flownDepartureRecords(rows, now)) {
    if (record.withdrawn_at || reader.assignedTails.getStarlinkPlaneByTail(record.tail_number)) {
      continue;
    }
    resolveTailVerdict(reader, record.tail_number, now);
  }
}

/**
 * The odds leg by leg, on a number whose page gives them so: the same rows, in
 * place of a figure that is true of none of its legs. Undefined where the page
 * gives the one figure.
 */
async function legsForecast(
  cfg: AirlineConfig,
  reader: ScopedReader,
  { normalized: fn, pred, unassigned }: Extract<FlightVerdict, { kind: "prediction" }>,
  date: string,
  cancelled: readonly CancelledLeg[],
  now: number,
  rest: string | null
): Promise<LegsForecast | undefined> {
  if (!cfg.flightHistoryModel || pred.n_observations === 0) return undefined;
  const legs = await pricedLegs(reader, fn, now, (l) => legOddsOn(cfg, reader, date, fn, l, now));
  const rows = legOddsRows(pred.probability, legs, cancelled);
  if (!rows) return undefined;
  return {
    rows: rows.map((row, i) => {
      const { probability, n_observations } = legs[i];
      const odds = row.note === "chance" && probability !== null;
      return {
        ...row,
        brief: odds ? flightLabel(probability, n_observations) : lowerFirst(row.word),
      };
    }),
    basis: unassigned
      ? unassignedNote(unassigned, cfg.shortName)
      : (rest ?? oddsBasis(pred.n_observations, pred.n_planned ?? 0, fn, true)),
  };
}

/** The legs a yes or no holds a plane for; none for any other answer. */
function answeredLegs(verdict: FlightVerdict): AnsweredLeg[] {
  switch (verdict.kind) {
    case "scheduled":
    case "fr24":
      return yesLegs(verdict);
    case "scheduled_no":
      return verdict.flights;
    case "fr24_no":
      return verdict.segments.map((s) => ({
        departure_airport: s.origin,
        arrival_airport: s.destination,
      }));
    default:
      return [];
  }
}

/**
 * When we last saw the planes an entry's answer rests on, by a schedule read or
 * a lookup: the oldest of them, since the entry holds only as of then. Those of
 * the day's other legs (`beside`) count too: a yes names the planes it leaves
 * out, and a no is one for the whole flight by theirs. `now` where none is held.
 */
function oldestSighting(
  verdict: FlightVerdict,
  beside: readonly DayLeg[],
  log: readonly AssignmentLogRow[],
  now: number
): number {
  const answered =
    verdict.kind === "scheduled"
      ? scheduledFlights(verdict).map((f) => f.last_updated)
      : verdict.kind === "scheduled_no"
        ? verdict.flights.map((f) => f.last_updated)
        : [readBackSeenAt(verdict)].filter((at) => at !== null);
  // A no names these even on a leg listed as cancelled, where `beside` has no plane.
  const unchecked =
    verdict.kind === "scheduled_no"
      ? (verdict.unchecked ?? []).map((s) => ({ origin: s.origin, tail: s.tail_number }))
      : [];
  const others = [...beside, ...unchecked].flatMap(({ origin, tail }) => {
    const rows = legRows(log, origin).filter((r) => r.tail_number === tail);
    return rows.length > 0 ? [Math.max(...rows.map(lastSight))] : [];
  });
  return Math.min(now, ...answered, ...others);
}

export async function watchFeed(ctx: RequestContext): Promise<Response> {
  const cfg = tenantConfig(ctx.tenant);
  if (!cfg || !watchFeedEnabled(ctx.site)) return watchNotFound();
  const parsed = parseWatchPath(cfg, ctx.url.pathname);
  if (!parsed) return watchNotFound();

  const now = unixNow();
  const window = flightDateWindow(parsed.date, now);
  if (!window || window.daysOut > WATCH_MAX_DAYS_OUT) return watchNotFound();
  const { searchParams } = ctx.url;
  const asked = parseLegQuery(searchParams.get("origin"), searchParams.get("destination"));
  const dayCancelled = cancelledLegsOn(cfg, ctx.reader, parsed.fn, parsed.date);
  const wholeLog = ctx.reader.getAssignmentHistory(
    buildAirlineFlightNumberVariants(cfg, parsed.fn),
    parsed.date
  );
  const dayLog = withoutCancelledLegs(wholeLog, dayCancelled);
  const held = heldOf(asked, dayLog, dayCancelled);
  // A flight that is all cancelled is over when it would have been: a final
  // event never turns live again, as its number would fall.
  const legs: readonly DepartedRow[] =
    held.history.length > 0
      ? held.history
      : held.cancelled.map((l) => ({
          departure_airport: l.origin,
          arrival_airport: l.destination,
          departure_time: l.departure_time,
          arrival_time: l.arrival_time,
          departed_at: null,
        }));
  // A partner's plane on the number is in the final entry alone, and it too
  // has to have left.
  const flown = heldOf(
    asked,
    flownDayLog(cfg, ctx.reader, parsed.fn, parsed.date, dayCancelled),
    dayCancelled
  ).history;
  const final =
    (window.daysOut < -1 || (window.daysOut === -1 && allDeparted(legs, parsed.date, now))) &&
    allLeft([...legs, ...flown], now);
  // From the date's end the page tells the flight from its record, and so does
  // the entry. A final one stays final when the number gains a route further west.
  if (
    final ||
    (flightDateOver(
      ctx.reader,
      buildFlightLookupVariants(cfg, parsed.fn),
      { date: parsed.date, daysOut: window.daysOut, now },
      asked.leg,
      [...dayLog, ...legs]
    ) &&
      (flown.length > 0 || held.cancelled.length === 0))
  ) {
    return flownFeed(ctx, cfg, parsed.fn, parsed.date, asked, window, now, final);
  }
  // The stored answer names one plane per airport. Where the number leaves the
  // leg's airport twice that day, that is the leg's own.
  const { history: ownRows, met } = held;
  const own = dayLog.filter(
    (r) => ownRows.includes(r) || normalizeAirportCode(r.departure_airport) !== met?.origin
  );
  const verdict = await resolveFlightVerdict(
    cfg,
    ctx.reader,
    parsed.fn,
    parsed.date,
    // As the flight's page opens, so that the two never differ.
    withLeg(
      { now, ...DATED_PAGE_READS, ...(own.length < dayLog.length ? { dayLog: own } : {}) },
      held.asked
    )
  );
  if (verdict.kind === "invalid_date" || verdict.kind === "invalid_flight_number") {
    return watchNotFound();
  }
  if (verdict.kind !== "scheduled") requeueNamedTails(ctx.reader, own, now);

  // The answer is for the whole number: no leg asked for, or none it could tell.
  const whole = !verdict.leg || verdict.leg.match === "unscoped";
  // Odds are for no leg, but the entry's times and planes are those of the leg
  // we hold rows of: it goes by that name, and doesn't say we hold no such leg.
  const answer =
    met && verdict.leg?.answered === null && !whole
      ? { ...verdict, leg: { ...verdict.leg, answered: met, otherLegs: [], liveLegs: [] } }
      : verdict;
  const history = whole ? dayLog : ownRows;
  const { verdict: seen, leg } = watchVerdictFrom(verdict, history);

  const answered = answeredLegs(verdict);
  const beside =
    whole && answered.length > 0
      ? uncoveredInOrder(
          answered,
          dayLegsBeside(cfg, ctx.reader, verdict.normalized, parsed.date, answered, true, now)
        )
      : [];
  let partial: WatchIcsInput["partial"];
  if (whole && (verdict.kind === "scheduled" || verdict.kind === "fr24")) {
    const covered = yesLegs(verdict);
    // On one plane throughout, naming it answers for every leg.
    if (beside.length > 0 || new Set(covered.map((l) => l.tail_number)).size > 1) {
      partial = {
        covered: covered.map((l) => ({
          origin: toIata(l.departure_airport),
          destination: toIata(l.arrival_airport),
          tail: l.tail_number,
          aircraft: l.aircraft_type,
        })),
        others: await withRowOdds(
          cfg,
          ctx.reader,
          parsed.date,
          verdict.normalized,
          beside,
          verdict.day ?? [],
          now
        ),
      };
    }
  }

  const seenAt = oldestSighting(verdict, beside, wholeLog, now);
  const ahead =
    verdict.kind === "scheduled" ||
    verdict.kind === "scheduled_no" ||
    verdict.kind === "fr24" ||
    verdict.kind === "fr24_no"
      ? aheadOf(cfg, verdict, now, seenAt)
      : null;
  const unsure = ahead?.unsure ? ahead.note : undefined;
  const oldRead = !unsure && ahead?.oldRead ? { oldRead: ahead.note } : {};
  const rest = verdict.kind === "prediction" ? oddsRest(cfg, ctx.reader, verdict.pred, now) : null;
  // Asked for no leg, as the page draws them; the entry of one leg has its own.
  const byLeg =
    !asked.leg && verdict.kind === "prediction"
      ? await legsForecast(cfg, ctx.reader, verdict, parsed.date, dayCancelled, now, rest)
      : undefined;
  const watch: WatchVerdict =
    seen.state === "yes"
      ? {
          ...seen,
          ...(unsure ? { planned: unsure } : {}),
          ...oldRead,
          listedStatus: listedWording(cfg).status,
          ...yesBasisWords(verdict),
          ...(saysProbably(cfg, seen.confidence)
            ? { probably: { why: countNoteSentence(verdict, cfg) } }
            : {}),
        }
      : seen.state === "prediction" && !seen.said && verdict.kind === "no_model"
        ? { ...seen, said: saidOfTypes(cfg, verdict, parsed.date, now) }
        : seen.state === "prediction" && byLeg
          ? { ...seen, legs: byLeg }
          : seen.state === "prediction" &&
              seen.probability !== null &&
              verdict.kind === "prediction" &&
              verdict.unassigned
            ? {
                ...seen,
                lowered: unassignedAnswer(
                  seen.probability,
                  verdict.normalized,
                  verdict.unassigned,
                  cfg.shortName
                ),
              }
            : seen.state === "no" && !seen.unconfirmed
              ? { ...seen, ...(unsure ? { soFar: unsure } : {}), ...oldRead }
              : seen.state === "prediction" && rest
                ? { ...seen, rest }
                : seen;
  const alternatives = answersOtherLeg(answer.leg)
    ? []
    : (sameDayAlternativesFor(cfg, ctx.reader, verdict, parsed.date) ?? []);

  metrics.increment(COUNTERS.WATCH_FEED_FETCH, {
    airline: normalizeAirlineTag(cfg.code),
    state: watchFeedState(history, watch, leg.dep),
  });

  const body = buildWatchIcs({
    partial,
    canonicalHost: ctx.site.canonicalHost,
    fn: parsed.fn,
    date: parsed.date,
    verdict: watch,
    history,
    alternatives,
    leg: entryLeg(asked, answer.leg?.answered, whole, dayLog),
    // The leg's own sentence says whose odds the entry gives: here `said` does.
    legNote: verdict.leg?.unseenRoute ? cancelledLegsNote(verdict) : legNote(answer),
    cancellation: ctx.reader.getCancellationChanges(
      buildAirlineFlightNumberVariants(cfg, parsed.fn),
      parsed.date
    ),
    ...leg,
    seenAt,
    now,
  });
  return calendarResponse(
    ctx,
    body,
    entryKey(parsed.fn, parsed.date, asked.leg),
    CACHE.fifteenMinutes
  );
}
