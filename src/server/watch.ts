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
import { yesBasis, yesSaysBasis } from "../airlines/starlink-basis";
import {
  type CancelledLeg,
  type FlightVerdict,
  type LegParse,
  type ResolveDeps,
  type VerdictSummary,
  ambiguousLeg,
  answersOtherLeg,
  basisSentence,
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
  resolveFlightVerdict,
  saysProbably,
  selectLeg,
  unscopedLegNote,
  verdictSummary,
  withLeg,
  withoutCancelledLegs,
  yesLegs,
} from "../api/check-flight-core";
import { type FallbackSegment, leftOnListed, resolveTailVerdict } from "../api/flight-verdict";
import { uncoveredInOrder } from "../client/flight-answer";
import { unseenLead, unseenRule } from "../components/check-flight/unseen";
import { monthDay } from "../components/ui/format";
import {
  type AssignmentLogRow,
  FLOWN_RETENTION_DAYS,
  type SameDayAlternative,
  departureLocalDate,
} from "../database/assignment-log";
import { hasLeft } from "../database/left-departures";
import { unixNow } from "../database/sql/windows";
import { COUNTERS, metrics, normalizeAirlineTag } from "../observability/metrics";
import { unassignedAnswer } from "../outlook/unassigned-odds";
import { isPartnerAnswer } from "../scripts/starlink-predictor";
import { toIata } from "../utils/airport-code";
import {
  type FlightDateWindow,
  flightDateWindow,
  isRealIsoDate,
  localDayEndSec,
} from "../utils/airport-tz";
import {
  type EntryLeg,
  type WatchIcsInput,
  type WatchVerdict,
  buildFlownWatchIcs,
  buildWatchIcs,
  entryKey,
  flownFeedState,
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
function heldOf(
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
    const said = saidOfNumber(verdict.normalized, s);
    return {
      verdict: {
        state: "prediction",
        probability: s.probability,
        observations: s.observations,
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

/** What the number alone answers, in the flight page's words, where that is no odds. */
function saidOfNumber(
  fn: string,
  s: VerdictSummary
): Extract<WatchVerdict, { state: "prediction" }>["said"] {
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

const NONE: WatchVerdict = { state: "none", message: null };

/**
 * DB-only stand-in for the FR24 lookup: per leg, the plane seen on it last.
 * This only runs when neither upcoming_flights nor a sighting newer than the
 * plane's last schedule read (storedSightings) puts a Starlink plane on the
 * flight, so a listed plane seen last has moved off, unless the leg has left
 * with it (leftOnListed). Then no older sighting of another plane is the answer
 * either, and nor is a plane that a later lookup took off the flight. null (no
 * usable rows) falls through to the prediction, exactly like a date outside
 * FR24's window. Legs key on the IATA spelling, since one leg's rows can carry
 * KSFO and SFO.
 *
 * Nor does a plane off our list turn the flight into a yes, whatever its fleet
 * row still says: the flight's page gives the odds then (storedTailSightings),
 * for the whole number, so the calendar does too.
 */
export function loggedTailLookup(
  history: readonly AssignmentLogRow[]
): NonNullable<ResolveDeps["lookupTail"]> {
  return async (reader, _fn, _date, _start, _end, now) => {
    const byLeg = new Map<string, AssignmentLogRow>();
    for (const r of history) {
      if (r.departure_time === null || r.arrival_time === null) continue;
      const dep = toIata(r.departure_airport);
      const cur = byLeg.get(dep);
      if (
        !cur ||
        r.last_seen > cur.last_seen ||
        (r.last_seen === cur.last_seen && r.first_seen > cur.first_seen)
      ) {
        byLeg.set(dep, r);
      }
    }
    let offListYes = false;
    const segments = [...byLeg.values()]
      .filter((r) => !r.withdrawn_at)
      .sort((a, b) => (a.departure_time ?? 0) - (b.departure_time ?? 0))
      .flatMap((r): FallbackSegment[] => {
        const listed = reader.assignedTails.getStarlinkPlaneByTail(r.tail_number) !== null;
        const v = resolveTailVerdict(reader, r.tail_number, now, !listed);
        if (listed && !leftOnListed(r, v.hasStarlink)) return [];
        if (!listed && v.hasStarlink) offListYes = true;
        return [
          {
            tail_number: r.tail_number,
            aircraft_model: v.aircraft_model ?? null,
            origin: r.departure_airport,
            destination: r.arrival_airport ?? "",
            departure_time: r.departure_time ?? 0,
            arrival_time: r.arrival_time ?? 0,
            hasStarlink: v.hasStarlink,
            confidence: v.confidence,
            verified_wifi: v.verified_wifi,
            verified_at: v.verified_at,
            operated_by: v.operated_by,
            fleet_type: v.fleet_type,
            first_read_at: v.first_read_at,
            listed_since: v.listed_since,
            shop_exit: v.shop_exit,
          },
        ];
      });
    return segments.length > 0 && !offListYes ? segments : null;
  };
}

/**
 * Same-day Starlink departures on the firm-no leg, or null when the verdict
 * isn't a firm no or the date is past the loaded schedule. Null means "omit
 * the field"; [] means "we looked and found none".
 */
export function sameDayAlternativesFor(
  reader: ScopedReader,
  verdict: VerdictWithWindow,
  date: string
): SameDayAlternative[] | null {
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
  return reader.getSameDayStarlinkAlternatives({
    origin: leg.origin,
    destination: leg.destination,
    dateLocal: date,
    aroundUnix: leg.at,
    exclude: [verdict.normalized],
  });
}

/** What a yes rests on, for an airline whose yes says it (withBasis). */
function yesBasisWords(verdict: VerdictWithWindow): { typed?: string; likely?: true } {
  const basis = "restsOn" in verdict ? verdict.restsOn : undefined;
  if (!basis) return {};
  return basis.by === "type" ? { typed: basisSentence(basis) } : { likely: true };
}

/** Spread into a check-flight response body; adds nothing unless populated. */
export function sameDayAlternativesField(
  reader: ScopedReader,
  verdict: VerdictWithWindow,
  date: string
): { sameDayAlternatives?: SameDayAlternative[] } {
  const alternatives = sameDayAlternativesFor(reader, verdict, date);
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
function withListedOnly(
  cfg: AirlineConfig,
  reader: ScopedReader,
  rows: AssignmentLogRow[]
): AssignmentLogRow[] {
  if (!yesSaysBasis(cfg)) return rows;
  const unfinished = reader.getUnfinishedTypes();
  const { getFleetEntryByTail, getStarlinkPlaneByTail } = reader.assignedTails;
  const typeOf = (tail: string) =>
    getFleetEntryByTail(tail)?.aircraft_type ?? getStarlinkPlaneByTail(tail)?.Aircraft;
  return rows.map((r) =>
    r.starlink === 1 && yesBasis(cfg, [typeOf(r.tail_number)], unfinished)?.by === "list"
      ? { ...r, starlink_listed: true as const }
      : r
  );
}

/**
 * A date more than a day past, or the day after once the flight is over
 * (allDeparted). A calendar app keeps polling a subscription
 * long after the flight, and a 404 there shows as a failing calendar, so a
 * real flight gets a final event built from our stored rows alone. The date
 * window and the known-number gate keep the answerable URL space bounded.
 */
function flownFeed(
  ctx: RequestContext,
  cfg: AirlineConfig,
  fn: string,
  date: string,
  asked: LegParse,
  window: FlightDateWindow,
  now: number
): Response {
  if (window.daysOut < -FLOWN_RETENTION_DAYS) return watchNotFound();
  const dayCancelled = cancelledLegsOn(cfg, ctx.reader, fn, date);
  const dayLog = withoutCancelledLegs(
    withListedOnly(
      cfg,
      ctx.reader,
      ctx.reader.getFlownAssignmentHistory(buildAirlineFlightNumberVariants(cfg, fn), date)
    ),
    dayCancelled
  );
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
    now,
  });
  return calendarResponse(ctx, body, entryKey(fn, date, asked.leg), CACHE.day);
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
  const dayLog = withoutCancelledLegs(
    ctx.reader.getAssignmentHistory(buildAirlineFlightNumberVariants(cfg, parsed.fn), parsed.date),
    dayCancelled
  );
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
  const over =
    window.daysOut < -1 || (window.daysOut === -1 && allDeparted(legs, parsed.date, now));
  if (over && allLeft(legs, now)) {
    return flownFeed(ctx, cfg, parsed.fn, parsed.date, asked, window, now);
  }
  // The log stands in for the lookup with one plane per airport. Where the
  // number leaves the leg's airport twice that day, that is the leg's own.
  const { history: ownRows, met } = held;
  const lookedUp = dayLog.filter(
    (r) => ownRows.includes(r) || normalizeAirportCode(r.departure_airport) !== met?.origin
  );
  const verdict = await resolveFlightVerdict(
    cfg,
    ctx.reader,
    parsed.fn,
    parsed.date,
    withLeg(
      {
        now,
        lookupTail: loggedTailLookup(lookedUp),
        loggedLookup: true,
        storedSightings: true,
      },
      held.asked
    )
  );
  if (verdict.kind === "invalid_date" || verdict.kind === "invalid_flight_number") {
    return watchNotFound();
  }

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
  const watch: WatchVerdict =
    seen.state === "yes"
      ? {
          ...seen,
          listedStatus: listedWording(cfg).status,
          ...yesBasisWords(verdict),
          ...(saysProbably(cfg, seen.confidence)
            ? { probably: { why: countNoteSentence(verdict, cfg) } }
            : {}),
        }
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
        : seen;
  const alternatives = answersOtherLeg(answer.leg)
    ? []
    : (sameDayAlternativesFor(ctx.reader, verdict, parsed.date) ?? []);

  metrics.increment(COUNTERS.WATCH_FEED_FETCH, {
    airline: normalizeAirlineTag(cfg.code),
    state: watchFeedState(history, watch, leg.dep),
  });

  let partial: WatchIcsInput["partial"];
  if (whole && (verdict.kind === "scheduled" || verdict.kind === "fr24")) {
    const covered = yesLegs(verdict);
    const others = uncoveredInOrder(
      covered,
      dayLegsBeside(cfg, ctx.reader, verdict.normalized, parsed.date, covered, true, now)
    );
    if (others.length > 0) {
      partial = {
        covered: covered.map((l) => ({
          origin: toIata(l.departure_airport),
          destination: toIata(l.arrival_airport),
          tail: l.tail_number,
        })),
        others,
      };
    }
  }

  const body = buildWatchIcs({
    partial,
    canonicalHost: ctx.site.canonicalHost,
    fn: parsed.fn,
    date: parsed.date,
    verdict: watch,
    history,
    alternatives,
    leg: entryLeg(asked, answer.leg?.answered, whole, dayLog),
    legNote: legNote(answer),
    cancellation: ctx.reader.getCancellationChanges(
      buildAirlineFlightNumberVariants(cfg, parsed.fn),
      parsed.date
    ),
    ...leg,
    now,
  });
  return calendarResponse(
    ctx,
    body,
    entryKey(parsed.fn, parsed.date, asked.leg),
    CACHE.fifteenMinutes
  );
}
