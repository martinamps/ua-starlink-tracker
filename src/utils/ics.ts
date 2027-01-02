/**
 * Starlink Watch: a one-event iCalendar feed per flight+date. Calendar apps
 * re-poll the subscription URL, so every refresh re-renders the event from
 * whatever the DB knows now — odds before assignment, the tail once assigned,
 * and "Swapped:" when the assignment log shows a second tail on the leg.
 *
 * Hand-rolled RFC 5545 (no dependency): CRLF line ends, TEXT escaping, and
 * folding at 75 octets without splitting a UTF-8 sequence.
 */

import type { SiteConfig } from "../airlines/registry";
import { legQuery } from "../client/answer-path";
import {
  type DayLeg,
  UNCONFIRMED_ADVICE,
  alternativesTitle,
  cancelledClause,
  otherLegsClauses,
} from "../client/flight-answer";
import { type LegAnswer, coversFlights } from "../client/leg-odds";
import {
  capitalize,
  coldShare,
  flightLabel,
  flightPhrase,
  flightShare,
  monthDay,
  oddsWithRest,
} from "../components/ui/format";
import { type ListedDoubt, doubtClause } from "../components/ui/listed-doubt";
import type { AssignmentLogRow, SameDayAlternative } from "../database/assignment-log";
import { hasLeft } from "../database/left-departures";
import { toIata } from "./airport-code";
import { airportClock } from "./airport-tz";

/**
 * Tenants whose check-flight answers come from upcoming_flights. Qatar's come
 * from qatar_schedule (no tails, no assignment log), and the hub has no
 * check-flight page to link the feed from.
 */
export function watchFeedEnabled(site: Pick<SiteConfig, "features" | "scope">): boolean {
  return site.features.checkFlightPage && site.scope !== "ALL" && site.scope !== "QR";
}

/** A number's legs, each with its own odds, as the rows of its page. */
export interface LegsForecast {
  /** `brief` is the row's word for the title: "42%", "may be cancelled". */
  rows: readonly (LegAnswer & { brief: string })[];
  /** What the page says under them: what they rest on, or why they are low. */
  basis: string;
}

export type WatchVerdict =
  | {
      state: "prediction";
      probability: number | null;
      observations: number;
      /** Those of them still to leave, with a plane assigned. */
      planned?: number;
      /** The odds and why they are lower than usual (unassignedAnswer), where they are. */
      lowered?: string;
      /** What the odds rest on, where that is no recent flights (src/api/odds-rest.ts). */
      rest?: string;
      /** In place of the one figure, where the number's legs are far from it. */
      legs?: LegsForecast;
      /** What the event says in place of odds, where the number alone answers:
       * every plane that can fly it has Starlink, or we have no recent record
       * of the number. The title after the number, and the line below.
       * `plane`: the line names the plane scheduled. */
      said?: { title?: string; line: string; plane?: true };
      /** Whose planes the odds are about, on a number partners may fly too. */
      partnerNote?: string;
    }
  | {
      state: "yes";
      /** Too many such answers break for this one to be told as a fact: why
       * (ahead-shares.ts). The title then says "planned", as the page does. */
      planned?: string;
      /** A schedule read long ago (ahead-shares.ts), said where `planned` doesn't. */
      oldRead?: string;
      tail: string;
      aircraft: string | null;
      confidence: "verified" | "type" | "likely";
      /** "Every Alaska E175 has Starlink.": why a yes by type is one. */
      typed?: string;
      /** The plane is on our list alone, at an airline whose yes says so. */
      likely?: true;
      /** listedWording's status for this airline; the united wording when absent. */
      listedStatus?: string;
      /** Listed, and our checks could verify it and haven't: "Probably", never
       * a yes. With the sentence that says why the plane counts, where one does. */
      probably?: { why: string };
    }
  | {
      state: "no";
      /** As a yes's `planned`: the title then says "so far". */
      soFar?: string;
      /** As a yes's, beside `soFar`. */
      oldRead?: string;
      tail: string | null;
      aircraft: string | null;
      wifi: string | null;
      /** The plane is on the community sheet's list and not confirmed by our
       * checks: the sentence that says so. The event then says "not confirmed". */
      unconfirmed?: string;
      /** A no for one leg of the date: that leg, and what we hold of the rest. */
      part?: { leg: string; rest: string };
    }
  /** Every leg of the flight that day is listed as cancelled, or without
   * `confirmed` may be; `message` says so. */
  | { state: "cancelled"; confirmed: boolean; message: string }
  /** `partner`: a partner's flight, whose Wi-Fi no later look will tell. */
  | { state: "none"; message: string | null; partner?: true };

/** Bounded tag for watch.feed_fetch. */
export type WatchFeedState =
  | "prediction"
  | "yes"
  | "no"
  | "swap"
  | "none"
  | "cancelled"
  | "flown"
  | "flown_unknown";

/** ScopedReader.getCancellationChanges' answer. */
interface CancellationChanges {
  changes: number;
  changedAt: number;
}

/**
 * What the entry of one leg adds to that of the whole number. Absent, the
 * event is the one every address without a leg has always answered.
 */
export interface EntryLeg {
  /** The leg as the address names it, in IATA codes. It alone tells this entry
   * from the number's others that day, so it never follows what we find. */
  asked: { origin?: string; destination?: string };
  /** The leg the entry is about, for its title; null where it is the whole
   * number's, or an end isn't known. */
  route: { origin: string; destination: string } | null;
  /** The log of the number's whole day. A leg's own rows can come and go as we
   * learn of the day's others, and a version number must never fall. */
  dayLog: readonly AssignmentLogRow[];
}

