/**
 * What the undated flight page tells a traveller, reduced to the parts that
 * make it a different answer: the firm lead's word (yes, likely yes, no) and
 * the Wi-Fi it names, the leg it is for, the usual answer's kind and band,
 * and whether the page says the flight has gone quiet. The sitemap dates a
 * flight page by when this last changed.
 *
 * Left out on purpose, because they move on every refresh while the answer
 * stays the same: the tail and aircraft type assigned, the departure's date,
 * the "as of" time, and the exact odds figure and check tally (a percent that
 * drifts 12 → 13 is the same "unlikely"). A page whose next plane is another
 * Starlink jet tomorrow still says yes, and is not news to a crawler.
 */
import { probTier } from "../ui/format";
import type { FlightFacts } from "./types";
import { usualAnswer } from "./usual";

/** Figures that are themselves the answer; any other figure is a count or a
 * percent, whose band the tone already carries. */
const ANSWER_FIGURES = new Set(["Yes", "No", "Depends", "Not sure yet", "No history yet"]);

export function flightAnswerKey(facts: FlightFacts): string {
  const a = facts.nextAssigned;
  // A lead priced by its type's count is the count, not a plane's answer: it
  // keys as no lead, as it did before the roster lap held its flights, so a
  // number whose legs rotate between a listed plane and an unlisted one
  // moves no sitemap date and sends no IndexNow flip.
  const firm =
    a && !a.byType
      ? [
          a.hasStarlink ? (a.verified ? "yes" : "likely") : "no",
          a.wifi ?? "",
          a.origin,
          a.destination,
        ]
      : null;
  const usual = usualAnswer(facts);
  const pred = facts.prediction;
  const band = pred && pred.n_observations > 0 ? probTier(pred.probability) : null;
  const route = facts.routes[0];
  return JSON.stringify({
    firm,
    usual: [
      usual.caption,
      usual.tone,
      band ?? (ANSWER_FIGURES.has(usual.figure) ? usual.figure : ""),
    ],
    route: route ? `${route.departure_airport}-${route.arrival_airport}` : null,
    quiet: !!facts.notObservedSince,
  });
}

/**
 * How much a key change matters to someone deciding on the flight, lower for
 * more, or null when it doesn't change the answer at all:
 * 0 the next plane on the same leg flips between Starlink and not (yes or
 *   likely ↔ no);
 * 1 the firm lead on the same leg otherwise changes its word or Wi-Fi
 *   (verified ↔ likely);
 * 2 the usual answer or its band;
 * 3 the quiet note alone.
 * The firm lead counts only when both keys have one for the same leg. On a
 * number that flies two legs a day the page opens on the other one every few
 * hours, and the two legs' planes often differ, so a word that changes with
 * the leg is rotation, not news, and moves no sitemap date either
 * (datedAnswer). A lead that appears or goes is whether the schedule reaches
 * the next departure, not the flight's answer. A swap onto a plane our rows
 * settle as non-Starlink shows as a firm "no" and can flip; a swap onto one
 * they don't settle (a tail on no list) shows as no lead, so it never counts
 * as a flip and is not sent, though the key still moves. The usual answer
 * and the quiet note belong to the number, not the leg, so they count either
 * way.
 * Keys that don't parse are null: never news by accident.
 */
export function answerTurn(before: string, after: string): 0 | 1 | 2 | 3 | null {
  let was: AnswerKeyShape;
  let is: AnswerKeyShape;
  try {
    was = JSON.parse(before);
    is = JSON.parse(after);
  } catch {
    return null;
  }
  if (!was || !is || typeof was !== "object" || typeof is !== "object") return null;
  const firm = (k: AnswerKeyShape) => (Array.isArray(k.firm) ? k.firm : null);
  const [f, g] = [firm(was), firm(is)];
  if (f && g && typeof f[2] === "string" && f[2] === g[2] && f[3] === g[3]) {
    const [a, b] = [wordSide(f[0]), wordSide(g[0])];
    if (a && b && a !== b) return 0;
    if (f[0] !== g[0] || f[1] !== g[1]) return 1;
  }
  if (JSON.stringify(was.usual ?? null) !== JSON.stringify(is.usual ?? null)) return 2;
  if (Boolean(was.quiet) !== Boolean(is.quiet)) return 3;
  return null;
}

