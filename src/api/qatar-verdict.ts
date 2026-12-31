/**
 * Qatar Airways flight verdicts, in three tiers:
 *
 *  1. Inside Qatar's published window (DOH today-1..+6), the scheduled
 *     equipment code of live rows, classified at read time. A fitted type is a
 *     yes on the "installed" rung, never "verified": the code names a type, not
 *     an airframe, and Qatar can swap it.
 *  2. Beyond the window (or a date not fetched yet), a conservative
 *     probability: the Wilson 90% lower bound of the share of recent operating
 *     days this flight number flew a fully fitted type, season-aware.
 *  3. Otherwise an explicit no-data answer — never a guessed no.
 *
 * A fitted type some of whose aircraft are held back by name (the registry's
 * QATAR_HELD_BACK_TAILS) is never a yes: Qatar publishes the type, not the
 * airframe, so the answer is the share of that type we count as fitted.
 *
 * What we read stops counting once it is old (qatarReadStands): if the reader
 * stops, tier 1 empties within a day and a half, tier 2 is graded "low" and
 * says when we last read, and after its 28 days only tier 3 is left.
 *
 * Everything is served from the DB (qatar_schedule, qatar_equipment_history,
 * qatar_fetch_coverage) that the hourly ingester writes.
 */

import { knownClause } from "../airlines/aircraft-timing";
import { zeroPaddedVariants } from "../airlines/flight-number";
import {
  QATAR_787_INSTALLS,
  QATAR_A321_REPORT,
  qatarEquipment,
  qatarEquipmentCodeOfType,
  qatarHeldBackTails,
} from "../airlines/registry";
import { longDate } from "../components/ui/format";
import type { QatarHistoryRow, QatarScheduleRow } from "../database/database";
import type { ScopedReader } from "../database/reader";
import {
  COUNTERS,
  metrics,
  normalizeAirlineTag,
  normalizeEquipmentCodeTag,
} from "../observability";
import {
  type FlightDateWindow,
  airportLocalDate,
  iataSeasonIndex,
  iataSeasonKey,
  iataSeasonStart,
  localDayEndSec,
  matchesLocalDate,
} from "../utils/airport-tz";
import { warn } from "../utils/logger";
import { noStarlinkAirspaceSentence } from "../utils/no-starlink-airspace";
import {
  QATAR_AIRCRAFT_TIMING,
  QATAR_PUBLISHED_DAYS_FORWARD,
  type QatarClass,
  dohDateISO,
  qatarDaysOut,
  qatarEquipmentClass,
  qatarEquipmentName,
} from "./qatar-status";

export const QATAR_HISTORY_WINDOW_DAYS = 28;
// Swap-risk and season subsets need this many operating days to mean anything.
const MIN_SUBSET_DAYS = 7;
const MIN_PROBABILITY_DAYS = 4;
const SWAP_RISK_SHARE = 0.1;
const WILSON_Z_90 = 1.645;
// Qatar publishes through about the end of UTC day (fetch day + 6), so the
// +6 DOH date is only partly out: evening departures to Doha are missing.
// An empty fetch proves absence only up to +5, and only for a local day that
// ends inside the horizon of the fetch that recorded it.
const TRUSTED_ABSENCE_DAYS = QATAR_PUBLISHED_DAYS_FORWARD - 1;
const PUBLISH_HORIZON_DAYS = 6;
/** How long a read of Qatar's schedule stands for a flight still to come.
 * Every published date is read again within about nine hours, so an older read
 * is one the reader never got to repeat; Qatar changes aircraft in between. */
const QATAR_READ_STANDS_SEC = 36 * 3600;

/** Whether what was read at `readAt` still says what flies at `departure`: a
 * flight yet to leave needs a recent read, one that has left a read taken near
 * its departure. */
export function qatarReadStands(readAt: number, departure: number, nowSec: number): boolean {
  return readAt >= Math.min(nowSec, departure) - QATAR_READ_STANDS_SEC;
}

/**
 * Flights reported to get Qatar's new A321neo, and from which day. Past
 * days can't show a change of aircraft that hasn't flown, and Qatar publishes
 * the type only about six days ahead, so until then a number that flew A320s
 * for weeks read "0%, high confidence" on a date its aircraft is due to change.
 * Kept by flight number, as the sources name them: the other flights on these
 * routes have no reported change and keep their odds. A row stops counting by
 * itself once a whole history window has passed since its day, because every
 * past day read then is from after the change. Left out: QR185/186, due to fly
 * it on January 4 alone, and QR1054/1055 to Abu Dhabi, a route we don't read.
 */
const REPORTED_A321_FLIGHTS: ReadonlyArray<{
  flights: readonly string[];
  from: string;
  by: string;
}> = [
  // https://simpleflying.com/qatar-airways-adds-1st-ever-airbus-a321lr-routes/
  { flights: ["QR189", "QR190"], from: "2027-01-05", by: "Simple Flying, November 23, 2026" },
  // https://terminair.com/story/236657-qatar-airways-receives-its-first-airbus-a321neo
  { flights: ["QR93", "QR94"], from: "2027-02-17", by: "Terminair, December 16, 2026" },
];

export interface QatarLeg {
  flight_number: string;
  departure_airport: string | null;
  arrival_airport: string | null;
  departure_time: number;
  arrival_time: number | null;
  equipment_code: string | null;
  flight_status: string | null;
  klass: QatarClass;
}

/** "partly": a fitted type with aircraft held back by name — odds, not a yes. */
export type QatarScheduleClass = QatarClass | "partly" | "mixed" | "cancelled";

/** A fitted type some of whose aircraft are not confirmed fitted. */
export interface QatarTypeShare {
  equipment_code: string;
  /** Held-back aircraft of this type on the roster. */
  held: number;
  /** What sets them apart ("second-hand", "leased"). */
  group: string;
  /** Roster aircraft of this type; null when the roster holds none, and then
   * there is no share to quote. */
  total: number | null;
  share: number | null;
}

export type QatarFittedShares = ReadonlyMap<string, QatarTypeShare>;

const NO_SHARES: QatarFittedShares = new Map();

/**
 * The fitted share of each scheduled type that has held-back aircraft, from
 * the roster. A type with none on the roster any more (returned to a lessor)
 * drops out and answers by type again; an empty roster keeps the entry with
 * no share, so a fresh database never says yes for such a type.
 */
