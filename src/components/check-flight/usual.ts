import { type AircraftTiming, dateInvites } from "../../airlines/aircraft-timing";
import { PARTNER_TOO, partnerOddsNote, partnerWifi } from "../../airlines/partner-numbers";
import { UNLIKELY, usualPlaneWhy } from "../../client/usual-plane";
import { unixNow } from "../../database/sql/windows";
import type { AnswerKind } from "../../observability/view-words";
import {
  bandLabel,
  capitalize,
  coldEstimate,
  flightLabel,
  flightShare,
  fmt,
  longDate,
  longMonth,
  lowerFirst,
  oddsWithRest,
  probLabel,
  probPhrase,
  probTier,
  shareLabel,
  sharePhrase,
  shortDate,
} from "../ui/format";
import { PROB_TIER_TONE, type Tone } from "../ui/tone-classes";
import { sightingsAnswer } from "./sightings";
import type { FlightFacts } from "./types";
import { unseenLead, unseenRouteLead, unseenRouteRest } from "./unseen";

/** The undated answer in the page's sentence, and the same answer as a figure
 * for the share picture. One branch each, so the two cannot disagree. */
export interface UsualAnswer {
  sentence: string;
  /** "12%", "Yes", "3 of 14", "No history yet". */
  figure: string;
  /** What the figure counts. */
  caption: string;
  tone: Tone;
  /** The same answer as the view count's word (src/client/view-count.ts). */
  kind: AnswerKind;
  /** What the answer rests on: the flight's own history, the aircraft seen on
   * it, its flight-number band's share (the same for every number in the
   * band), raw checks, the model's estimate for a number with no history, or
   * nothing yet. */
  basis: "flight_history" | "aircraft" | "band" | "checks" | "estimate" | "none";
}

/** The word on partners beside a figure of this number's own flights. */
export const oddsPartnerNote = (flight: FlightFacts): string | null =>
  flight.prediction?.n_observations ? partnerOddsNote(flight.flightNumber) : null;

const QUESTION = "Does this flight have Starlink?";

/** What a type rule says of a number we haven't seen lately. */
const ifItStillFlies = (band: string) =>
  `If it still flies, it's on ${band} aircraft, and every one has Starlink.`;

/** How often this flight gets Starlink, number first. Prefers the model's
 * number (the one the API and MCP quote) over the raw check tally. */
export function usualAnswer(flight: FlightFacts): UsualAnswer {
  const fn = flight.flightNumber;
  const pred = flight.prediction;
  const gone = flight.unseenRoute;
  if (gone) {
    return {
      sentence: `${unseenRouteLead(fn, gone, unixNow())}. ${unseenRouteRest(gone, null)}`,
      figure: "Not sure yet",
      caption: QUESTION,
      tone: "neutral",
      kind: "unknown",
      basis: "none",
    };
  }
  if (flight.usualPlane) {
    return {
      sentence: `${UNLIKELY}. ${usualPlaneWhy(fn, flight.usualPlane)}`,
      figure: UNLIKELY,
      caption: QUESTION,
      tone: PROB_TIER_TONE.unlikely,
      kind: "likely",
      basis: "flight_history",
    };
  }
  if (pred && pred.n_observations > 0) {
    return {
      sentence: pred.rest
        ? oddsWithRest(pred.probability, fn, pred.rest)
        : `${capitalize(flightShare(pred.probability, fn))}.`,
      figure: probLabel(pred.probability),
      caption: pred.rest ? "Starlink odds" : "Starlink odds, from recent flights",
      tone: PROB_TIER_TONE[probTier(pred.probability)],
      kind: "likely",
      basis: "flight_history",
    };
  }
  const rule = flight.typeRule;
  if (rule?.aircraft) return aircraftAnswer(flight.airlineName, rule.aircraft, rule);
  if (rule && rule.probability !== null) {
    const band = bandLabel(rule.label);
    if (rule.unseen) {
      return {
        sentence: `${unseenLead(fn, rule.unseen, unixNow())}. ${ifItStillFlies(band)}`,
        figure: "Not sure yet",
        caption: QUESTION,
        tone: "neutral",
        kind: "unknown",
        basis: "band",
      };
    }
    if (rule.probability >= 1) {
      return {
        sentence: `Yes: ${fn} flies ${band} aircraft, and every one has Starlink.`,
        figure: "Yes",
        caption: QUESTION,
        tone: "success",
        kind: "yes",
        basis: "band",
      };
    }
    if (rule.probability <= 0) {
      return {
        sentence: `No: ${fn} flies ${band} aircraft, which don't have Starlink.`,
        figure: "No",
        caption: QUESTION,
        tone: "neutral",
        kind: "no",
        basis: "band",
      };
    }
    // Whose count the share is, where it is the airline's and not our list.
    const per = rule.fleetWide?.per
      ? `, per ${rule.fleetWide.per}'s own chart (${shortDate(rule.fleetWide.asOf)})`
      : "";
    return {
      sentence: `${capitalize(sharePhrase(rule.probability))} of the ${band} aircraft that fly ${fn} have Starlink${per}.`,
      figure: shareLabel(rule.probability),
      caption: "Of the aircraft that fly it have Starlink",
      tone: PROB_TIER_TONE[probTier(rule.probability)],
      kind: "likely",
      basis: "band",
    };
  }
  const { observedStarlink: s, observedTotal: n } = flight;
  if (n > 0 && flight.aircraftSite) {
    return { ...sightingsAnswer(flight), tone: "neutral", kind: "likely", basis: "checks" };
  }
  if (n > 0) {
    return {
      sentence: `Aircraft on ${fn} had Starlink in ${fmt(s)} of ${fmt(n)} recent checks.`,
      figure: `${fmt(s)} of ${fmt(n)}`,
      caption: "Recent aircraft checks that found Starlink",
      tone: "neutral",
      kind: "likely",
      basis: "checks",
    };
  }
  // No history of its own, but the model still prices a new number: the same
  // estimate and sentence the dated answer gives, labelled as ours.
  if (pred) {
    return {
      sentence: pred.rest
        ? oddsWithRest(pred.probability, fn, pred.rest)
        : coldEstimate(pred.probability, pred.method, fn),
      figure: flightLabel(pred.probability, pred.n_observations),
      caption: pred.rest ? "Starlink odds" : "Our estimate for a new flight number",
      tone: PROB_TIER_TONE[probTier(pred.probability)],
      kind: "likely",
      basis: "estimate",
    };
  }
  return {
    sentence: `No Starlink history for ${fn} yet.`,
    figure: "No history yet",
    caption: QUESTION,
    tone: "neutral",
    kind: "unknown",
    basis: "none",
  };
}

