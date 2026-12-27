/**
 * Virgin Australia's Doha flights, VA1 to VA29, are flown by Qatar Airways on
 * Virgin Australia's behalf, on Qatar's aircraft. Virgin Australia's own words
 * (rollout-facts.ts, its entry) put them on Qatar's Boeing 777s with
 * complimentary Starlink Wi-Fi, so their answer is Qatar's rule for that type:
 * the share of Qatar's 777s that count as fitted, never a yes, because nothing
 * we hold names the aircraft on the day.
 *
 * Why not Qatar's schedule: Qatar's flight status lists only QR numbers on
 * these routes and answers FS_NOT_FOUND for a VA number, and the schedule
 * ingester keeps only Qatar's own operated QR flights, so no schedule row
 * carries a VA number. Every other VA number is Virgin Australia's own flight
 * and keeps the answer it had before this file.
 */

import { canonicalFlightInput } from "../airlines/flight-input";
import { qatarEquipment, qatarEquipmentCodeOfType, qatarHeldBackTails } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { shareWhole } from "../components/ui/format";
import { type LegParse, type LegResolution, legField, unscopedLegNote } from "./check-flight-core";

const FIRST = 1;
const LAST = 29;

/** "VA1 to VA29": the numbers of this code that a lookup answers although the
 * airline's own flights are not checked; null for every other code. */
export const qatarOperatedNumbers = (iata: string): string | null =>
  iata === "VA" ? `VA${FIRST} to VA${LAST}` : null;

