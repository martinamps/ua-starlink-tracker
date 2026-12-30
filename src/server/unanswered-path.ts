/**
 * What a request's span keeps of an address that no page answered. Most are a
 * guess at one of ours or a scanner's, and which ones come back is worth
 * reading. So a part stays when it names a known kind of page (a flight, a
 * plane, an airport, an airline, a day) or is a plain lowercase word, as in
 * "/no-such-page"; any other text is only said to have been there.
 */

import { AIRCRAFT_PAGES, resolveAircraftSlug } from "../airlines/aircraft-pages";
import {
  CANONICAL_FLIGHT_PERMALINK,
  hubFlightSpelling,
  stripFlightNumberZeros,
} from "../airlines/flight-number";
import { AIRLINE_FACTS } from "../airlines/rollout-facts";
import { typedTail } from "./typed-dead-ends";

const AIRLINE_SLUGS: ReadonlySet<string> = new Set(AIRLINE_FACTS.map((e) => e.slug));

const DAY_MONTH_OR_YEAR = /^\d{4}(-\d{2}){0,2}$/;
const AIRPORT_OR_PAIR = /^[a-z]{3}(-[a-z]{3})?$/i;
const PLAIN_WORDS = /^[._-]*[a-z]+([._-]+[a-z]+)*$/;
/** At this length a word can't be told from a code, so only our own words stay. */
const SIX_LETTERS = /^[a-z]{6}$/;
const OUR_SIX_LETTER_WORDS = new Set(["chrome", "flight", "recent", "report", "routes", "static"]);
/** What keptPath and keptPathOnStarlink (app.ts) already put in a part's place. */
const ALREADY_REPLACED = new Set(["(text)", "(number)", "(not a flight number)"]);

const isPlainWord = (part: string): boolean =>
  PLAIN_WORDS.test(part) && (!SIX_LETTERS.test(part) || OUR_SIX_LETTER_WORDS.has(part));

function namesAPage(part: string): boolean {
  return (
    DAY_MONTH_OR_YEAR.test(part) ||
    AIRPORT_OR_PAIR.test(part) ||
    AIRLINE_SLUGS.has(part) ||
    CANONICAL_FLIGHT_PERMALINK.test(stripFlightNumberZeros(hubFlightSpelling(part))) ||
    typedTail(part) !== null ||
    Object.keys(AIRCRAFT_PAGES).some((code) => resolveAircraftSlug(code, part) !== null)
  );
}

function known(part: string): boolean {
  if (part === "" || ALREADY_REPLACED.has(part)) return true;
  let typed: string;
  try {
    typed = decodeURIComponent(part);
  } catch {
    return false;
  }
  const name = typed.replace(/\.ics$/, "");
  return namesAPage(name) || isPlainWord(name);
}

/** `path` (already through keptPath) with every part that names nothing known
 * as "(text)". Under /static a file keeps its name: our own pages ask for
 * those, and a missing one has to be found. */
export function unansweredPath(path: string): string {
  const files = path.startsWith("/static/");
  return path
    .split("/")
    .map((part) => (known(part) || (files && part.includes(".")) ? part : "(text)"))
    .join("/");
}
