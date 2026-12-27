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
export function knownClause(t: AircraftTiming, airlineName: string): string {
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

/** undatedLine after an answer that has just said what the odds rest on: what
 * is left to do, and when it pays. */
export function chooseDayLine(t: AircraftTiming, airlineName: string): string {
  if (t.by !== "source") return undatedLine(t, airlineName);
  return `Choose your day below: about ${t.days} days before departure, we can usually see which plane flies it.`;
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

/** "an answer from the aircraft once we see it, about 2 days out": what a
 * dated answer reads and when, short enough for a search description. Never
 * for an airline whose own check reads the Wi-Fi: its words are its own. */
function searchReach(t: AircraftTiming, airlineName: string): string {
  const when = `about ${t.days} days out`;
  if (t.by === "schedule") {
    return `an answer from the aircraft type once ${airlineName} publishes it, ${when}`;
  }
  return `an answer from the aircraft once we see it, ${when}`;
}

/** The flight checker's search descriptions (meta, then og). Only an airline
 * whose own check reads the Wi-Fi is promised the plane's own answer; odds are
 * named only where the check gives them before the aircraft is known. */
export function checkerDescriptions(
  t: AircraftTiming,
  airlineName: string,
  shortName: string,
  odds: boolean
): { site: string; og: string } {
  // Never a "firm yes or no": a plane only the fleet sheet lists gets "probably".
  if (t.by === "airline") {
    return {
      site: `Enter your ${shortName} flight number and date to see if your plane has Starlink Wi-Fi: an answer for the aircraft itself once it's assigned, and odds before that.`,
      og: `Enter your ${shortName} flight number and date: an answer for the aircraft itself once it's assigned, odds before that.`,
    };
  }
  const reach = searchReach(t, airlineName);
  // Searchers ask whether their plane has Starlink: where we read the aircraft
  // from our flight source, the description asks it in their words, as
  // United's does, and still promises no firm answer.
  const site =
    t.by === "source"
      ? `Enter your ${shortName} flight number and date to see if your plane has Starlink Wi-Fi: we check the aircraft about ${t.days} days out${odds ? ", with odds before that" : ""}.`
      : `Enter your ${shortName} flight number and date to check for Starlink Wi-Fi: ${reach}${odds ? ", and odds before that" : ""}.`;
  return {
    site,
    og: `Enter your ${shortName} flight number and date: ${reach}${odds ? ", odds before that" : ""}.`,
  };
}

/** A dated flight page's search description where the date has no answer of its
 * own: pick a date, and when that date's answer reads its aircraft. Takes the
 * airline's short name: the description already opens with its full name, and
 * Qatar's line with "Qatar Airways" ran past the 158-character clamp. */
export function flightDescriptionDateLine(t: AircraftTiming, shortName: string): string {
  // United's sentence predates this module and is kept word for word.
  if (t.by === "airline") return "Pick a date for a firm answer once aircraft assignments publish.";
  return `Pick a date for ${searchReach(t, shortName)}.`;
}

/** The undated flight page's invitation in its search description, longest
 * first: the caller takes the first that fits. The longest says when the plane
 * is known; none promises a firm answer, since a date further out gets odds. */
export function dateInvites(t: AircraftTiming, shortName: string): string[] {
  const when = `about ${t.days} days before departure`;
  if (t.by === "schedule") {
    const ask = "Enter your date to check your flight";
    return [
      `${ask}: ${shortName} publishes its aircraft type ${when}.`,
      `${ask}.`,
      "Enter your date.",
    ];
  }
  const ask = "Enter your date to check your plane";
  const known = t.by === "source" ? "which we see" : "assigned";
  return [`${ask}, ${known} ${when}.`, `${ask}.`, "Enter your date."];
}

/** The route planner's closing words after its "Check your flight" link. */
export function plannerCheckLine(t: AircraftTiming, airlineName: string): string {
  // United's words predate this module and are kept word for word.
  if (t.by === "airline") return "1–2 days out to confirm.";
  const when = `about ${t.days} days before departure`;
  if (t.by === "schedule") {
    return `once ${airlineName} publishes the aircraft type, ${when}.`;
  }
  return `once we see the aircraft, ${when}.`;
}

/** The assistant guide's (llms.txt) line on when a flight's answer can name
 * its aircraft, ahead of which only an estimate exists. */
export function guideTimingLine(t: AircraftTiming, airlineName: string): string {
  // United's sentence predates this module and is kept word for word.
  if (t.by === "airline") {
    return "Assignments are published ~1-2 days before departure; before that, only a probability estimate is possible.";
  }
  return `${answerFromLine(t, airlineName)} Before then, only an estimate is possible.`;
}

/** The guide's how-to line for "does flight X on a date have Starlink?". Only
 * an airline whose own check reads the Wi-Fi is promised a firm answer. */
export function guideDatedAnswerLine(t: AircraftTiming, airlineName: string, url: string): string {
  // "Usually": a listed plane our check has not confirmed, or a look-up that
  // fails, leaves a likely answer or odds.
  if (t.by === "airline") {
    return `Within ~2 days of departure, ${url} usually has a firm answer based on the assigned aircraft. Further out, give the probability and note it firms up ~48h before departure.`;
  }
  return `${answerFromLine(t, airlineName)} ${url} gives that answer. Before then, give the page's estimate and say it can change once the ${subject(t)} is known.`;
}

const joined = (parts: string[]) =>
  parts.length > 2 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join(" and ");

/** The guide's line for a site that answers several airlines' flights: each
 * airline's timing, grouped, with no one airline's rule stated for all. */
export function severalAirlinesTimingLine(
  airlines: { name: string; timing: AircraftTiming }[]
): string {
  const groups = new Map<string, { t: AircraftTiming; names: string[] }>();
  for (const { name, timing } of airlines) {
    const key = `${subject(timing)} ${timing.days}`;
    const group = groups.get(key) ?? { t: timing, names: [] };
    group.names.push(name);
    groups.set(key, group);
  }
  const kinds = new Set(airlines.map(({ timing }) => subject(timing)));
  const what =
    kinds.size > 1
      ? "the aircraft or its type"
      : kinds.has("type")
        ? "the aircraft type"
        : "the aircraft";
  const parts = [...groups.values()].map(
    ({ t, names }) =>
      `${kinds.size > 1 ? `the ${subject(t) === "type" ? "aircraft type" : "aircraft"} ` : ""}about ${t.days} days before departure for ${joined(names)}`
  );
  return `When ${what} is known depends on the airline: ${parts.join("; ")}. Before then, only an estimate is possible.`;
}