/**
 * The turns IndexNow is told about: the next plane on the same leg flipping
 * between Starlink and not (answerTurn's 0). Engines take one or two URLs of
 * a submission and leave the rest, and each URL counts against the site's
 * crawl, so only the flip a traveller acts on is sent; the other turns still
 * move the sitemap date.
 */
export function starlinkFlip(before: string, after: string): 0 | null {
  return answerTurn(before, after) === 0 ? 0 : null;
}

/** Legs a page's dated answer remembers: a number flies one to three legs a
 * day, and one re-flown on new legs over months must not grow its row. */
const DATED_LEGS = 8;

interface DatedShape {
  legs: Record<string, unknown[]>;
  usual: unknown;
  quiet: boolean;
}

/**
 * The page's answer as its sitemap date reads it, and whether this key moved
 * that date. The leg the page opens on rotates every few hours on a number
 * that flies more than one, and the planes on its legs often differ; dating
 * by the bare key put about 28% of flight pages on today's date every day,
 * the pattern Bing says makes it disregard lastmod. So the firm lead is
 * remembered per leg and moves the date only when the next plane on a leg
 * reads differently from the last one seen on that same leg, even with other
 * legs shown in between (answerTurn compares consecutive keys and misses
 * that). A leg first seen, a lead that appears or goes, a first sighting and
 * a key that doesn't parse move nothing. The usual answer and the quiet note
 * belong to the number and move it whenever they change.
 */
export function datedAnswer(prev: string | null, key: string): { state: string; moved: boolean } {
  let k: AnswerKeyShape;
  try {
    k = JSON.parse(key);
  } catch {
    return { state: prev ?? "", moved: false };
  }
  if (!k || typeof k !== "object") return { state: prev ?? "", moved: false };
  const was = parseDated(prev);
  const legs: Record<string, unknown[]> = { ...(was?.legs ?? {}) };
  let moved = false;
  const firm = Array.isArray(k.firm) ? k.firm : null;
  if (firm && typeof firm[2] === "string" && typeof firm[3] === "string") {
    const leg = `${firm[2]}-${firm[3]}`;
    const word = [firm[0], firm[1]];
    const before = legs[leg];
    if (was && before && JSON.stringify(before) !== JSON.stringify(word)) moved = true;
    delete legs[leg];
    legs[leg] = word;
  }
  const names = Object.keys(legs);
  for (const old of names.slice(0, Math.max(0, names.length - DATED_LEGS))) delete legs[old];
  const usual = k.usual ?? null;
  const quiet = Boolean(k.quiet);
  if (was && (JSON.stringify(was.usual) !== JSON.stringify(usual) || was.quiet !== quiet)) {
    moved = true;
  }
  const state: DatedShape = { legs, usual, quiet };
  return { state: JSON.stringify(state), moved };
}

function parseDated(raw: string | null): DatedShape | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v &&
      typeof v === "object" &&
      v.legs &&
      typeof v.legs === "object" &&
      !Array.isArray(v.legs)
      ? { legs: v.legs, usual: v.usual ?? null, quiet: Boolean(v.quiet) }
      : null;
  } catch {
    return null;
  }
}

export type FlipSide = "starlink" | "not";

function wordSide(word: unknown): FlipSide | null {
  return word === "yes" || word === "likely" ? "starlink" : word === "no" ? "not" : null;
}

/** Which side a key's firm lead is on, for naming a flip in the log: null
 * when the key has no firm lead or doesn't parse. */
export function firmSide(key: string): FlipSide | null {
  let k: AnswerKeyShape;
  try {
    k = JSON.parse(key);
  } catch {
    return null;
  }
  return wordSide(k && typeof k === "object" && Array.isArray(k.firm) ? k.firm[0] : null);
}

interface AnswerKeyShape {
  firm?: unknown[] | null;
  usual?: unknown;
  quiet?: unknown;
}