/** Another flight of the day on a plane we count, with the doubt it takes. */
export type ListedAlternative = SameDayAlternative & ListedDoubt;

export interface WatchIcsInput {
  canonicalHost: string;
  fn: string;
  /** Departure-airport local date, YYYY-MM-DD. */
  date: string;
  verdict: WatchVerdict;
  history: readonly AssignmentLogRow[];
  alternatives: readonly ListedAlternative[];
  /** A yes for some of the date's legs, or for legs on different planes: the
   * ones it covers, and the rest. */
  partial?: {
    covered: readonly {
      origin: string;
      destination: string;
      tail: string;
      aircraft?: string | null;
    }[];
    others: DayLeg[];
  };
  /** The leg the address asked for. */
  leg?: EntryLeg;
  /** What the flight's page says of the leg asked for, and of the number's legs
   * that are listed as cancelled beside the one the event is about. */
  legNote?: string;
  /** How often our word on its cancellation changed, and when last. */
  cancellation?: CancellationChanges;
  dep: string | null;
  arr: string | null;
  depUnix: number | null;
  arrUnix: number | null;
  /** When we last saw the planes the answer rests on (oldestSighting): the entry
   * dates from then, not from its writing. */
  seenAt?: number;
  now: number;
}

const ASSIGNED_NOTE = "Aircraft usually assigned ~2 days out.";

/** 'None' is the verifier's spelling of "no WiFi installed", never a provider name. */
function isNoWifi(wifi: string | null | undefined): boolean {
  return !wifi || !wifi.trim() || /^none$/i.test(wifi.trim());
}

export function describeNonStarlinkWifi(wifi: string | null | undefined): string {
  return isNoWifi(wifi) ? "no WiFi" : `${wifi?.trim()} WiFi`;
}

/** `path` on this site, for the leg the entry is of, marked as opened from a calendar. */
function calendarLink(canonicalHost: string, path: string, leg: EntryLeg | undefined): string {
  const query = [legQuery(leg?.asked), "utm_source=cal"].filter(Boolean).join("&");
  return `https://${canonicalHost}${path}?${query}`;
}

export function watchPermalink(
  canonicalHost: string,
  fn: string,
  date: string,
  leg?: EntryLeg
): string {
  return calendarLink(canonicalHost, `/check-flight/${fn}/${date}`, leg);
}

/** Flight, date and, for the entry of one leg, that leg: what tells one event
 * from another, and names its file. */
export function entryKey(fn: string, date: string, asked?: EntryLeg["asked"]): string {
  const leg = asked ? `-${asked.origin ?? ""}-${asked.destination ?? ""}` : "";
  return `${fn}-${date}${leg}`;
}

/** The number as a title opens with it: with its leg on the entry of one, or
 * two legs of a day would read alike until their planes are known. */
const titled = (fn: string, leg: EntryLeg | undefined) =>
  leg?.route ? `${fn} ${leg.route.origin}→${leg.route.destination}` : fn;

/**
 * The log rows of the leg departing `dep`; all of them with none. Compared as
 * IATA, since one leg's rows can carry KDEN and DEN.
 */
export function legRows(
  history: readonly AssignmentLogRow[],
  dep: string | null | undefined
): readonly AssignmentLogRow[] {
  if (!dep) return history;
  const at = toIata(dep);
  return history.filter((h) => toIata(h.departure_airport) === at);
}

/** Rows in first-seen order, less a plane's second row of one departure: a
 * partner's flight is logged under its own code and under the number's. */
const firstSightings = (rows: readonly AssignmentLogRow[]) =>
  rows.filter(
    (r, i) =>
      rows.findIndex(
        (o) => o.tail_number === r.tail_number && o.departure_time === r.departure_time
      ) === i
  );

/** Tails seen on the leg, in first-seen order. */
function legTails(history: readonly AssignmentLogRow[], dep: string | null): string[] {
  const rows = legRows(history, dep);
  const tails: string[] = [];
  for (const r of rows) if (!tails.includes(r.tail_number)) tails.push(r.tail_number);
  return tails;
}

/** Tails seen on each leg of the day, counted leg by leg. */
const dayTailCount = (history: readonly AssignmentLogRow[]) =>
  [...new Set(history.map((h) => toIata(h.departure_airport)))].reduce(
    (n, dep) => n + legTails(history, dep).length,
    0
  );

function currentTail(verdict: WatchVerdict): string | null {
  return verdict.state === "yes" || verdict.state === "no" ? verdict.tail : null;
}

/**
 * A swap needs a second tail AND the current tail to differ from the first
 * one seen. A flight that merely dropped out of upcoming_flights is not a
 * swap: the log only covers tracked tails, so absence proves nothing.
 */
export function isSwap(
  history: readonly AssignmentLogRow[],
  verdict: WatchVerdict,
  dep: string | null
): boolean {
  const tails = legTails(history, dep);
  const tail = currentTail(verdict);
  return tails.length >= 2 && tail !== null && tail !== tails[0];
}

export function watchFeedState(
  history: readonly AssignmentLogRow[],
  verdict: WatchVerdict,
  dep: string | null
): WatchFeedState {
  return isSwap(history, verdict, dep) ? "swap" : verdict.state;
}

function aircraftSuffix(parts: (string | null)[]): string {
  const kept = parts.filter((p): p is string => !!p);
  return kept.length > 0 ? ` (${kept.join(", ")})` : "";
}