/** The page's standing answer is its flight-number band's share, which every
 * number in the band shares, not anything of this flight's own. */
export const answersByBand = (flight: FlightFacts): boolean => usualAnswer(flight).basis === "band";

/**
 * A figure made from the aircraft on this number, in words. A chance, as the
 * dated page words the same figure, not a share of the aircraft that fly it:
 * days with no known aircraft are priced by the airline's chart, so a number
 * seen with Starlink on half its known departures can read 22%.
 */
export const aircraftChance = (p: number, fn: string): string =>
  `The chance of Starlink on ${fn} is ${sharePhrase(p)}`;

/** The answer the aircraft on this number decided: the airline's own count
 * for its type as the figure, never a yes or no the count can't carry. */
function aircraftAnswer(
  airlineName: string,
  sentence: string,
  { probability, count }: NonNullable<FlightFacts["typeRule"]>
): UsualAnswer {
  if (count) {
    return {
      sentence: count.connected <= 0 ? `Not yet: ${lowerFirst(sentence)}` : sentence,
      figure: `${fmt(count.connected)} of ${fmt(count.total)}`,
      caption: `Connected, as counted by ${airlineName} on ${longDate(count.asOf)}`,
      tone: "neutral",
      kind: count.connected <= 0 ? "no" : "likely",
      basis: "aircraft",
    };
  }
  if (probability === null) {
    return {
      sentence,
      figure: "Depends",
      caption: "On the aircraft that flies it",
      tone: "neutral",
      kind: "unknown",
      basis: "aircraft",
    };
  }
  return {
    sentence,
    figure: shareLabel(probability),
    // A chance and no share of the aircraft that fly it (aircraftChance).
    caption:
      probability > 0 && probability < 1
        ? "Chance of Starlink on this flight"
        : "Of the aircraft that fly it have Starlink",
    tone: PROB_TIER_TONE[probTier(probability)],
    kind: probability >= 1 ? "yes" : probability <= 0 ? "no" : "likely",
    basis: "aircraft",
  };
}

export const usualSummary = (flight: FlightFacts): string => usualAnswer(flight).sentence;

/** A type rule of all or nothing: no date can change the answer. */
export const typeSettled = (flight: FlightFacts) =>
  !flight.prediction?.n_observations &&
  !!flight.typeRule &&
  !flight.typeRule.aircraft &&
  flight.typeRule.probability !== null &&
  (flight.typeRule.probability >= 1 || flight.typeRule.probability <= 0);

/** A sentence carried on after a colon. One that opens with the airline's name
 * (the CRJ450 route note: "United named this route…") keeps its capital. */
export const midLine = (sentence: string, names: readonly string[]) =>
  names.some((n) => sentence.startsWith(`${n} `)) ? sentence : lowerFirst(sentence);

/** The flight has a number to quote for other dates, not just "no history yet". */
const hasUsualFigure = (flight: FlightFacts) =>
  !!flight.usualPlane ||
  !!flight.prediction?.n_observations ||
  !!flight.typeRule ||
  flight.observedTotal > 0;

const joined = (...sentences: Array<string | null>) => sentences.filter(Boolean).join(" ");

/** "On other dates: about 12% Starlink odds…", beside an answer for one date;
 * null with nothing to say of the others. `names`: the airline's. */
