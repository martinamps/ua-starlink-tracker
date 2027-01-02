/**
 * The undated page's next departure, looked up where the page is open.
 *
 * Our tables often hold no plane for a number's next departure, and the page
 * then opens "Not known yet" (firm-lead.ts, unheldAnswer) with a link to that
 * day's page, whose own re-check looks the plane up. This makes the same
 * request from the page itself, once it is on a screen, and says in the
 * opening's own words what came back: a named plane, a number that only
 * Starlink aircraft fly, a cancelled flight, or a day the number isn't listed
 * on. Anything else, a refusal, a failure or odds without a plane, is null and
 * the page stays as it was sent.
 *
 * Bundled for the browser: keep the imports light.
 */
import type { AheadNote } from "../airlines/ahead-shares";
import { aircraftName, normalizeAircraftType } from "../airlines/aircraft-families";
import {
  NONE_YET,
  type NamedPlane,
  dayWord,
  foundOpening,
  legCodes,
  unheldAnswer,
  unheldLeg,
  unheldOn,
  unheldSentence,
} from "../components/check-flight/firm-lead";
import type { UnheldDeparture } from "../components/check-flight/types";
import { capitalize, flightPhrase, monthDay, zonedDeparture } from "../components/ui/format";
import { toIata } from "../utils/airport-code";
import {
  type AnswerContext,
  type AnswerTone,
  CHANGE_NOTE,
  type CheckFlightBody,
  type FlightAnswer,
  SHARE_LEAD,
  renderFlightAnswer,
} from "./flight-answer";
import { UNLIKELY } from "./usual-plane";
import { type AnswerKind, answerKind } from "./view-count";

/** What the page sends for the look-up; the rest of a dated page's context
 * goes into parts of its card that this page doesn't draw. */
export interface NextFlightAsk
  extends Pick<
    AnswerContext,
    | "flightNumber"
    | "daysOut"
    | "airlineName"
    | "listedStatus"
    | "wholeTypes"
    | "aheadShares"
    // Known to the server alone, which words a day's stored answer with them.
    | "assignedLeg"
    | "dayLegs"
    | "leftOn"
    | "unseen"
    | "usualPlane"
  > {
  next: UnheldDeparture;
}

export interface NextFlightAnswer {
  /** The opening's first words, set apart as "Not known yet for ..." was. */
  verdict: string;
  /** The same beside the day's name, in the lines above (dayWord). */
  word: string;
  /** The leg found, where the page was sent without one: "SFO to NRT". */
  leg?: string;
  /** The rest of their sentence, from its punctuation on. */
  why: string;
  kind: AnswerKind;
  /** That the plane named can still be swapped, as the day's own page says it:
   * with the share that change, for an answer hours ahead. */
  trust?: string;
  /** The departure's row in the list below: its own clock time, where the plane
   * was found with one on the day the row names, and the line under it. */
  row: { time?: string; state: string };
}

/** The word for an answer that differs by route, which the list below tells apart. */
export const EACH_ROUTE = "See below for each route";

/** As unheld-departures.ts: past this a departure is no longer to come. */
const GRACE_SEC = 3600;

/** The departure is still the next one; a tab can wait for days. */
export const stillNext = (next: UnheldDeparture, nowSec: number): boolean =>
  next.expected + GRACE_SEC > nowSec;

/** /api/check-flight's address for the departure: the date and leg that the
 * page's own link opens. */
export function nextFlightUrl({ flightNumber, next }: NextFlightAsk): string {
  const query = new URLSearchParams({ flight_number: flightNumber, date: next.date });
  const leg = unheldLeg(next);
  if (leg) {
    query.set("origin", leg.origin);
    query.set("destination", leg.destination);
  }
  return `/api/check-flight?${query}`;
}

interface Found {
  plane: NamedPlane;
  origin: string;
  destination: string;
  departure: number | null;
}

/** The answer for the day's legs that haven't left. The day's page answers for
 * all of them, and this opening is for the next departure alone. Null where
 * nothing is held for a leg still to come. */
function legsToCome(body: CheckFlightBody, nowSec: number): CheckFlightBody | null {
  const { hasStarlink } = body;
  const gone = (l: { departure_time?: number | null; left?: true }) =>
    !!l.left || (!!l.departure_time && l.departure_time + GRACE_SEC <= nowSec);
  const segments = body.fallback?.segments ?? [];
  const legs = body.legs ?? [];
  const all = [...(body.flights ?? []), ...segments, ...legs];
  if (typeof hasStarlink !== "boolean" || !all.some(gone)) return body;
  const flights = body.flights?.filter((f) => !gone(f)) ?? [];
  const coming = legs.filter((l) => !gone(l));
  const rest = { ...body, flights, legs: coming };
  if (hasStarlink && flights.length > 0) return rest;
  const no = { ...rest, hasStarlink: false };
  const planes = segments.filter((s) => !gone(s));
  if (planes.length > 0) return { ...no, fallback: { segments: planes } };
  const named = hasStarlink ? undefined : body.message?.match(ASSIGNED_NO)?.[3];
  if (named && !legs.some((l) => gone(l) && l.tail_number === named)) return no;
  // The planes it was given for have left: what it holds of the other legs.
  const others = coming.flatMap(({ tail_number, ...l }) =>
    l.hasStarlink === false && tail_number ? [{ ...l, tail_number }] : []
  );
  return others.length > 0 ? { ...no, fallback: { segments: others } } : null;
}