export function qatarFittedShares(
  roster: ReadonlyArray<{ tail_number: string; aircraft_type: string | null }>
): QatarFittedShares {
  const totals = new Map<string, number>();
  const onRoster = new Set<string>();
  for (const r of roster) {
    const code = qatarEquipmentCodeOfType(r.aircraft_type);
    if (code) totals.set(code, (totals.get(code) ?? 0) + 1);
    onRoster.add(r.tail_number.toUpperCase());
  }
  const out = new Map<string, QatarTypeShare>();
  for (const [tail, h] of qatarHeldBackTails()) {
    const total = totals.get(h.equipment) ?? 0;
    if (total > 0 && !onRoster.has(tail)) continue;
    const e = out.get(h.equipment) ?? {
      equipment_code: h.equipment,
      held: 0,
      group: h.group,
      total: total > 0 ? total : null,
      share: null,
    };
    e.held++;
    e.share = e.total !== null && e.total > e.held ? (e.total - e.held) / e.total : null;
    out.set(h.equipment, e);
  }
  return out;
}

/** "Airbus A350-900" → "A350-900": how the sentences below name a type. */
export const qatarShortTypeName = (name: string) => name.replace(/^(Boeing|Airbus) /, "");

const shortType = (code: string) => qatarShortTypeName(qatarEquipmentName(code));

/** "48 of Qatar's 57 777-300ERs count as fitted with Starlink; 9 second-hand aircraft aren't confirmed." */
export function qatarShareSentence(t: QatarTypeShare): string {
  const type = `${shortType(t.equipment_code)}s`;
  const lead =
    t.total !== null && t.share !== null
      ? `${t.total - t.held} of Qatar's ${t.total} ${type} count as fitted with Starlink`
      : `Most of Qatar's ${type} count as fitted with Starlink`;
  return `${lead}; ${t.held} ${t.group} aircraft aren't confirmed.`;
}

export interface QatarMixEntry {
  equipment_code: string | null;
  aircraft_type: string;
  class: QatarClass;
  count: number;
}

export type QatarGrade = "high" | "medium" | "low";

export type QatarVerdict =
  | {
      kind: "qatar";
      window: FlightDateWindow;
      normalized: string;
      hasStarlink: boolean | null;
      qclass: QatarScheduleClass;
      reason: string;
      rows: QatarLeg[];
      /** "partly" only: the scheduled type's fitted share, when the roster gives one. */
      probability?: number;
    }
  | {
      kind: "qatar_no_data";
      window: FlightDateWindow;
      normalized: string;
      daysOut: number;
      /** past: nothing on record; not_tracked: never seen on a curated route;
       * not_scheduled: its routes were fetched for the date and it isn't there;
       * not_observed: no usable history beyond the window; all_cancelled: every
       * recent operating day was cancelled; not_on_leg: it flies that date,
       * just not the requested leg. */
      reason:
        | "past"
        | "not_tracked"
        | "not_scheduled"
        | "not_observed"
        | "all_cancelled"
        | "not_on_leg";
      /** not_on_leg: the leg asked for ("LHR→DOH", "from LHR") and what it flies. */
      asked?: string;
      flies?: string;
      /** Set when our last read of the schedule is too old to answer from. */
      lastReadSec?: number;
    }
  | {
      kind: "qatar_history";
      window: FlightDateWindow;
      normalized: string;
      daysOut: number;
      basis: "history" | "schedule";
      nDays: number;
      nFlown: number;
      nScheduled: number;
      yesDays: number;
      rollingDays: number;
      noDays: number;
      unknownDays: number;
      probability: number | null;
      grade: QatarGrade;
      mix: QatarMixEntry[];
      season: { query: string | null; used: string; shifted: boolean; tooFar: boolean };
      mostlyRolling: boolean;
      partly?: QatarTypeShare[];
      undecided: boolean;
      /** The A321neo is reported to fly this number by the asked
       * date, so its past days give no odds. */
      reportedChange?: { from: string; by: string };
      swapRisk?: boolean;
      /** swapRisk: flown days first published on a fitted type, and how many
       * of those Qatar moved off one before departure. */
      swapObserved?: number;
      swapDays?: number;
      notFetched?: boolean;
      /** Fetched, but Qatar hadn't published the whole date yet. */
      partlyPublished?: boolean;
      /** Set when our last read of the schedule is too old to answer from. */
      lastReadSec?: number;
      scheduledRow?: QatarLeg;
    };

/** "QR1", "QR001" and pinned "1" all name the same flight: Qatar's feeds pad
 * numbers at their own widths. */
export function qatarFlightVariants(normalized: string): string[] {
  return zeroPaddedVariants([normalized]);
}