export const otherDatesLine = (flight: FlightFacts, names: readonly string[]): string | null =>
  !typeSettled(flight) && hasUsualFigure(flight)
    ? joined(`On other dates: ${midLine(usualSummary(flight), names)}`, oddsPartnerNote(flight))
    : null;

/** A sentence of the undated odds, with what a move of many numbers did to them. */
export const withLeftNote = (flight: FlightFacts, sentence: string | null) =>
  sentence && joined(sentence, flight.leftNote ?? null);

/** " from DEN to ORD", or nothing: the leg that priced the odds. */
const legWords = (leg: FlightFacts["oddsLeg"]) =>
  leg ? ` from ${leg.origin} to ${leg.destination}` : "";

/**
 * The undated page's opening sentence. Where it is the flight's own odds, it
 * names the airline, the flight and the day the odds were given: an assistant
 * quotes this sentence with nothing around it, and "about 4% Starlink odds"
 * alone says neither whose odds they are nor when. Where one leg priced the
 * odds the sentence names it: quoted alone, one leg's figure must not read as
 * the whole flight's, nor the whole flight's as one leg's. The figure and its
 * words are usualAnswer's, so the page still quotes one number. Every other
 * basis keeps its own sentence.
 */
export function undatedOpening(flight: FlightFacts, nowSec: number): string {
  const usual = usualAnswer(flight);
  const pred = flight.prediction;
  const day = longDate(nowSec);
  if (usual.basis !== "flight_history" || !pred || !day) return usual.sentence;
  if (flight.usualPlane) {
    const named = `${flight.airlineName} flight ${flight.flightNumber}${legWords(flight.oddsLeg)}`;
    return `${UNLIKELY}. As of ${day}, ${usualPlaneWhy(named, flight.usualPlane)}`;
  }
  const odds = pred.rest
    ? `${probPhrase(pred.probability)} Starlink odds. ${pred.rest}`
    : `${flightShare(pred.probability, flight.flightNumber)}.`;
  return `As of ${day}, ${flight.airlineName} flight ${flight.flightNumber}${legWords(flight.oddsLeg)} has ${odds}${flight.leftNote ? ` ${flight.leftNote}` : ""}`;
}

/**
 * The undated page's search description: the usual answer, never the next
 * departure's. A search engine may show it for weeks, so it names no one
 * flight's day or plane, opens with no yes or no that a swap or a new delivery
 * could undo, and gives the month its figure is from. The rules and figures are
 * usualAnswer's. `max`: the invitation shortens until the whole of it fits.
 */
export function usualDescription(
  flight: FlightFacts,
  timing: AircraftTiming,
  shortName: string,
  nowSec: number,
  max: number
): string {
  const said = lastingAnswer(flight, nowSec);
  // A date brings a partner's flight no answer, so none is asked for.
  if (flight.typeRule?.partner) return said;
  // On a number partners fly too, that comes before how to use the site.
  const more = oddsPartnerNote(flight) ? [PARTNER_TOO] : dateInvites(timing, shortName);
  const whole = more.map((sentence) => `${said} ${sentence}`);
  return whole.find((d) => d.length <= max) ?? said;
}

function lastingAnswer(flight: FlightFacts, nowSec: number): string {
  const fn = flight.flightNumber;
  const month = longMonth(nowSec);
  const inMonth = (sentence: string) => `${sentence.replace(/\.$/, "")}, as of ${month}.`;
  const usual = usualAnswer(flight);
  const { prediction: pred, typeRule: rule } = flight;
  if (usual.basis === "flight_history" && pred) {
    return inMonth(
      `${flight.airlineName} flight ${fn}${legWords(flight.oddsLeg)} has ${flightShare(pred.probability, fn)}`
    );
  }
  if (usual.basis === "aircraft" && rule) {
    if (rule.partner) return partnerWifi(fn);
    // The page's whole account of the aircraft runs past any description.
    if (rule.probability === null)
      return `Starlink on ${fn} depends on the aircraft that flies it.`;
    // Never a bare 0%: it reads as a verdict on every date to come.
    return inMonth(
      rule.probability <= 0
        ? `${fn} usually flies aircraft without Starlink`
        : aircraftChance(rule.probability, fn)
    );
  }
  if (usual.basis === "band" && rule) {
    const band = bandLabel(rule.label);
    if (rule.unseen) {
      // The day it was last seen dates it.
      return `${unseenLead(fn, rule.unseen, nowSec)}. ${ifItStillFlies(band)}`;
    }
    // "Usually": the number implies the type, and a swap can bring another.
    if (typeSettled(flight)) {
      return inMonth(
        `${fn} usually flies ${band} aircraft, ${usual.kind === "yes" ? "and every one has" : "which don't have"} Starlink`
      );
    }
    // The airline's own chart brings its own date.
    if (rule.fleetWide?.per) return usual.sentence;
  }
  // The records' own month dates it.
  if (usual.basis === "estimate" && pred?.rest) return usual.sentence;
  return inMonth(usual.sentence);
}