/** A no from our own schedule rows names its plane, and a leg asked for, in a sentence. */
const ASSIGNED_NO =
  /(?:([A-Z]{3}) → ([A-Z]{3}) )?is assigned to tail (\S+), verified as (.+?) WiFi/;

/** The sentence a plane that is listed and not confirmed carries, as NamedPlane's. */
function notConfirmed(body: CheckFlightBody, tail: string): { unconfirmed?: string } {
  const note = body.not_confirmed?.find((p) => p.tail_number === tail)?.note;
  return note ? { unconfirmed: note } : {};
}

const YES_TONES: ReadonlySet<AnswerTone> = new Set(["yes", "probably", "likely_yes"]);

/** The one plane on the one leg that a yes or no is about; null for an answer
 * over several, whose own headline tells them apart. */
function onePlane(ask: NextFlightAsk, body: CheckFlightBody, answer: FlightAnswer): Found | null {
  const ahead: { ahead?: AheadNote } = answer.ahead ? { ahead: answer.ahead } : {};
  if (YES_TONES.has(answer.tone) && body.flights?.length === 1) {
    const [f] = body.flights;
    const type = f.aircraft_type ?? null;
    const owner = type && ask.wholeTypes?.[normalizeAircraftType(type)];
    if (!f.tail_number) return null;
    return {
      plane: {
        ...ahead,
        hasStarlink: true,
        verified: body.confidence !== "likely",
        ...(body.listing ? { listing: body.listing.note } : {}),
        ...(ask.wholeTypes
          ? { basis: owner ? { by: "type", airline: owner } : { by: "list" } }
          : {}),
        tail: f.tail_number,
        aircraft: type,
        wifi: null,
      },
      origin: toIata(f.departure_airport),
      destination: toIata(f.arrival_airport),
      departure: f.departure_time ?? null,
    };
  }
  if ((answer.tone !== "no" && answer.tone !== "unconfirmed") || answer.noLegs) return null;
  const no = (tail: string, aircraft: string | null, wifi: string | null | undefined) => ({
    ...ahead,
    ...notConfirmed(body, tail),
    hasStarlink: false,
    verified: true,
    tail,
    aircraft,
    wifi: wifi?.trim() ? (/^none$/i.test(wifi.trim()) ? "no" : wifi.trim()) : null,
  });
  const segments = body.fallback?.segments ?? [];
  if (segments.length > 0) {
    const [s] = segments;
    if (segments.length > 1) return null;
    return {
      plane: no(s.tail_number, s.aircraft_model ?? null, s.verified_wifi),
      origin: toIata(s.origin),
      destination: toIata(s.destination),
      departure: s.departure_time ?? null,
    };
  }
  const said = body.message?.match(ASSIGNED_NO);
  if (!said) return null;
  const leg = ask.assignedLeg?.tail === said[3] ? ask.assignedLeg : null;
  return {
    plane: no(said[3], leg?.aircraft ?? null, said[4]),
    origin: said[1] ?? leg?.origin ?? "",
    destination: said[2] ?? leg?.destination ?? "",
    departure: leg?.departure_time ?? null,
  };
}

/** The answer as the day's own page draws it, without what only its card needs. */
function dayAnswer(ask: NextFlightAsk, body: CheckFlightBody, nowSec: number): FlightAnswer {
  const { next } = ask;
  return renderFlightAnswer(body, {
    ...ask,
    date: next.date,
    originZone: next.zone,
    nowSec,
    zoneFor: (airport) => (airport === next.origin ? next.zone : undefined),
    liveTv: null,
    watchEnabled: false,
    routePlannerEnabled: false,
    tailPages: false,
    host: "",
  });
}

/** The day's line where its page names no plane: the chance that page gives.
 * Null where it gives none. */
export function chanceWord(
  ask: NextFlightAsk,
  body: CheckFlightBody,
  nowSec: number
): string | null {
  const p = body.prediction;
  if (!p || typeof p.probability !== "number") return null;
  const { odds, firm, tone, unlikely } = dayAnswer(ask, body, nowSec);
  if (firm) return null;
  if (unlikely) return UNLIKELY;
  // The airline's own count has none connected: the page says "Not yet". By our
  // rule for the type, one that never gets it, it is a plain no.
  if (p.probability <= 0 && body.airline_count) return NONE_YET;
  if (p.probability <= 0 && body.confidence === "type") return "No";
  return odds && tone !== "unknown"
    ? `${capitalize(flightPhrase(p.probability, p.n_observations ?? 0))} chance`
    : null;
}