export function watchSummary(input: WatchIcsInput): string {
  const { fn, verdict, dep, arr, history } = input;
  const flight = titled(fn, input.leg);
  let body: string;
  switch (verdict.state) {
    case "prediction":
      body = verdict.said?.title
        ? `${flight} · ${verdict.said.title}`
        : verdict.legs
          ? `${flight} · Starlink chance: ${verdict.legs.rows.map((l) => `${l.origin}→${l.destination} ${l.brief}`).join(", ")}`
          : verdict.probability === null
            ? `${flight} · Starlink status pending`
            : `${flight} · ${flightLabel(verdict.probability, verdict.observations)} chance of Starlink`;
      break;
    case "yes": {
      const route = dep && arr ? ` ${toIata(dep)}→${toIata(arr)}` : "";
      const aircraft = verdict.aircraft ? ` (${verdict.aircraft})` : "";
      const mark = verdict.planned
        ? "Starlink planned:"
        : verdict.probably
          ? "Probably Starlink:"
          : verdict.likely
            ? "Likely Starlink:"
            : "Starlink ✅";
      body = input.partial
        ? `${fn} · ${mark} ${partialTitle(input.partial)}`
        : `${fn}${route} · ${mark} ${verdict.tail}${aircraft}`;
      break;
    }
    case "no": {
      const wifi = isNoWifi(verdict.wifi) ? "no WiFi" : (verdict.wifi?.trim() ?? null);
      body = `${flight} · ${verdict.unconfirmed ? "Starlink not confirmed" : verdict.soFar ? "No Starlink so far" : "No Starlink"}${verdict.part ? ` on ${verdict.part.leg.replace(" → ", "→")}` : ""}${aircraftSuffix(
        [verdict.tail, verdict.unconfirmed ? null : wifi]
      )}`;
      break;
    }
    case "cancelled":
      body = cancelledSummary(fn, dep, arr, verdict.confirmed);
      break;
    case "none":
      body = `${flight} · Starlink ${verdict.partner ? "unknown" : "status pending"}`;
      break;
  }
  return isSwap(history, verdict, dep) ? `Swapped: ${body}` : body;
}

type PartialYes = NonNullable<WatchIcsInput["partial"]>;

const onePlane = ({ covered }: PartialYes) => new Set(covered.map((l) => l.tail)).size === 1;

/** The legs the yes covers, each with its own plane where they fly on more than
 * one. A leg held on two planes, an old one and its swap, is still one leg. */
function coveredLegs(partial: PartialYes, arrow: string): string {
  const planes = new Map<string, Set<string>>();
  for (const { origin, destination, tail } of partial.covered) {
    const leg = `${origin}${arrow}${destination}`;
    planes.set(leg, (planes.get(leg) ?? new Set()).add(tail));
  }
  const one = onePlane(partial);
  return [...planes]
    .map(([leg, tails]) => (one ? leg : `${leg} on ${[...tails].join(" or ")}`))
    .join(" and ");
}

/** The planes of a yes, each with its leg where there are several. */
function namedPlanes(
  yes: Extract<WatchVerdict, { state: "yes" }>,
  partial: PartialYes | undefined
): string {
  const named = (tail: string, aircraft: string | null | undefined) =>
    `${tail}${aircraft ? ` (${aircraft})` : ""}`;
  return partial && !onePlane(partial)
    ? partial.covered
        .map((l) => `${named(l.tail, l.aircraft)} on ${l.origin} → ${l.destination}`)
        .join(", ")
    : named(yes.tail, yes.aircraft);
}

/** A yes for some legs says which in the title, which a traveller on another one reads too. */
function partialTitle(partial: PartialYes): string {
  const rest = partial.others.map((l) => {
    const pair = `${l.origin}→${l.destination}`;
    if (l.cancelled) return `${pair} ${cancelledClause([l])}`;
    if (l.left) return `${pair} already left`;
    if (l.unconfirmed) return `${pair} not confirmed`;
    if (l.starlink === false) return `not ${pair}`;
    if (l.odds) {
      const { probability, n_observations } = l.odds;
      return `${pair} ${flightLabel(probability, n_observations)} chance${l.dated ? "" : " if flown"}`;
    }
    return l.dated ? `${pair} unknown` : `${pair} unknown if flown`;
  });
  const plane = onePlane(partial) ? ` · ${partial.covered[0].tail}` : "";
  return `${[coveredLegs(partial, "→"), ...rest].join(", ")}${plane}`;
}

function cancelledSummary(
  fn: string,
  dep: string | null,
  arr: string | null,
  confirmed: boolean
): string {
  const route = dep && arr ? ` ${toIata(dep)}→${toIata(arr)}` : "";
  return `${fn}${route} · ${confirmed ? "Listed as cancelled" : "May be cancelled"}`;
}

// Date and time are formatted separately: ICU versions disagree on how to
// join them ("Sep 19 at 3:00 AM" vs "Sep 19, 3:00 AM"), and feeds must not
// change with the host's ICU.
function formatLocal(unixSec: number, airport: string | null): string {
  const { date, time } = airportClock(airport, unixSec);
  return `${date}, ${time}`;
}

function formatLocalTime(unixSec: number, airport: string | null): string {
  return airportClock(airport, unixSec).time;
}