/** "VA1" for "VA 001", "va-1", "VA01"; null outside VA1-VA29. */
export function qatarOperatedVaNumber(flightNumber: string): string | null {
  const m = canonicalFlightInput(flightNumber).match(/^VA(\d{1,4})$/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= FIRST && n <= LAST ? `VA${n}` : null;
}

/** The airline's dated words the answer repeats, from the entry's facts. */
const STATEMENT = {
  asOf: "2025-06-12",
  source: "Virgin Australia newsroom",
  url: "https://www.virginaustralia.com/au/en/newsroom/2025/6/virgin-australia-takes-off-to-doha/",
} as const;
const PAGE = {
  checked: "2026-11-30",
  url: "https://www.virginaustralia.com/au/en/travel-info/flying-with-us/qatar-wetlease/",
} as const;

/**
 * Routes that were suspended in 2026 and flew again in December. The Doha
 * flights page gives their numbers ("VA15 and VA16", "VA21 and VA22") and only
 * the month; Australian Aviation (the entry's December 10 fact) dates the
 * first flight of each: VA16 left Doha for Brisbane on the Tuesday, VA22 for
 * Perth on the Wednesday. A date before `resumed` has no flight to check. No
 * other number is named, so no other is held to a route.
 */
const RESUMED: ReadonlyArray<{ numbers: readonly number[]; city: string; resumed: string }> = [
  { numbers: [15, 16], city: "Brisbane", resumed: "2026-12-08" },
  { numbers: [21, 22], city: "Perth", resumed: "2026-12-09" },
];
const RESUMED_REPORT = {
  asOf: "2026-12-10",
  source: "Australian Aviation",
  url: "https://australianaviation.com.au/2026/12/virgins-doha-flights-resume-to-brisbane-and-perth/",
} as const;

export interface Qatar777Share {
  total: number;
  held: number;
  /** null when the roster holds no 777: no share to quote. */
  share: number | null;
}

type Roster = ReadonlyArray<{ tail_number: string; aircraft_type: string | null }>;

const is777 = (code: string | null | undefined) => qatarEquipment(code)?.family === "B777";

/** Qatar's passenger 777s on the roster, and those held back by name
 * (registry QATAR_HELD_BACK_TAILS): the same two counts qatarFittedShares
 * reads, taken over the whole 777 family because Virgin Australia names the
 * family, not a variant. */
export function qatar777Share(roster: Roster): Qatar777Share {
  const tails = new Set(
    roster
      .filter((r) => is777(qatarEquipmentCodeOfType(r.aircraft_type)))
      .map((r) => r.tail_number.toUpperCase())
  );
  const held = qatarHeldBackTails().filter(
    ([tail, h]) => is777(h.equipment) && tails.has(tail)
  ).length;
  const total = tails.size;
  return { total, held, share: total > 0 ? (total - held) / total : null };
}

function shareSentence(s: Qatar777Share): string {
  if (s.share === null) return "We hold no roster of Qatar's 777s to count from.";
  if (s.held === 0) {
    return s.total === 1
      ? "The one Qatar Boeing 777 on our roster counts as fitted with Starlink."
      : `All ${s.total} of Qatar's Boeing 777s count as fitted with Starlink.`;
  }
  return `${s.total - s.held} of Qatar's ${s.total} Boeing 777s count as fitted with Starlink; ${s.held} second-hand aircraft aren't confirmed.`;
}

const OPERATED = (number: string) =>
  `${number} is a Virgin Australia flight between Australia and Doha operated by Qatar Airways.`;
const SAYS = `Virgin Australia says these flights use Qatar Airways' Boeing 777 aircraft, with complimentary high-speed Starlink Wi-Fi for all passengers (${STATEMENT.source}, ${formatFactDate(STATEMENT.asOf)}, ${STATEMENT.url}); its Doha flights page, read ${formatFactDate(PAGE.checked)}, says Starlink is available on the Boeing 777 now and other select aircraft (${PAGE.url}).`;
const NO_SCHEDULE =
  "Qatar's flight status doesn't list VA numbers, so we hold no schedule for this flight: we can't say which aircraft flies it on this date, or whether it operates that day.";

/** What one VA1-VA29 lookup answers, before either surface words it. */
export interface QatarOperatedAnswer {
  number: string;
  date: string;
  /** "not_resumed": the date is before the suspended route flew again. */
  kind: "share" | "not_resumed";
  share: Qatar777Share;
  reason: string;
  leg?: LegResolution;
}

/** The leg a VA1-VA29 answer reports when origin or destination was sent:
 * "no_data" as Qatar's no-schedule answer gives, or "unscoped" with the
 * reason for input that names no leg. */
function legOf(parsed: LegParse): LegResolution | undefined {
  const base = { otherLegs: [], answered: null, unscopedOutcome: "none" as const };
  if (parsed.leg) {
    return {
      ...base,
      origin: parsed.leg.origin ?? null,
      destination: parsed.leg.destination ?? null,
      match: "no_data",
    };
  }
  if (parsed.unscoped) {
    const { reason, origin, destination } = parsed.unscoped;
    return { ...base, origin, destination, match: "unscoped", reason };
  }
  return undefined;
}

export function qatarOperatedAnswer(
  number: string,
  date: string,
  roster: Roster,
  parsedLeg: LegParse
): QatarOperatedAnswer {
  const share = qatar777Share(roster);
  const n = Number(number.slice(2));
  const route = RESUMED.find((r) => r.numbers.includes(n));
  const pair = route ? route.numbers.map((x) => `VA${x}`).join(" and ") : "";
  const resumedWords = route
    ? `Virgin Australia's ${route.city}–Doha flights (${pair}), suspended in March 2026, resumed on ${formatFactDate(route.resumed)}, ${RESUMED_REPORT.source} reported on ${formatFactDate(RESUMED_REPORT.asOf)} (${RESUMED_REPORT.url}).`
    : "";
  const leg = legOf(parsedLeg);
  const legNote =
    leg?.match === "unscoped" && leg.reason ? unscopedLegNote(number, leg.reason) : "";
  const withNote = (s: string) => (legNote ? `${s} ${legNote}` : s);

  if (route && date < route.resumed) {
    return {
      number,
      date,
      kind: "not_resumed",
      share,
      reason: withNote(
        `${OPERATED(number)} ${resumedWords} This date is before that, so there is no flight to check.`
      ),
      ...(leg ? { leg } : {}),
    };
  }
  return {
    number,
    date,
    kind: "share",
    share,
    reason: withNote(
      `${OPERATED(number)} ${SAYS} ${shareSentence(share)} ${NO_SCHEDULE}${resumedWords ? ` ${resumedWords}` : ""}`
    ),
    ...(leg ? { leg } : {}),
  };
}

/**
 * The hub's /api/check-any-flight body: the keys a Qatar answer already
 * carries (qatarWireBody's "hub" dialect), `leg` among them only when a leg
 * was asked for, and `basis` naming the airline's statement, since no
 * schedule row stands behind it.
 */
export function qatarOperatedBody(a: QatarOperatedAnswer): Record<string, unknown> {
  const p = a.kind === "share" ? a.share.share : null;
  return {
    hasStarlink: null,
    airline: "Virgin Australia",
    ...(p !== null ? { probability: p } : {}),
    confidence: a.kind === "share" ? "type" : "no_data",
    basis: "airline_statement",
    reason: a.reason,
    ...legField(a),
    flights: [],
  };
}

/** The hub's MCP check_flight text: "Likely" only at the 80% bar Qatar's
 * partly-fitted answer uses, never a yes. */
export function qatarOperatedText(a: QatarOperatedAnswer): string {
  const subject = `${a.number} on ${a.date}`;
  if (a.kind === "not_resumed") return `${subject}: not flying yet on that date. ${a.reason}`;
  const p = a.share.share;
  const head =
    p !== null
      ? `${p >= 0.8 ? "Likely" : "Uncertain"} — about ${shareWhole(p)}% of Qatar's Boeing 777s are fitted — ${subject}.`
      : `Maybe — ${subject}.`;
  return `${head} ${a.reason}`;
}

/** Telemetry for the lookup: Qatar operates it, so it counts under Qatar. */
export function qatarOperatedTelemetry(a: QatarOperatedAnswer): {
  outcome: "predicted" | "no_data";
  confidence: "low" | "none";
} {
  return a.kind === "share" && a.share.share !== null
    ? { outcome: "predicted", confidence: "low" }
    : { outcome: "no_data", confidence: "none" };
}