export function addDaysISO(dateISO: string, days: number): string {
  return new Date(Date.parse(`${dateISO}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/** Wilson score interval lower bound — a small all-yes sample stays well
 * under 1, so a handful of observations can't clear the badge threshold. */
export function wilsonLowerBound(successes: number, n: number, z = WILSON_Z_90): number {
  if (n <= 0) return 0;
  const p = Math.min(Math.max(successes / n, 0), 1);
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return Math.min(1, Math.max(0, (centre - margin) / (1 + z2 / n)));
}

const CLASS_RANK: Record<QatarClass, number> = { yes: 0, rolling: 1, no: 2, unknown: 3 };
const FLOWN_STATUSES = new Set(["ARRIVED", "DEPARTED", "LANDED", "ENRT", "AIRBORNE", "DIVERTED"]);

function isCancelled(status: string | null): boolean {
  return (status ?? "").toUpperCase() === "CANCELLED";
}

type HistoryInput = Pick<
  QatarHistoryRow,
  | "departure_airport"
  | "arrival_airport"
  | "departure_time"
  | "service_date"
  | "equipment_code"
  | "flight_status"
>;

interface Chain<T extends HistoryInput = HistoryInput> {
  legs: T[];
  klass: QatarClass;
  serviceDate: string;
  flown: boolean;
}

/**
 * One chain per operating day: a leg continues the previous chain when it
 * departs where that chain's last leg arrived, within 24h (QR914 DOH-ADL-AKL is
 * one day, not two). The chain takes its worst leg's class — the legs share an
 * airframe, so they normally agree, and a disagreement must not count as yes.
 */
export function qatarOperatingDays<T extends HistoryInput>(rows: readonly T[]): Chain<T>[] {
  const sorted = [...rows].sort((a, b) => a.departure_time - b.departure_time);
  const chains: Chain<T>[] = [];
  for (const leg of sorted) {
    let joined: Chain<T> | null = null;
    for (let i = chains.length - 1; i >= 0; i--) {
      const c = chains[i];
      if (leg.departure_time - c.legs[0].departure_time > 3 * 86400) break;
      const last = c.legs[c.legs.length - 1];
      const gap = leg.departure_time - last.departure_time;
      if (last.arrival_airport === leg.departure_airport && gap > 0 && gap < 86400) {
        joined = c;
        break;
      }
    }
    const klass = qatarEquipmentClass(leg.equipment_code);
    const flown = FLOWN_STATUSES.has((leg.flight_status ?? "").toUpperCase());
    if (joined) {
      joined.legs.push(leg);
      if (CLASS_RANK[klass] > CLASS_RANK[joined.klass]) joined.klass = klass;
      joined.flown ||= flown;
    } else {
      chains.push({ legs: [leg], klass, serviceDate: leg.service_date, flown });
    }
  }
  return chains;
}

export interface QatarHistoryStats {
  nDays: number;
  nFlown: number;
  nScheduled: number;
  yesDays: number;
  rollingDays: number;
  noDays: number;
  unknownDays: number;
  probability: number | null;
  grade: QatarGrade;
  mix: QatarMixEntry[];
  season: { query: string | null; used: string; shifted: boolean; tooFar: boolean };
  /** 787-9 (not confirmed finished) is the most common type: a maybe, so no
   * yes-share floor is reported. */
  mostlyRolling: boolean;
  /** Too many days on a type we can call neither way: counting them as a no
   * would turn "not known" into "unlikely", so no floor is reported. */
  undecided: boolean;
  /** Fitted types among the yes days that have held-back aircraft; the
   * probability is already scaled by their fitted share. Absent when none. */
  partly?: QatarTypeShare[];
}

const GRADE_DOWN: Record<QatarGrade, QatarGrade> = { high: "medium", medium: "low", low: "low" };

/**
 * Probability that `queryDate` flies a fully fitted type, from observed
 * operating days. Airlines re-plan equipment per IATA season, so the query's
 * own season is used alone once it has enough days; borrowing another
 * season's days inside today's season costs a grade; a date in the next
 * season is graded "low"; two or more seasons out is not observable.
 */
export function qatarHistoryStats(
  rows: readonly HistoryInput[],
  queryDate: string,
  todayDate: string,
  shares: QatarFittedShares = NO_SHARES
): QatarHistoryStats {
  const all = qatarOperatingDays(rows.filter((r) => !isCancelled(r.flight_status)));
  const qs = iataSeasonKey(queryDate);
  const ts = iataSeasonKey(todayDate);
  const inSeason = qs ? all.filter((c) => iataSeasonKey(c.serviceDate) === qs) : [];
  const ahead = qs && ts ? iataSeasonIndex(qs) - iataSeasonIndex(ts) : 0;

  let used = all;
  const season = { query: qs, used: "mixed", shifted: false, tooFar: false };
  if (qs && inSeason.length >= MIN_SUBSET_DAYS) {
    used = inSeason;
    season.used = qs;
  } else if (ahead === 1) {
    season.shifted = true;
  } else if (ahead >= 2) {
    season.tooFar = true;
  }

  const count = (k: QatarClass) => used.filter((c) => c.klass === k).length;
  const nDays = used.length;
  const yesDays = count("yes");
  const rollingDays = count("rolling");
  const noDays = count("no");
  const unknownDays = count("unknown");
  const nFlown = used.filter((c) => c.flown).length;

  // One entry per operating day, named by the leg that set the day's class,
  // so the counts add up to nDays.
  const mixMap = new Map<string, QatarMixEntry>();
  for (const c of used) {
    const leg = c.legs.find((l) => qatarEquipmentClass(l.equipment_code) === c.klass) ?? c.legs[0];
    const code = leg.equipment_code;
    const e = mixMap.get(code ?? "");
    if (e) e.count++;
    else {
      mixMap.set(code ?? "", {
        equipment_code: code,
        aircraft_type: qatarEquipmentName(code),
        class: qatarEquipmentClass(code),
        count: 1,
      });
    }
  }

  let grade: QatarGrade = nDays >= 14 ? "high" : nDays >= MIN_SUBSET_DAYS ? "medium" : "low";
  const borrowsOtherSeasons =
    used === all && qs !== null && all.some((c) => iataSeasonKey(c.serviceDate) !== qs);
  // A date in the season after today's rests wholly on another season's
  // plan, and history is kept 60 days, so nothing past the first weeks of a
  // new season can ever be checked against what flew. "low" keeps the number
  // in the answer and off every badge, up to a year out.
  if (season.shifted) grade = "low";
  else if (borrowsOtherSeasons) grade = GRADE_DOWN[grade];

  const mostlyRolling =
    rollingDays > 0 && rollingDays >= yesDays && rollingDays >= noDays + unknownDays;

  const undecided = unknownDays >= yesDays && unknownDays > nDays * SWAP_RISK_SHARE;

  // A yes day on a partly fitted type is a yes only for its fitted share. The
  // Wilson bound covers which type flies; the share is a known proportion of
  // that type, so it scales the bound rather than entering the sample.
  const partly = new Map<string, QatarTypeShare>();
  let fittedDays = 0;
  for (const c of used) {
    if (c.klass !== "yes") continue;
    let dayShare = 1;
    for (const l of c.legs) {
      const t = shares.get((l.equipment_code ?? "").toUpperCase());
      if (!t) continue;
      partly.set(t.equipment_code, t);
      dayShare = Math.min(dayShare, t.share ?? 1);
    }
    fittedDays += dayShare;
  }
  const fittedShare = yesDays > 0 ? fittedDays / yesDays : 1;

  return {
    nDays,
    nFlown,
    nScheduled: nDays - nFlown,
    yesDays,
    rollingDays,
    noDays,
    unknownDays,
    probability:
      !season.tooFar && !mostlyRolling && !undecided && nDays >= MIN_PROBABILITY_DAYS
        ? wilsonLowerBound(yesDays, nDays) * fittedShare
        : null,
    grade,
    mix: [...mixMap.values()].sort((a, b) => b.count - a.count),
    season,
    mostlyRolling,
    undecided,
    ...(partly.size > 0 ? { partly: [...partly.values()] } : {}),
  };
}

type SwapInput = HistoryInput &
  Pick<QatarHistoryRow, "first_equipment_code" | "first_seen_lead_sec">;

/**
 * Real swaps, not rotation: of the flown operating days Qatar first published
 * on a fitted type at least `minLeadDays` out, how many flew something else.
 * A number that alternates types by weekday is planned, and each date's own
 * published type already says which one it gets.
 */
export function qatarSwapStats(
  rows: readonly SwapInput[],
  nowSec: number,
  minLeadDays = 2
): { observed: number; swapped: number } {
  let observed = 0;
  let swapped = 0;
  const flown = qatarOperatingDays(rows.filter((r) => !isCancelled(r.flight_status))).filter(
    (c) => c.legs[0].departure_time < nowSec
  );
  for (const c of flown) {
    const publishedFitted = c.legs.every(
      (l) =>
        l.first_seen_lead_sec >= minLeadDays * 86400 &&
        qatarEquipmentClass(l.first_equipment_code ?? l.equipment_code) === "yes"
    );
    if (!publishedFitted) continue;
    observed++;
    if (c.klass !== "yes") swapped++;
  }
  return { observed, swapped };
}

/** The swap count of a number that Qatar moves off a fitted type too often for
 * its published type to be a yes, else null. */
function qatarSwapRisk(rows: readonly SwapInput[], nowSec: number) {
  const swaps = qatarSwapStats(rows, nowSec);
  return swaps.observed >= MIN_SUBSET_DAYS && swaps.swapped / swaps.observed > SWAP_RISK_SHARE
    ? swaps
    : null;
}

/** From this many days out such a number gets odds, where others get a yes. */
const SWAP_RISK_DAYS_OUT = 2;

/** The rows a number's swap risk and recent types are read from. */
const recentHistory = (reader: ScopedReader, variants: readonly string[], today: string) =>
  reader.getQatarEquipmentHistory(
    variants,
    addDaysISO(today, -QATAR_HISTORY_WINDOW_DAYS),
    addDaysISO(today, QATAR_PUBLISHED_DAYS_FORWARD)
  );

/** "777-300ER ×6, A350-1000 ×4, 787-9 ×2" */
export function qatarMixSentence(mix: readonly QatarMixEntry[]): string {
  return mix.map((m) => `${qatarShortTypeName(m.aircraft_type)} ×${m.count}`).join(", ");
}

// Unknown codes are the one class a stale registry can produce silently.
const warnedCodes = new Set<string>();
function noteUnknownCode(code: string | null): void {
  metrics.increment(COUNTERS.QATAR_UNKNOWN_EQUIPMENT, {
    airline: normalizeAirlineTag("QR"),
    code: normalizeEquipmentCodeTag(code),
  });
  const key = code ?? "";
  if (warnedCodes.has(key)) return;
  warnedCodes.add(key);
  warn(`unrecognised Qatar equipment code ${JSON.stringify(code)} — add it to QATAR_EQUIPMENT`);
}

function toLeg(r: QatarHistoryRow | QatarScheduleRow): QatarLeg | null {
  if (r.departure_time === null) return null;
  return {
    flight_number: r.flight_number,
    departure_airport: r.departure_airport,
    arrival_airport: r.arrival_airport,
    departure_time: r.departure_time,
    arrival_time: r.arrival_time,
    equipment_code: r.equipment_code,
    flight_status: r.flight_status,
    klass: qatarEquipmentClass(r.equipment_code),
  };
}

const legKey = (r: { departure_airport: string | null; departure_time: number | null }) =>
  `${r.departure_airport ?? ""}|${r.departure_time}`;

/** Live legs of the operating day(s) that START on the queried local date:
 * history ∪ schedule, history preferred (it knows staleness; schedule's
 * UNIQUE(fn, date) keeps one leg of a through-flight), and a schedule row
 * whose history twin went stale is a phantom too. A through-flight's later
 * leg that departs on the date but belongs to the previous day's rotation is
 * dropped: it answers a different departure. */
function liveLegs(
  reader: ScopedReader,
  variants: string[],
  date: string,
  window: FlightDateWindow,
  nowSec: number
): QatarLeg[] {
  const onDate = (r: { departure_airport: string | null; departure_time: number }) =>
    matchesLocalDate(date, r.departure_airport ?? "", r.departure_time, window.start, window.end);
  const from = window.queryStart - 86400;
  const to = window.queryEnd + 86400;

  const byKey = new Map<string, QatarLeg>();
  const readAt = new Map<QatarLeg, number>();
  const stale = new Set<string>();
  const keep = (key: string, leg: QatarLeg | null, at: number) => {
    if (!leg) return;
    byKey.set(key, leg);
    readAt.set(leg, at);
  };
  for (const h of reader.getQatarEquipmentHistoryByWindow(variants, from, to)) {
    if (h.stale_at !== null) stale.add(legKey(h));
    else keep(legKey(h), toLeg(h), h.last_seen_at);
  }
  for (const s of reader.getQatarScheduleByFlight(variants, from, to)) {
    const k = legKey(s);
    if (stale.has(k)) continue;
    // History is preferred unless its read is too old and this one is newer.
    const had = readAt.get(byKey.get(k) as QatarLeg) ?? 0;
    if (had >= s.last_updated || qatarReadStands(had, s.departure_time ?? nowSec, nowSec)) continue;
    keep(k, toLeg(s), s.last_updated);
  }

  const legs = [...byKey.values()].sort((a, b) => a.departure_time - b.departure_time);
  const out: QatarLeg[] = [];
  let chain: QatarLeg[] = [];
  const flush = () => {
    // The day's legs share an aircraft, so they age as one, from its first
    // departure: one leg left standing would read as "doesn't fly the other".
    const stands = (leg: QatarLeg) =>
      qatarReadStands(readAt.get(leg) ?? 0, chain[0].departure_time, nowSec);
    if (chain.length > 0 && onDate(chain[0]) && chain.every(stands)) out.push(...chain);
    chain = [];
  };
  for (const leg of legs) {
    const last = chain[chain.length - 1];
    const gap = last ? leg.departure_time - last.departure_time : 0;
    if (!last || last.arrival_airport !== leg.departure_airport || gap <= 0 || gap >= 86400) {
      flush();
    }
    chain.push(leg);
  }
  flush();
  return out;
}

export function qatarLiveLegs(
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  nowSec: number
): QatarLeg[] {
  return liveLegs(reader, qatarFlightVariants(normalized), date, window, nowSec);
}

/**
 * Live legs that leave their own airport on the queried local date, whichever
 * rotation they belong to: QR914's ADL→AKL on the 23rd is the 22nd's Doha
 * departure, so an origin-scoped ask must look one rotation back.
 */
export function qatarLegsDepartingOn(
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  prevWindow: FlightDateWindow,
  nowSec: number
): QatarLeg[] {
  const variants = qatarFlightVariants(normalized);
  const byKey = new Map<string, QatarLeg>();
  for (const l of liveLegs(reader, variants, addDaysISO(date, -1), prevWindow, nowSec)) {
    byKey.set(legKey(l), l);
  }
  for (const l of liveLegs(reader, variants, date, window, nowSec)) byKey.set(legKey(l), l);
  return [...byKey.values()]
    .filter((l) =>
      matchesLocalDate(date, l.departure_airport ?? "", l.departure_time, window.start, window.end)
    )
    .sort((a, b) => a.departure_time - b.departure_time);
}

/** A leg the flight number doesn't fly on a date it does operate. */
export function qatarNotOnLeg(
  normalized: string,
  date: string,
  window: FlightDateWindow,
  nowSec: number,
  asked: string,
  rows: readonly QatarLeg[]
): Extract<QatarVerdict, { kind: "qatar_no_data" }> {
  return {
    kind: "qatar_no_data",
    window,
    normalized,
    daysOut: qatarDaysOut(date, nowSec),
    reason: "not_on_leg",
    asked,
    flies: routeText(rows),
  };
}

/** "its 777 fleet", "its 777 and A350 fleets" — the families of fitted rows. */
function fleetPhrase(rows: readonly QatarLeg[]): string {
  const fleets = [
    ...new Set(
      rows.map((r) => (qatarEquipment(r.equipment_code)?.family ?? "").replace(/^B(?=7)/, ""))
    ),
  ];
  const list =
    fleets.length === 1
      ? fleets[0]
      : `${fleets.slice(0, -1).join(", ")} and ${fleets[fleets.length - 1]}`;
  return `its ${list} ${fleets.length === 1 ? "fleet" : "fleets"}`;
}

/** "DOH→ADL→AKL" for a through-flight, "DOH→LHR" for one leg. */
function routeText(rows: readonly QatarLeg[]): string {
  const paths: string[][] = [];
  for (const r of rows) {
    const dep = r.departure_airport ?? "?";
    const arr = r.arrival_airport ?? "?";
    const cur = paths[paths.length - 1];
    if (cur && cur[cur.length - 1] === dep) cur.push(arr);
    else paths.push([dep, arr]);
  }
  return paths.map((p) => p.join("→")).join(", ");
}

function typesText(rows: readonly QatarLeg[]): string {
  return [...new Set(rows.map((r) => qatarEquipmentName(r.equipment_code)))].join(", ");
}

/** Qatar's programme by type, closing every answer with no aircraft to name. */
export const QATAR_FAMILY_SENTENCE = `Qatar reports its 777, A350 and 787-8 fleets fitted; its 787-9s aren't all confirmed; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program.`;

export const QATAR_LOOKUP_LLMS_LINE =
  "/api/check-any-flight and MCP check_flight answer flight numbers on selected Qatar routes by Qatar's published aircraft type (~6 days out), then by the last 28 days of observed types. No tail-level check.";

/** What a 787-9 answer says of the type (registry.ts, beside the phase table). */
export const QATAR_ROLLING_NOTE = `Qatar's 787-9 Starlink ${QATAR_787_INSTALLS}; this aircraft may or may not be equipped.`;

/** Said under a flight's past days when some, not most, were 787-9s. */
export const QATAR_SOME_ROLLING_NOTE = `787-9 ${QATAR_787_INSTALLS}.`;

const isA321 = (code: string | null) => qatarEquipment(code)?.family === "A321";

/** What an A321neo answer says: the report as a report, and no yes or no. */
export const QATAR_A321_NOTE = `Qatar's new A321neo (A321LR) isn't confirmed: ${QATAR_A321_REPORT}.`;

/** The A321neo's part of the assistant's route line, as for the 787-9 below. */
export function qatarA321RouteWords(codes: ReadonlyArray<string | null>): {
  count: string;
  sentence: string;
} {
  const n = codes.filter(isA321).length;
  return n > 0
    ? { count: `, ${n} more on the A321neo`, sentence: ` ${QATAR_A321_NOTE}` }
    : { count: "", sentence: "" };
}

/** The reported change that covers this flight on this date, if any. */
function reportedA321Change(
  normalized: string,
  date: string,
  today: string
): { from: string; by: string } | null {
  return (
    REPORTED_A321_FLIGHTS.find(
      (c) =>
        date >= c.from &&
        today < addDaysISO(c.from, QATAR_HISTORY_WINDOW_DAYS) &&
        c.flights.some((f) => qatarFlightVariants(f).includes(normalized))
    ) ?? null
  );
}

/** Longest list of flight numbers one group of the route line spells out. */
const ROUTE_NUMBERS_SHOWN = 10;

const typeNames = (codes: ReadonlyArray<string | null>): string =>
  [...new Set(codes.map((c) => (c && qatarEquipment(c) ? shortType(c) : "unknown type")))].join(
    " or "
  );

/** "787-9", or "787-9 on 2 of 6 departures" where the number's others differ. */
const numberTypes = (codes: ReadonlyArray<string | null>, total: number): string =>
  `${typeNames(codes)}${codes.length < total ? ` on ${codes.length} of ${total} departures` : ""}`;

type RouteRow = Pick<
  QatarScheduleRow,
  "flight_number" | "equipment_code" | "departure_airport" | "departure_time"
>;

/** Numbers of `rows` that check_flight answers with odds for Qatar's habit of
 * changing their aircraft, and how often it did. */
export function qatarOftenSwapped(
  reader: ScopedReader,
  rows: readonly RouteRow[],
  nowSec: number
): ReadonlyMap<string, { observed: number; swapped: number }> {
  const today = dohDateISO(nowSec);
  const daysOut = (r: RouteRow) => {
    const at = r.departure_time ?? nowSec;
    const local = r.departure_airport && airportLocalDate(r.departure_airport, at);
    return qatarDaysOut(local || dohDateISO(at), nowSec);
  };
  const asked = new Set(
    rows
      .filter(
        (r) => qatarEquipmentClass(r.equipment_code) === "yes" && daysOut(r) >= SWAP_RISK_DAYS_OUT
      )
      .map((r) => r.flight_number)
  );
  return new Map(
    [...asked].flatMap((number) => {
      const risk = qatarSwapRisk(recentHistory(reader, qatarFlightVariants(number), today), nowSec);
      return risk ? [[number, risk] as const] : [];
    })
  );
}

/**
 * The flight numbers of the assistant's route line, grouped by what each one's
 * own departures are scheduled on. Never one list behind the Starlink tally:
 * assistants passed every number in it on as a Starlink flight, an A380's too.
 * A fitted type with aircraft held back is named with its share, and a number
 * whose aircraft Qatar often changes with how often, since check_flight gives
 * odds for both and no yes.
 */
export function qatarRouteNumberWords(
  rows: readonly RouteRow[],
  shares: QatarFittedShares,
  oftenSwapped: ReturnType<typeof qatarOftenSwapped>
): string {
  const codesByNumber = new Map<string, Array<string | null>>();
  for (const r of rows) {
    const codes = codesByNumber.get(r.flight_number);
    if (codes) codes.push(r.equipment_code);
    else codesByNumber.set(r.flight_number, [r.equipment_code]);
  }
  const shareOf = (code: string | null) => shares.get((code ?? "").toUpperCase());
  const partlyFitted = new Set(rows.flatMap((r) => shareOf(r.equipment_code) ?? []));
  const fitted: string[] = [];
  const someDays: string[] = [];
  const swapped: string[] = [];
  const unconfirmed: string[] = [];
  const without: string[] = [];
  for (const [number, codes] of codesByNumber) {
    const yes = codes.filter((c) => qatarEquipmentClass(c) === "yes");
    const no = codes.filter((c) => qatarEquipmentClass(c) === "no");
    const open = codes.filter((c) => !yes.includes(c) && !no.includes(c));
    // What its other days fly: a day on a 787-9 is a maybe, on an A380 a no.
    const others = [
      ...(open.length > 0 ? [`${typeNames(open)}, not confirmed, on ${open.length}`] : []),
      ...(no.length > 0 ? [`${typeNames(no)}, without Starlink, on ${no.length}`] : []),
    ];
    const swaps = oftenSwapped.get(number);
    if (yes.length === 0) {
      if (open.length > 0) unconfirmed.push(`${number} (${numberTypes(open, codes.length)})`);
      else without.push(`${number} (${numberTypes(codes, codes.length)})`);
    } else if (swaps) {
      const changed = `changed on ${swaps.swapped} of its last ${swaps.observed} flown days`;
      swapped.push(
        `${number} (${[numberTypes(yes, codes.length), ...others, changed].join("; ")})`
      );
    } else if (others.length > 0) {
      someDays.push(`${number} (${[numberTypes(yes, codes.length), ...others].join("; ")})`);
    } else {
      const partly = codes.filter((c) => shareOf(c));
      fitted.push(partly.length > 0 ? `${number} (${numberTypes(partly, codes.length)})` : number);
    }
  }
  const group = (lead: string, numbers: string[]) => {
    if (numbers.length === 0) return "";
    const more = numbers.length - ROUTE_NUMBERS_SHOWN;
    return ` ${lead}: ${numbers.slice(0, ROUTE_NUMBERS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  };
  return [
    group("Flights on a fitted type", fitted),
    group("On a fitted type only some days", someDays),
    group("Scheduled on a fitted type that Qatar often changes before departure", swapped),
    group("Not confirmed", unconfirmed),
    group("Without Starlink", without),
    ...[...partlyFitted].map((t) => ` ${qatarShareSentence(t)}`),
  ].join("");
}

/** A route's departures on the 787-9, for the assistant's route line: `count`
 * closes the tally and `sentence` follows the line's flight numbers, where its
 * commas can't be read into the list. */
export function qatarRollingRouteWords(rolling: number): { count: string; sentence: string } {
  if (rolling <= 0) return { count: "", sentence: "" };
  return {
    count: `, ${rolling} more on the 787-9`,
    sentence: ` Qatar's 787-9 Starlink ${QATAR_787_INSTALLS}.`,
  };
}

function scheduleAnswer(
  rows: QatarLeg[],
  normalized: string,
  date: string,
  window: FlightDateWindow,
  shares: QatarFittedShares
): Extract<QatarVerdict, { kind: "qatar" }> {
  const base = { kind: "qatar" as const, window, normalized, rows };
  const active = rows.filter((r) => !isCancelled(r.flight_status));
  if (active.length === 0) {
    return {
      ...base,
      hasStarlink: null,
      qclass: "cancelled",
      reason: `Qatar lists ${normalized} on ${date} as cancelled.`,
    };
  }
  const classes = new Set(active.map((r) => r.klass));
  const types = typesText(active);
  const airspace = noStarlinkAirspaceSentence(
    active.flatMap((r) => [r.departure_airport, r.arrival_airport])
  );
  const withAirspace = (reason: string) => (airspace ? `${reason} ${airspace}` : reason);
  if (classes.has("unknown")) {
    const unknown = active.filter((r) => r.klass === "unknown");
    const codes = [
      ...new Set(unknown.map((r) => r.equipment_code).filter((c) => !qatarEquipment(c))),
    ];
    if (codes.length === 0) {
      return {
        ...base,
        hasStarlink: null,
        qclass: "unknown",
        reason: withAirspace(
          `Scheduled ${types} ${routeText(active)}. ${QATAR_A321_NOTE} This aircraft may or may not be equipped.`
        ),
      };
    }
    for (const c of codes) noteUnknownCode(c);
    return {
      ...base,
      hasStarlink: null,
      qclass: "unknown",
      reason: `Scheduled aircraft code ${codes.map((c) => c ?? "(none)").join(", ")} isn't one we recognise, so we can't say whether it has Starlink.`,
    };
  }
  if (classes.size === 1 && classes.has("yes")) {
    const partly = [
      ...new Map(
        active.flatMap((r) => {
          const t = shares.get((r.equipment_code ?? "").toUpperCase());
          return t ? [[t.equipment_code, t] as const] : [];
        })
      ).values(),
    ];
    if (partly.length > 0) {
      // The legs share an airframe, so the weakest type's share is the answer's.
      const share = partly.some((t) => t.share === null)
        ? null
        : Math.min(...partly.map((t) => t.share as number));
      return {
        ...base,
        hasStarlink: null,
        qclass: "partly",
        ...(share !== null ? { probability: share } : {}),
        reason: withAirspace(
          `Scheduled ${types} ${routeText(active)}. ${partly.map(qatarShareSentence).join(" ")} Qatar doesn't publish which aircraft flies, and can change the aircraft before departure.`
        ),
      };
    }
    return {
      ...base,
      hasStarlink: true,
      qclass: "yes",
      reason: withAirspace(
        `Scheduled ${types} ${routeText(active)}. Qatar reports ${fleetPhrase(active)} fully fitted with Starlink. Qatar can change the aircraft before departure.`
      ),
    };
  }
  if (classes.size === 1 && classes.has("no")) {
    return {
      ...base,
      hasStarlink: false,
      qclass: "no",
      reason: `Scheduled ${types} — not part of Qatar's Starlink program.`,
    };
  }
  if (classes.has("rolling") && !classes.has("no")) {
    return {
      ...base,
      hasStarlink: null,
      qclass: "rolling",
      reason: withAirspace(`Scheduled ${types} ${routeText(active)}. ${QATAR_ROLLING_NOTE}`),
    };
  }
  return {
    ...base,
    hasStarlink: null,
    qclass: "mixed",
    reason: `Mixed equipment scheduled (${types}) — outcome depends on which aircraft operates.`,
  };
}

export function resolveQatarVerdict(
  reader: ScopedReader,
  normalized: string,
  date: string,
  window: FlightDateWindow,
  nowSec: number,
  /** The live legs to answer from; a leg-scoped caller passes its selection. */
  liveRows?: QatarLeg[]
): QatarVerdict {
  const variants = qatarFlightVariants(normalized);
  const daysOut = qatarDaysOut(date, nowSec);
  const today = dohDateISO(nowSec);
  // Only looked up where the live legs didn't answer.
  const staleRead = () => {
    const lastReadSec = reader.getQatarLastRead();
    return lastReadSec !== null && nowSec - lastReadSec > QATAR_READ_STANDS_SEC
      ? { lastReadSec }
      : {};
  };
  const noData = (reason: Extract<QatarVerdict, { kind: "qatar_no_data" }>["reason"]) =>
    ({ kind: "qatar_no_data", window, normalized, daysOut, reason, ...staleRead() }) as const;

  let recentRows: QatarHistoryRow[] | null = null;
  const recent = () => {
    recentRows ??= recentHistory(reader, variants, today);
    return recentRows;
  };
  let shareMap: QatarFittedShares | null = null;
  const shares = () => {
    shareMap ??= qatarFittedShares(reader.getFleetRoster());
    return shareMap;
  };
  const history = () => qatarHistoryStats(recent(), date, today, shares());

  const rows = liveRows ?? liveLegs(reader, variants, date, window, nowSec);
  if (rows.length > 0) {
    const answer = scheduleAnswer(rows, normalized, date, window, shares());
    // Two or more days out, a fitted type on a number Qatar often swaps after
    // publishing is a probability, not a yes: 77W→388 and 788→789 swaps happen.
    if ((answer.qclass === "yes" || answer.qclass === "partly") && daysOut >= SWAP_RISK_DAYS_OUT) {
      const swaps = qatarSwapRisk(recent(), nowSec);
      if (swaps) {
        return {
          kind: "qatar_history",
          window,
          normalized,
          daysOut,
          basis: "schedule",
          ...history(),
          // The scheduled type's own fitted share scales the stay-put odds.
          probability:
            wilsonLowerBound(swaps.observed - swaps.swapped, swaps.observed) *
            (answer.qclass === "partly" ? (answer.probability ?? 1) : 1),
          grade: swaps.observed >= 14 ? "high" : "medium",
          swapRisk: true,
          swapObserved: swaps.observed,
          swapDays: swaps.swapped,
          scheduledRow: answer.rows.find((r) => !isCancelled(r.flight_status)),
        };
      }
    }
    return answer;
  }

  if (daysOut < -1) return noData("past");

  let notFetched = false;
  let partlyPublished = false;
  if (daysOut <= QATAR_PUBLISHED_DAYS_FORWARD) {
    const routes = reader.getQatarHistoryRoutes(
      variants,
      addDaysISO(today, -QATAR_HISTORY_WINDOW_DAYS)
    );
    if (routes.length === 0) return noData("not_tracked");
    // Qatar files a by-route date on the origin's local day; the previous
    // date is required too as a margin, not because legs are known to move.
    const prev = addDaysISO(date, -1);
    const covered = reader.getQatarFetchCoverage(routes, [date, prev]);
    const key = (r: { origin: string; destination: string }, d: string) =>
      `${r.origin}-${r.destination}-${d}`;
    const fetched = (r: { origin: string; destination: string }, d: string) => {
      const at = covered.get(key(r, d));
      return at !== undefined && qatarReadStands(at, localDayEndSec(r.origin, d), nowSec);
    };
    const allFetched = routes.every((r) => fetched(r, date) && fetched(r, prev));
    const fullyPublished = (r: { origin: string; destination: string }) => {
      const fetchedAt = covered.get(key(r, date)) ?? 0;
      const horizon = (Math.floor(fetchedAt / 86400) + PUBLISH_HORIZON_DAYS + 1) * 86400;
      return horizon >= localDayEndSec(r.origin, date);
    };
    if (allFetched && daysOut <= TRUSTED_ABSENCE_DAYS && routes.every(fullyPublished)) {
      return noData("not_scheduled");
    }
    notFetched = true;
    partlyPublished = allFetched;
  }

  const stats = history();
  if (stats.nDays === 0) {
    const seen = recent();
    return noData(
      seen.length > 0 && seen.every((r) => isCancelled(r.flight_status))
        ? "all_cancelled"
        : "not_observed"
    );
  }
  const change = reportedA321Change(normalized, date, today);
  const stale = staleRead();
  return {
    kind: "qatar_history",
    window,
    normalized,
    daysOut,
    basis: "history",
    ...stats,
    // Past days alone, with nobody watching for a change of aircraft: "low"
    // keeps the number in the answer and off every badge.
    ...("lastReadSec" in stale ? { grade: "low" as const, ...stale } : {}),
    ...(change ? { probability: null, reportedChange: change } : {}),
    ...(notFetched ? { notFetched: true } : {}),
    ...(partlyPublished ? { partlyPublished: true } : {}),
  };
}

// ── Shared copy (REST + MCP render the same sentences) ──────────────────────

// "Qatar publishes the aircraft type about 6 days before departure": the
// pages' timing rule, so a person and an assistant read the same window.
const PUBLISHES = knownClause(QATAR_AIRCRAFT_TIMING, "Qatar");

export function qatarNoDataReason(v: Extract<QatarVerdict, { kind: "qatar_no_data" }>): string {
  const family = QATAR_FAMILY_SENTENCE;
  if (v.lastReadSec !== undefined && v.reason !== "past" && v.reason !== "not_on_leg") {
    return `${lastReadWords(v.lastReadSec)}, so we don't know the aircraft for ${v.normalized} on this date. ${family}`;
  }
  switch (v.reason) {
    case "not_scheduled":
      return `Not in Qatar's published schedule for this date on the routes we track (selected Qatar routes only; ${PUBLISHES}). ${family}`;
    case "past":
      return `No Qatar schedule on record for ${v.normalized} on this date. ${family}`;
    case "all_cancelled":
      return `Qatar cancelled ${v.normalized} on every recent operating day we track (last ${QATAR_HISTORY_WINDOW_DAYS} days), so there's no aircraft pattern to estimate from. ${family}`;
    case "not_on_leg":
      return `${v.normalized} doesn't operate ${v.asked ?? "that leg"} on this date${v.flies ? `; it flies ${v.flies}` : ""}.`;
    default:
      return `We haven't observed ${v.normalized} on the Qatar routes we track yet (selected Qatar routes only; ${PUBLISHES}). ${family}`;
  }
}

/** "We last read Qatar's schedule on December 25, 2026" (the day in Doha). */
const lastReadWords = (sec: number) =>
  `We last read Qatar's schedule on ${longDate(dohDateISO(sec))}`;

const pctFloor = (p: number) => Math.floor(p * 100);

export function qatarHistoryReason(v: Extract<QatarVerdict, { kind: "qatar_history" }>): string {
  const notes: string[] = [];
  if (v.rollingDays > 0 && !v.mostlyRolling) notes.push(QATAR_SOME_ROLLING_NOTE);
  if (v.reportedChange) {
    const { from, by } = v.reportedChange;
    notes.push(
      `From ${longDate(from)}, Qatar is reported to fly its new A321neo as ${v.normalized} (${by}), so past days don't settle this one.`
    );
  }
  if (v.reportedChange || v.mix.some((m) => isA321(m.equipment_code))) notes.push(QATAR_A321_NOTE);
  const seasonStart = v.season.query ? iataSeasonStart(v.season.query) : null;
  if (v.season.shifted && seasonStart) {
    notes.push(`Schedule season changes ${seasonStart}; equipment may shift.`);
  }
  if (v.lastReadSec !== undefined) {
    notes.push(`${lastReadWords(v.lastReadSec)}, so we don't know what it has scheduled now.`);
  } else if (v.partlyPublished)
    notes.push("Qatar hasn't published its full schedule for this date yet.");
  else if (v.notFetched) notes.push("Qatar hasn't been checked for this date yet.");
  const tail = notes.length ? ` ${notes.join(" ")}` : "";
  // Said only where a held-back type is among the days the estimate rests on.
  const partly = v.partly?.length ? ` ${v.partly.map(qatarShareSentence).join(" ")}` : "";

  if (v.season.tooFar) {
    return `More than a schedule season ahead; Qatar's equipment plans aren't observable yet. ${QATAR_FAMILY_SENTENCE}`;
  }
  const mix = qatarMixSentence(v.mix);
  const lastDays = `${v.normalized} over ${v.lastReadSec === undefined ? "its last" : "the last"} ${v.nDays} operating day${v.nDays === 1 ? "" : "s"}${v.lastReadSec === undefined ? "" : " we saw"} (flown and scheduled): ${mix}`;
  if (v.mostlyRolling) {
    const lead = v.scheduledRow
      ? `Scheduled ${qatarEquipmentName(v.scheduledRow.equipment_code)} (Starlink-fitted type), but`
      : `${PUBLISHES}.`;
    return `${lead} ${lastDays} — mostly 787-9. ${QATAR_ROLLING_NOTE}${tail}`;
  }
  if (v.swapRisk && v.scheduledRow && v.probability !== null) {
    const n = v.swapObserved ?? 0;
    const odds = v.partly?.length
      ? `at least ${pctFloor(v.probability)}% chance of a fitted aircraft`
      : `at least ${pctFloor(v.probability)}% chance it stays on a fitted type`;
    const airspace = noStarlinkAirspaceSentence([
      v.scheduledRow.departure_airport,
      v.scheduledRow.arrival_airport,
    ]);
    return `Scheduled ${qatarEquipmentName(v.scheduledRow.equipment_code)} (Starlink-fitted type), but Qatar moved ${v.normalized} off a fitted type after publishing it on ${v.swapDays ?? 0} of its last ${n} flown day${n === 1 ? "" : "s"}; ${odds}.${partly}${tail}${airspace ? ` ${airspace}` : ""}`;
  }
  if (v.reportedChange) return `${PUBLISHES}. ${lastDays}.${tail}`;
  if (v.undecided) {
    return `${PUBLISHES}. ${lastDays} — ${v.unknownDays} on a type we can't answer for.${tail}`;
  }
  if (v.probability === null) {
    return `${PUBLISHES}. ${lastDays} — too few to estimate yet.${tail}`;
  }
  if (v.yesDays === 0) {
    return `${PUBLISHES}. ${lastDays} — none on a Starlink-fitted type.${tail}`;
  }
  const pct = pctFloor(v.probability);
  const fitted = v.partly?.length
    ? "on types in Qatar's Starlink programme"
    : "on types Qatar reports fully fitted with Starlink";
  return `${PUBLISHES}. ${lastDays} — ${v.yesDays} ${fitted}${pct > 0 ? ` (at least ${pct}%)` : ""}.${partly}${tail}`;
}
