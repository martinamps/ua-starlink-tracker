/**
 * When a dated answer can name what it reads, and who names it. Pure, so the
 * pages and the browser's answer card say it in the same words.
 *
 * - "airline": the airline assigns the aircraft and our own check reads that
 *   aircraft's Wi-Fi on the airline's site (verifierReadsWifi: United). Our
 *   flight source shows the assignment about two days out (sql/windows.ts).
 * - "source": our flight source shows the aircraft about two days out, and
 *   the airline publishes nothing we read on when it assigns one, so no line
 *   names the airline as assigning it then.
 * - "schedule": the airline publishes an aircraft type per flight, and the
 *   answer reads that type (Qatar, src/api/qatar-verdict.ts).
 */
export interface AircraftTiming {
  by: "airline" | "source" | "schedule";
  /** About how many days before departure the aircraft or type is known. */
  days: number;
}

/** Our flight source's assignment window (FR24, src/database/sql/windows.ts). */
export const SOURCE_ASSIGNMENT_DAYS = 2;

/** What an answer without its own timing assumes: United's. */
export const AIRLINE_ASSIGNS: AircraftTiming = { by: "airline", days: SOURCE_ASSIGNMENT_DAYS };

/** "United Airlines assigns the aircraft about 2 days before departure": the
 * clause, by who names what, with no ending. */
function knownClause(t: AircraftTiming, airlineName: string): string {
  const when = `about ${t.days} days before departure`;
  if (t.by === "schedule") return `${airlineName} publishes the aircraft type ${when}`;
  if (t.by === "source") return `We see the aircraft ${when}`;
  return `${airlineName} assigns the aircraft ${when}`;
}

const subject = (t: AircraftTiming) => (t.by === "schedule" ? "type" : "aircraft");

/** The flight page's how-to answer: when the dated answer reads its aircraft. */
export function answerFromLine(t: AircraftTiming, airlineName: string): string {
  return `${knownClause(t, airlineName)}, and the answer then comes from that ${subject(t)}.`;
}

/** The undated flight page's line after its usual answer. Only an airline
 * whose own check reads the Wi-Fi is told its answer is firm then. */
export function undatedLine(t: AircraftTiming, airlineName: string): string {
  const when = `about ${t.days} days before departure`;
  if (t.by === "schedule") {
    return `Once ${airlineName} publishes the aircraft type, ${when}, the answer comes from that type.`;
  }
  if (t.by === "source") return `Once we see the aircraft, ${when}, the answer comes from it.`;
  return `A firm answer comes ${when}, once the aircraft is assigned.`;
}

/** A forecast card's closing sentence, when it names no aircraft yet. */
export function checkAgainNote(t: AircraftTiming, airlineName: string, daysOut: number): string {
  if (daysOut > t.days) {
    // United's sentence predates this module and is kept word for word.
    if (t.by === "airline") {
      return `${airlineName} assigns aircraft about ${t.days} days before departure. Check again then for a firm answer.`;
    }
    return `${knownClause(t, airlineName)}. Check again then for an answer about that ${subject(t)}.`;
  }
  return t.by === "schedule"
    ? "We don't have the aircraft type yet. Check again closer to departure."
    : "We don't have the aircraft assignment yet. Check again closer to departure.";
}