/** What to say in the opening's place, or null to leave the page as it is. */
export function nextFlightAnswer(
  ask: NextFlightAsk,
  sent: CheckFlightBody,
  nowSec: number
): NextFlightAnswer | null {
  const { next, flightNumber } = ask;
  const body = legsToCome(sent, nowSec);
  if (!body) return null;
  const answer = dayAnswer(ask, body, nowSec);
  const kind = answerKind(answer.tone, false);

  const off = body.cancelled || body.possibly_cancelled ? (body.cancelled_legs ?? []) : [];
  if (off.length > 0) {
    if (off.length > 1) {
      return {
        verdict: answer.headline,
        word: off.every((l) => l.confirmed) ? "Listed as cancelled" : "May be cancelled",
        why: `. Check with ${ask.airlineName}.`,
        kind,
        row: { state: "Cancelled: see that date" },
      };
    }
    const [{ origin, destination, confirmed = false }] = off;
    // The page was sent saying so: the look-up settled nothing.
    if (!confirmed && next.cancelled) return null;
    const leg = { ...next, origin, destination, named: false, cancelled: { confirmed } };
    const verdict = unheldAnswer(ask, leg);
    return {
      verdict,
      word: confirmed ? "Listed as cancelled" : "May be cancelled",
      why: unheldSentence(ask, leg).slice(verdict.length),
      kind,
      row: { state: confirmed ? "Listed as cancelled" : "May be cancelled" },
    };
  }

  if (body.not_listed) {
    const day = unheldOn(flightNumber, { ...next, origin: null, destination: null });
    return {
      verdict: `We find no ${day}`,
      word: `May not fly: next listed ${monthDay(body.not_listed.next, nowSec)}`,
      why: `: the schedule we read has it next on ${monthDay(body.not_listed.next, nowSec)}, so it may not fly that day. Check with ${ask.airlineName}.`,
      kind,
      row: { state: "Not on the schedule we read" },
    };
  }

  if (answer.firm) {
    const found = onePlane(ask, body, answer);
    if (!found) {
      return {
        verdict: answer.headline,
        word: EACH_ROUTE,
        why: ".",
        kind,
        trust: answer.ahead?.brief ?? CHANGE_NOTE,
        row: { state: "An aircraft is on record: see that date" },
      };
    }
    const { plane, origin, destination, departure } = found;
    const leg = origin && destination ? { origin, destination } : null;
    const own =
      departure !== null && origin === next.origin ? zonedDeparture(departure, next.zone) : null;
    const opening = foundOpening(
      unheldOn(flightNumber, { ...next, ...(leg ?? { origin: null, destination: null }) }),
      plane
    );
    const wifi = plane.hasStarlink
      ? "Starlink"
      : plane.unconfirmed
        ? "Not confirmed"
        : plane.wifi === "no"
          ? "no Wi-Fi"
          : !plane.wifi || plane.wifi === "non-Starlink"
            ? "not Starlink"
            : plane.wifi;
    return {
      ...opening,
      word: dayWord(plane),
      ...(leg ? { leg: legCodes(leg) } : {}),
      kind,
      trust: plane.ahead?.brief ?? CHANGE_NOTE,
      row: {
        ...(own && own.day === zonedDeparture(next.expected, next.zone).day
          ? { time: own.time }
          : {}),
        state: [plane.tail, plane.aircraft && aircraftName(plane.aircraft), wifi]
          .filter(Boolean)
          .join(" · "),
      },
    };
  }

  // Every aircraft that can fly the number has it: a yes that needs no plane.
  if (answer.tone === "yes") {
    return {
      verdict: answer.headline,
      word: "Yes",
      why: ".",
      kind,
      row: { state: "Every aircraft on it has Starlink" },
    };
  }

  // A plane that no list of ours names, answered by the airline's count for its type.
  const p = body.prediction?.probability;
  const said = body.message ?? "";
  if (body.assignment?.tail_number && p !== undefined && p < 1 && SHARE_LEAD.test(said)) {
    const { tail_number: tail } = body.assignment;
    const plane = {
      hasStarlink: false,
      verified: false,
      tail,
      aircraft: null,
      wifi: null,
      byType: { probability: p, counted: said.replace(SHARE_LEAD, "") },
    };
    return {
      ...foundOpening(unheldOn(flightNumber, next), plane),
      word: dayWord(plane),
      // As the undated page's own verdict counts one: none connected is a no.
      kind: p <= 0 ? "no" : "likely",
      trust: CHANGE_NOTE,
      row: { state: `${tail} · ${p <= 0 ? NONE_YET : "see that date"}` },
    };
  }
  return null;
}