/** What a yes for some legs doesn't cover, said before the flight and after it. */
function notWholeFlight(partial: PartialYes, now: number, subject = "the yes"): string {
  // The line after this one (legNote) is about the cancelled legs.
  const standing = partial.others.filter((l) => !l.cancelled);
  const others = otherLegsClauses(standing, now, undefined, (l) =>
    formatLocal(l.lastRead.at, l.origin)
  );
  return `Not the whole flight: ${subject} is for ${coveredLegs(partial, " → ")}${others}.`;
}

const asOfLine = (seenAt: number, dep: string | null) => `As of ${formatLocal(seenAt, dep)}.`;

/** The odds of the legs a yes leaves open, as their rows on the page give them. */
function openLegsOdds(others: readonly DayLeg[]): string[] {
  const odds = others.flatMap((l) =>
    l.odds
      ? [
          `${flightPhrase(l.odds.probability, l.odds.n_observations)} on ${l.origin} → ${l.destination}`,
        ]
      : []
  );
  return odds.length > 0 ? [`Chance of Starlink: ${odds.join(", ")}.`] : [];
}

/**
 * The entry's last lines: when its answer dates from, and where to look again.
 * The app decides when to fetch it anew, a downloaded copy never is, and a plane
 * can change until the flight leaves, so the answer above holds for that
 * moment alone. It gives the time alone where a note above already asks to check
 * again, and where no later look helps: a partner's Wi-Fi, a flight due to have left.
 */
function closingLines(input: WatchIcsInput): string[] {
  const { verdict, depUnix, now } = input;
  const timeAlone =
    (verdict.state === "yes" && (verdict.planned || verdict.oldRead)) ||
    (verdict.state === "no" && (verdict.soFar || verdict.oldRead)) ||
    (verdict.state === "none" && verdict.partner) ||
    (depUnix !== null && depUnix <= now);
  const awaited =
    (verdict.state === "prediction" || (verdict.state === "none" && !verdict.partner)) &&
    legRows(input.history, input.dep).length === 0;
  const asOf = asOfLine(input.seenAt ?? now, input.dep);
  return [
    "",
    ...(awaited ? [ASSIGNED_NOTE] : []),
    timeAlone
      ? asOf
      : `${asOf} This can change until departure, so look again shortly before you leave:`,
    watchPermalink(input.canonicalHost, input.fn, input.date, input.leg),
  ];
}

export function watchDescription(input: WatchIcsInput): string[] {
  const { fn, verdict, history, alternatives, dep } = input;
  if (verdict.state === "cancelled") {
    return [
      verdict.message,
      verdict.confirmed
        ? "If it is put back on, this event shows its aircraft again."
        : "If we see another aircraft on it, this event shows it.",
      // A cancelled answer without a leg names every cancelled leg already.
      ...(input.leg && input.legNote ? [input.legNote] : []),
      ...closingLines(input),
    ];
  }
  const lines: string[] = [];
  const onLeg = legRows(history, dep);
  // Rows for the date mean a tail was seen and has since moved off: the
  // current one is unknown, not unassigned.
  const pending =
    onLeg.length > 0 ? "Current aircraft not confirmed." : "No aircraft assigned yet.";
  switch (verdict.state) {
    case "prediction":
      if (verdict.legs) {
        const { rows, basis } = verdict.legs;
        lines.push(
          `${pending} ${coversFlights(fn, rows)} Starlink on ${monthDay(input.date, input.now)}:`,
          ...rows.map(
            (l) => `${l.origin} → ${l.destination}: ${l.word}${l.note ? ` ${l.note}` : ""}`
          ),
          basis
        );
      } else {
        lines.push(
          verdict.said
            ? `${verdict.said.plane ? "" : `${pending} `}${verdict.said.line}`
            : (verdict.lowered ??
                (verdict.probability === null
                  ? pending
                  : verdict.rest
                    ? `${pending} ${oddsWithRest(verdict.probability, fn, verdict.rest)}`
                    : verdict.observations > 0
                      ? `${pending} ${capitalize(flightShare(verdict.probability, fn, verdict.observations, verdict.planned))}.`
                      : `${pending} ${coldShare(verdict.probability, fn)}.`))
        );
      }
      if (verdict.partnerNote) lines.push(verdict.partnerNote);
      break;
    case "yes":
      lines.push(
        `${verdict.planned ? "Planned aircraft" : "Aircraft"}: ${namedPlanes(verdict, input.partial)} — ${verdict.typed ?? `Starlink ${verdict.confidence === "verified" ? "verified" : (verdict.listedStatus ?? "listed, not yet verified")}.`}`
      );
      if (verdict.probably?.why) lines.push(verdict.probably.why);
      if (verdict.planned) lines.push(verdict.planned);
      if (verdict.oldRead) lines.push(verdict.oldRead);
      if (input.partial && input.partial.others.length > 0) {
        lines.push(
          notWholeFlight(
            input.partial,
            input.now,
            verdict.planned || verdict.probably || verdict.likely ? "this" : "the yes"
          )
        );
        lines.push(...openLegsOdds(input.partial.others));
        lines.push(...new Set(input.partial.others.flatMap((l) => l.unconfirmed ?? [])));
      }
      break;
    case "no":
      lines.push(
        `Aircraft: ${verdict.tail ?? "assigned"}${verdict.aircraft ? ` (${verdict.aircraft})` : ""} — ${verdict.unconfirmed ? "Starlink not confirmed" : `${describeNonStarlinkWifi(verdict.wifi)}, not Starlink`}.`
      );
      if (verdict.unconfirmed) lines.push(`${verdict.unconfirmed} ${UNCONFIRMED_ADVICE}`);
      if (verdict.soFar) lines.push(verdict.soFar);
      if (verdict.oldRead) lines.push(verdict.oldRead);
      if (verdict.part) {
        const { leg, rest } = verdict.part;
        lines.push(`That is the ${leg} leg only.${rest ? ` ${rest}` : ""}`);
      }
      break;
    case "none":
      lines.push(verdict.message ?? pending);
      break;
  }
  if (input.legNote) lines.push(input.legNote);

  if (onLeg.length > 0) {
    lines.push("", "Assignment history:");
    for (const r of firstSightings(onLeg)) {
      lines.push(`${r.tail_number} first seen assigned ${formatLocal(r.first_seen, dep)}`);
    }
  }

  if (verdict.state === "no" && alternatives.length > 0) {
    lines.push("", `${alternativesTitle(alternatives)}:`);
    for (const a of alternatives) {
      lines.push(
        `${a.flight_number} ${formatLocalTime(a.departure_time, dep)} (${a.tail_number}${a.aircraft_type ? `, ${a.aircraft_type}` : ""}${doubtClause(a)})`
      );
    }
  }

  lines.push(...closingLines(input));
  return lines;
}

