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
 * ingester keeps only Qatar's own operated QR flights, so no stored row ever
 * carries a VA number. Every other VA number is Virgin Australia's own flight
 * and keeps the answer it had before this file.
 */

import { canonicalFlightInput } from "./flight-input";
import { qatarEquipment, qatarEquipmentCodeOfType, qatarHeldBackTails } from "./registry";
import { formatFactDate } from "./rollout-facts";

const FIRST = 1;
const LAST = 29;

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
  if (s.held === 0) return `All ${s.total} of Qatar's Boeing 777s count as fitted with Starlink.`;
  return `${s.total - s.held} of Qatar's ${s.total} Boeing 777s count as fitted with Starlink; ${s.held} second-hand aircraft aren't confirmed.`;
}

/**
 * The hub's /api/check-any-flight body for VA1-VA29: the keys a Qatar answer
 * already carries (qatarWireBody's "hub" dialect), with `basis` naming the
 * airline's statement, since no schedule row stands behind it.
 */
export function qatarOperatedBody(number: string, roster: Roster): Record<string, unknown> {
  const s = qatar777Share(roster);
  return {
    hasStarlink: null,
    airline: "Virgin Australia",
    ...(s.share !== null ? { probability: s.share } : {}),
    confidence: "type",
    basis: "airline_statement",
    reason: qatarOperatedReason(number, s),
    flights: [],
  };
}

export function qatarOperatedReason(number: string, s: Qatar777Share): string {
  return [
    `${number} is a Virgin Australia flight between Australia and Doha operated by Qatar Airways.`,
    `Virgin Australia says these flights use Qatar Airways' Boeing 777 aircraft, with complimentary high-speed Starlink Wi-Fi for all passengers (${STATEMENT.source}, ${formatFactDate(STATEMENT.asOf)}, ${STATEMENT.url}); its Doha flights page, read ${formatFactDate(PAGE.checked)}, says Starlink is available on the Boeing 777 now and other select aircraft (${PAGE.url}).`,
    shareSentence(s),
    "Qatar's flight status doesn't list VA numbers, so we hold no schedule for this flight: we can't say which aircraft flies it on this date, or whether it operates that day.",
  ].join(" ");
}