function icsUtc(unixSec: number): string {
  return `${new Date(unixSec * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

function icsDate(date: string): string {
  return date.replace(/-/g, "");
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

const MAX_OCTETS = 75;

/** RFC 5545 §3.1: continuation lines start with one space, which counts. */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_OCTETS) return line;
  const out: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch, "utf8");
    if (currentBytes + b > MAX_OCTETS) {
      out.push(current);
      current = " ";
      currentBytes = 1;
    }
    current += ch;
    currentBytes += b;
  }
  out.push(current);
  return out.join("\r\n");
}

interface CalendarParts {
  canonicalHost: string;
  fn: string;
  date: string;
  leg?: EntryLeg;
  /** RFC 5545 DURATION a client should wait between polls. */
  refresh: string;
  now: number;
  depUnix: number | null;
  arrUnix: number | null;
  lastModified: number;
  sequence: number;
  summary: string;
  description: string[];
  url: string;
}

function renderCalendar(c: CalendarParts): string {
  const timing =
    c.depUnix !== null
      ? [
          `DTSTART:${icsUtc(c.depUnix)}`,
          ...(c.arrUnix !== null && c.arrUnix > c.depUnix ? [`DTEND:${icsUtc(c.arrUnix)}`] : []),
        ]
      : [`DTSTART;VALUE=DATE:${icsDate(c.date)}`, `DTEND;VALUE=DATE:${icsDate(nextDay(c.date))}`];

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//unitedstarlinktracker//watch//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(`Starlink Watch ${titled(c.fn, c.leg)}`)}`,
    `REFRESH-INTERVAL;VALUE=DURATION:${c.refresh}`,
    `X-PUBLISHED-TTL:${c.refresh}`,
    "BEGIN:VEVENT",
    `UID:${entryKey(c.fn, c.date, c.leg?.asked)}@${c.canonicalHost}`,
    `DTSTAMP:${icsUtc(c.now)}`,
    ...timing,
    `LAST-MODIFIED:${icsUtc(c.lastModified)}`,
    `SEQUENCE:${c.sequence}`,
    `SUMMARY:${escapeIcsText(c.summary)}`,
    `DESCRIPTION:${escapeIcsText(c.description.join("\n"))}`,
    `URL:${c.url}`,
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

/** How soon an entry that can still change is asked for again, and what
 * orders its versions: each new plane, and each change of a cancellation. */
const liveVersion = (
  { cancellation, now }: Pick<WatchIcsInput, "cancellation" | "now">,
  history: readonly AssignmentLogRow[]
) => ({
  refresh: "PT1H",
  lastModified: Math.max(cancellation?.changedAt ?? 0, ...history.map((h) => h.first_seen)) || now,
  // The whole day's planes, not the answered leg's: once a first leg has left,
  // the answer moves to the next, whose fewer planes would lower the number,
  // and a client keeps the higher one it holds (RFC 5546 §2.1.5).
  sequence: dayTailCount(history) + cancellationSequence(cancellation),
});

export function buildWatchIcs(input: WatchIcsInput): string {
  const { canonicalHost, fn, date, leg, depUnix, arrUnix, now } = input;
  const history = leg?.dayLog ?? input.history;
  return renderCalendar({
    ...liveVersion(input, history),
    canonicalHost,
    fn,
    date,
    leg,
    now,
    depUnix,
    arrUnix,
    summary: watchSummary(input),
    description: watchDescription(input),
    url: watchPermalink(canonicalHost, fn, date, leg),
  });
}

// ─── A flight whose date has passed ──────────────────────────────────────────

export interface FlownWatchInput {
  canonicalHost: string;
  fn: string;
  date: string;
  /** Our stored assignment rows for the flight's local date; may be empty. */
  history: readonly AssignmentLogRow[];
  /** Set when the flight never left: every leg we know of was listed as cancelled. */
  cancelled?: {
    message: string;
    dep: string;
    arr: string;
    depUnix: number;
    arrUnix: number | null;
    /** False where one plane's list alone said so. */
    confirmed: boolean;
  };
  /** How often our word on its cancellation changed, and when last. */
  cancellation?: CancellationChanges;
  /** The leg the address asked for; `history` then holds its rows alone. */
  leg?: EntryLeg;
  /** Said where the entry isn't for just the leg asked for. */
  legNote?: string;
  /** Every plane that can fly the number has Starlink, whichever one did. */
  every?: boolean;
  /** The date is over, but the flight may still be in the air or at the gate:
   * the same words as the final entry's, in one that can still change. */
  interim?: boolean;
  now: number;
}

/** Has the plane of this record flown it, as the flight's page has it: seen on
 * the flight close to departure, and the flight known to have left. */
type Flew = (record: AssignmentLogRow) => boolean;

/** Nothing about a flown flight changes, so apps are asked to poll weekly. */
const FLOWN_REFRESH = "P7D";

/**
 * A client keeps the higher SEQUENCE of an event it already holds. The live
 * feed counts tails, so the final version starts far above any count.
 */
const FLOWN_SEQUENCE_BASE = 1000;

/**
 * What a cancellation adds: each change of our word on it, a cancellation, its
 * confirmation or the flight put back on, outranks every version before it,
 * whatever planes those counted. Under FLOWN_SEQUENCE_BASE, however often.
 */
const CANCELLATION_SEQUENCE = 20;
const cancellationSequence = (c: CancellationChanges | undefined) =>
  CANCELLATION_SEQUENCE * Math.min(c?.changes ?? 0, 45);

/** Above any tail count, so a taken-back record always outranks its first final version. */
const TAKEN_BACK_SEQUENCE = 500;

/** The start (UTC) of the day a shop-exit count was taken back, or 0: never
 * later than the take-back itself, which a US station's day starts after. */
function takenBackModified(record: AssignmentLogRow): number {
  const on = record.starlink_taken_back_on;
  if (!record.starlink_taken_back || !on) return 0;
  const day = Date.parse(`${on}T00:00:00Z`);
  return Number.isNaN(day) ? 0 : Math.floor(day / 1000);
}

/**
 * The records of a flown flight, one per leg in departure order: the aircraft
 * we last saw assigned to it, with the Starlink flag stored beside it at the
 * time; whether that aircraft flew it is flownConfirmed's to say. Nothing here
 * reads today's fleet tables, so a later install never rewrites the past.
 */
function flownLegs(history: readonly AssignmentLogRow[]): AssignmentLogRow[] {
  const byDeparture = [...history].sort(
    (a, b) =>
      (a.departure_time ?? Number.POSITIVE_INFINITY) -
      (b.departure_time ?? Number.POSITIVE_INFINITY)
  );
  return [...new Set(byDeparture.map((h) => toIata(h.departure_airport)))].map((dep) =>
    legRows(history, dep).reduce((best, h) =>
      h.last_seen > best.last_seen ||
      (h.last_seen === best.last_seen && h.first_seen > best.first_seen)
        ? h
        : best
    )
  );
}

/** When we last saw a plane on its flight: on its list, or leaving. */
export const lastSight = (r: Pick<AssignmentLogRow, "last_seen" | "departed_at">): number =>
  Math.max(r.last_seen, r.departed_at ?? 0);

/** The first leg's record, which sets the entry's time. */
export function flownRecord(history: readonly AssignmentLogRow[]): AssignmentLogRow | null {
  return flownLegs(history)[0] ?? null;
}

export function flownFeedState(
  history: readonly AssignmentLogRow[],
  cancelled?: FlownWatchInput["cancelled"]
): WatchFeedState {
  if (cancelled) return "cancelled";
  return flownRecord(history) ? "flown" : "flown_unknown";
}

/**
 * The live feed names an aircraft only while its latest refresh still holds
 * the flight, and says "Current aircraft not confirmed" once the row stops
 * being refreshed: the log covers tracked tails only, so a swap onto an
 * untracked one shows as silence. last_seen is that last refresh, frozen. A
 * tail with a departure inside six hours is refreshed every 1 to 1.5 hours,
 * every four at worst after failures (needsFlightCheck), so one still on the
 * flight at departure was seen inside this window, and one last seen before it
 * had moved off or was never re-read. Either way the final calendar may not
 * say more than the live one did.
 */
const FLOWN_CONFIRMED_WITHIN_SEC = 6 * 3600;

/** Was the record still the flight's assignment when it left, by the live feed's rule. */
export function flownConfirmed(
  record: Pick<AssignmentLogRow, "departure_time" | "last_seen" | "withdrawn_at">
): boolean {
  return (
    !record.withdrawn_at &&
    record.departure_time !== null &&
    record.last_seen >= record.departure_time - FLOWN_CONFIRMED_WITHIN_SEC
  );
}

/**
 * "Close to departure" in words. One still on the flight at departure is
 * re-read every 1 to 1.5 hours, so it was seen inside two; a longer silence
 * before departure is a missed read or a plane that moved off, and every
 * surface then says "was assigned", never that the plane flew it.
 */
const CLOSE_TO_DEPARTURE_SEC = 2 * 3600;

/** Was the record seen on the flight close to its departure: flownConfirmed's
 * stricter half, the only record told as the plane that flew. */
export function seenNearDeparture(record: Parameters<typeof flownConfirmed>[0]): boolean {
  return (
    flownConfirmed(record) &&
    record.departure_time !== null &&
    record.last_seen >= record.departure_time - CLOSE_TO_DEPARTURE_SEC
  );
}

/** A flown yes in the title: as sure as the least sure plane it names. */
function flownMark(records: readonly AssignmentLogRow[], flew: Flew): string {
  const yes = records.filter((r) => r.starlink === 1 && flownConfirmed(r));
  const word = yes.some((r) => r.starlink_unverified)
    ? "probably"
    : yes.some((r) => r.starlink_listed)
      ? "likely"
      : null;
  // Last seen on the flight hours before it left: the page says no more either.
  if (!yes.every(flew)) {
    return `${word ? `${word} ` : ""}was assigned a Starlink plane:`;
  }
  return word ? `${word} Starlink` : "Starlink ✅";
}

export function flownSummary(
  fn: string,
  record: AssignmentLogRow | null,
  /** The number with its leg, on the entry of one. */
  flight = fn,
  flew: Flew = seenNearDeparture
): string {
  if (!record) return `Date passed: ${flight} · no aircraft record`;
  const { tail_number: tail, departure_airport: dep, arrival_airport: arr } = record;
  if (!flownConfirmed(record)) {
    return `Date passed: ${flight} · aircraft not confirmed (last seen assigned: ${tail})`;
  }
  if (record.starlink === 1) {
    const route = arr ? ` ${toIata(dep)}→${toIata(arr)}` : "";
    return `Flown: ${fn}${route} · ${flownMark([record], flew)} ${tail}`;
  }
  if (record.starlink_taken_back) {
    return `Flown: ${flight} · ${tail}, counted as Starlink then, count since taken back`;
  }
  return record.starlink === 0
    ? flew(record)
      ? `Flown: ${flight} · No Starlink (${tail})`
      : `Flown: ${flight} · was assigned a plane without Starlink: ${tail}`
    : `Flown: ${flight} · ${tail}, Starlink not recorded`;
}

/**
 * A flown leg in the shape the live entry tells a flight's other legs in, so
 * both use the same words. One whose aircraft or Starlink status we can't
 * vouch for is told as our last read of it, never as a no.
 */
function flownLeg(r: AssignmentLogRow): DayLeg {
  const leg = {
    origin: toIata(r.departure_airport),
    destination: r.arrival_airport ? toIata(r.arrival_airport) : "?",
    departure_time: r.departure_time,
    dated: true,
  };
  return flownConfirmed(r) && r.starlink !== null
    ? { ...leg, tail: r.tail_number, starlink: r.starlink === 1 }
    : {
        ...leg,
        tail: null,
        starlink: null,
        lastRead: { tail: r.tail_number, starlink: null, at: r.last_seen },
      };
}

/** The legs with one Starlink answer, and the rest of the flight; null when none has it. */
function legsAnswering(legs: readonly DayLeg[], starlink: boolean): PartialYes | null {
  const covered = legs.flatMap((l) =>
    l.tail && l.starlink === starlink ? [{ ...l, tail: l.tail }] : []
  );
  const others = legs.filter((l) => l.starlink !== starlink);
  return covered.length > 0 ? { covered, others } : null;
}

/** flownSummary for a flight we hold several legs of: each is named. */
function flownLegsSummary(fn: string, records: readonly AssignmentLogRow[], flew: Flew): string {
  const legs = records.map(flownLeg);
  const yes = legsAnswering(legs, true);
  if (yes) return `Flown: ${fn} · ${flownMark(records, flew)} ${partialTitle(yes)}`;
  const no = legsAnswering(legs, false);
  if (no) {
    const near = records.filter((r) => r.starlink === 0 && flownConfirmed(r)).every(flew);
    const mark = near ? "No Starlink:" : "was assigned planes without Starlink:";
    return `Flown: ${fn} · ${mark} ${partialTitle(no)}`;
  }
  const pairs = legs.map((l) => `${l.origin}→${l.destination}`).join(" and ");
  return `${records.some(flownConfirmed) ? "Flown" : "Date passed"}: ${fn} · Starlink unknown for ${pairs}`;
}

/** "about 30 hours" / "about 3 days": how long before departure a row went quiet. */
function gapBeforeDeparture(record: AssignmentLogRow): string | null {
  if (record.departure_time === null) return null;
  const hours = Math.round((record.departure_time - record.last_seen) / 3600);
  if (hours < 48) return `about ${hours} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

/** What our stored row says of one leg's aircraft and its Starlink. */
function flownAircraft(record: AssignmentLogRow, every: boolean): string[] {
  const had =
    record.starlink === 1
      ? `it was listed with Starlink at the time${record.starlink_unverified ? ", and we haven't verified it" : record.starlink_listed ? ", not confirmed" : ""}`
      : record.starlink === 0
        ? "it was not a Starlink aircraft at the time"
        : record.starlink_taken_back
          ? `we counted it as Starlink at the time on the community sheet's listing and its exit from the installation line, a count since taken back${record.starlink_taken_back_on ? ` on ${record.starlink_taken_back_on}` : ""}, so we can't say whether the flight had Starlink`
          : "we stored no Starlink status for it";
  if (flownConfirmed(record)) {
    return [`Last aircraft we saw assigned: ${record.tail_number}; ${had}.`];
  }
  const gap = gapBeforeDeparture(record);
  return [
    every
      ? "We could not confirm which aircraft flew it."
      : "We could not confirm which aircraft flew it, so we can't say whether it had Starlink.",
    `Last aircraft we saw assigned: ${record.tail_number}${gap ? `, ${gap} before departure` : ""}; ${had}. Another aircraft may have flown the flight.`,
  ];
}

/** Does "every plane has it" answer the flight: no record of ours settles a leg. */
const everyAnswers = (
  { every, cancelled }: Pick<FlownWatchInput, "every" | "cancelled">,
  legs: readonly AssignmentLogRow[]
): boolean => !!every && !cancelled && legs.every((r) => !flownConfirmed(r) || r.starlink === null);

export function flownDescription(input: FlownWatchInput): string[] {
  const { fn, history, canonicalHost, now, cancelled } = input;
  const legs = flownLegs(history);
  const every = everyAnswers(input, legs);
  const lines: string[] = [cancelled ? cancelled.message : "This flight's date has passed."];
  if (input.legNote) lines.push(input.legNote);
  if (every) lines.push(`Every aircraft that flies ${fn} has Starlink.`);
  if (!cancelled && legs.length === 0) {
    lines.push(
      every
        ? "We hold no record of which one flew it."
        : "We hold no record of the aircraft that flew it, so we can't say whether it had Starlink."
    );
  } else if (!cancelled) {
    const yes = legsAnswering(legs.map(flownLeg), true);
    if (yes && yes.others.length > 0) {
      const listed = legs.some(
        (r) => r.starlink === 1 && (r.starlink_unverified || r.starlink_listed)
      );
      lines.push(notWholeFlight(yes, now, listed ? "this" : "the yes"));
    }
    const several = legs.length > 1;
    const label = (r: AssignmentLogRow) => {
      const { origin, destination } = flownLeg(r);
      return several ? `${origin} → ${destination}: ` : "";
    };
    for (const record of legs) {
      const said = flownAircraft(record, every);
      lines.push(...(several ? [`${label(record)}${said.join(" ")}`] : said));
    }
    if (input.interim && !legs.every((r) => hasLeft(legRows(history, r.departure_airport), now))) {
      lines.push(
        "We haven't seen yet that it left, and a flight running late can still change planes."
      );
    }
    lines.push("", "Assignment history:");
    for (const record of legs) {
      for (const r of firstSightings(legRows(history, record.departure_airport))) {
        lines.push(
          `${label(record)}${r.tail_number} first seen assigned ${formatLocal(r.first_seen, record.departure_airport)}`
        );
      }
    }
  }
  if (input.interim) {
    // The oldest sighting among the planes named, as a live entry has it. No
    // later look is asked for: the flight was due to have left.
    const seenAt = Math.min(now, ...legs.map(lastSight));
    lines.push(
      "",
      asOfLine(seenAt, legs[0]?.departure_airport ?? null),
      watchPermalink(canonicalHost, fn, input.date, input.leg)
    );
  } else {
    lines.push(
      "",
      "This calendar is final and no longer changes; the subscription can be removed.",
      flownPermalink(canonicalHost, fn, input.leg)
    );
  }
  return lines;
}

/** The dated check page only says the date has passed; the undated one stays useful. */
function flownPermalink(canonicalHost: string, fn: string, leg: EntryLeg | undefined): string {
  return calendarLink(canonicalHost, `/check-flight/${fn}`, leg);
}

/**
 * The final calendar of a past flight: the same UID as the live feed, so a
 * calendar app updates the event it holds instead of adding a second one.
 */
export function buildFlownWatchIcs(input: FlownWatchInput): string {
  const { canonicalHost, fn, date, leg, now, cancelled } = input;
  const legs = flownLegs(input.history);
  const [record = null] = legs;
  const history = leg?.dayLog ?? input.history;
  const flew: Flew = (r) =>
    seenNearDeparture(r) && hasLeft(legRows(input.history, r.departure_airport), now);
  const summary = cancelled
    ? cancelledSummary(fn, cancelled.dep, cancelled.arr, cancelled.confirmed)
    : everyAnswers(input, legs)
      ? `Date passed: ${titled(fn, leg)} · Starlink ✅ on every aircraft that flies it`
      : legs.length > 1
        ? flownLegsSummary(fn, legs, flew)
        : flownSummary(fn, record, titled(fn, leg), flew);
  if (input.interim) {
    return renderCalendar({
      ...liveVersion(input, history),
      canonicalHost,
      fn,
      date,
      leg,
      now,
      depUnix: record?.departure_time ?? null,
      arrUnix: record?.arrival_time ?? null,
      summary: summary.replace(/^(Flown|Date passed): /, ""),
      description: flownDescription(input),
      url: watchPermalink(canonicalHost, fn, date, leg),
    });
  }
  return renderCalendar({
    canonicalHost,
    fn,
    date,
    leg,
    refresh: FLOWN_REFRESH,
    now,
    depUnix: cancelled?.depUnix ?? record?.departure_time ?? null,
    arrUnix: cancelled ? cancelled.arrUnix : (record?.arrival_time ?? null),
    // The moment the feed turned final (two UTC days after the date began):
    // stable across polls and later than any LAST-MODIFIED the live feed sent.
    // A shop-exit count taken back after that changes the event once more, so
    // it moves both on, and a calendar that held "Starlink ✅" takes the change.
    lastModified: Math.max(
      Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000) + 2 * 86400,
      input.cancellation?.changedAt ?? 0,
      // A flight held back for being late can have changed planes after that.
      ...history.map((h) => h.first_seen),
      ...legs.map(takenBackModified)
    ),
    sequence:
      FLOWN_SEQUENCE_BASE +
      // Counted leg by leg, so a calendar that holds an entry written from the
      // first leg alone takes the one that names them all.
      dayTailCount(history) +
      cancellationSequence(input.cancellation) +
      (legs.some((r) => r.starlink_taken_back) ? TAKEN_BACK_SEQUENCE : 0),
    summary,
    description: flownDescription(input),
    url: flownPermalink(canonicalHost, fn, leg),
  });
}
