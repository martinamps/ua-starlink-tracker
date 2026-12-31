/**
 * The undated flight page's opening when the next departure's aircraft is
 * already assigned and its Wi-Fi settled. Assistants and crawlers quote this
 * sentence with nothing around it, so it carries everything that keeps it
 * true alone: the flight, the departure's date and airports, the tail, and
 * the time the assignment was last seen. When the number is expected to fly
 * sooner on a plane we have no answer for, or its sooner flight is listed as
 * cancelled (types.ts, UnheldDeparture), it opens with that departure instead,
 * and the assigned one follows under its date. An aircraft no list of ours names (AssignedDeparture.byType) opens
 * with its type's count in the same frame: the share as the word, the count
 * after the aircraft.
 */
import { aircraftName } from "../../airlines/aircraft-families";
import { answerPath } from "../../client/answer-path";
import { UNCONFIRMED_ADVICE, cancelledClause, cancelledDoubt } from "../../client/flight-answer";
import { article } from "../../utils/grammar";
import {
  capitalize,
  monthDay,
  sharePhrase,
  utcDateTime,
  utcDayTime,
  zonedDeparture,
  zonedLongDate,
  zonedShortDate,
} from "../ui/format";
import type { AssignedDeparture, FlightFacts, UnheldDeparture } from "./types";

/** What an assigned plane's answer is worded from, whichever read named it. */
export type NamedPlane = Pick<
  AssignedDeparture,
  | "hasStarlink"
  | "verified"
  | "basis"
  | "listing"
  | "unconfirmed"
  | "tail"
  | "aircraft"
  | "wifi"
  | "ahead"
> & { byType?: { probability: number; counted: string } };

/** `short` where no listingClause follows, so the phrase says it all. */
function aircraftPhrase(a: NamedPlane, short = false): string {
  const name = a.aircraft ? aircraftName(a.aircraft) : "aircraft";
  const plane = `${article(name)} ${name}`;
  // The type's count, said after it, is what this page holds of its Wi-Fi.
  if (a.byType) return plane;
  if (a.hasStarlink) {
    // The airline's site shows no Wi-Fi, so no check stands behind this yes.
    if (a.basis?.by === "type")
      return `${plane} (every ${a.basis.airline} ${name} has Starlink Wi-Fi)`;
    if (a.basis) return `${plane} on our list of Starlink aircraft`;
    if (a.listing && !short) return plane;
    return a.verified
      ? `${plane} with Starlink Wi-Fi`
      : `${plane} listed with Starlink Wi-Fi that we have not verified yet`;
  }
  if (a.unconfirmed) {
    if (!short) return plane;
    const read = a.wifi === "no" ? "no Wi-Fi" : a.wifi && a.wifi !== "non-Starlink" ? a.wifi : null;
    return `${plane} listed with Starlink that our check ${read ? `read as ${read}` : "did not confirm"}`;
  }
  if (a.wifi === "no") return `${plane} with no Wi-Fi`;
  if (!a.wifi || a.wifi === "non-Starlink") return `${plane} without Starlink Wi-Fi`;
  return `${plane} with ${a.wifi} Wi-Fi, not Starlink`;
}

/** The listing's own sentences, after the one that names its plane. */
const listingClause = (a: NamedPlane) =>
  a.unconfirmed ? ` ${a.unconfirmed} ${UNCONFIRMED_ADVICE}` : a.listing ? ` ${a.listing}` : "";

/** The words that open the page in place of an answer (see unheldAnswer). */
const unheldWord = (u: UnheldDeparture, noneYet = false) =>
  u.named ? "Not answered here" : noneYet ? "Not yet" : "Not known yet";

/**
 * Why the page opens on this departure without an answer. Its time is not
 * given: it is that day's own only when `scheduled`, and the list below says
 * which. A day read from other days' times has no schedule, so the sentence
 * never claims that the number flies on it.
 */
function unheldReason(u: UnheldDeparture): string {
  if (u.origin === null) {
    return u.sameDayLeg
      ? "it may make another departure that day, and we have no schedule or aircraft for one"
      : "its route varies by day, and we have no schedule or aircraft for this one";
  }
  if (u.named) return "that day's page says what we know of its aircraft";
  return u.scheduled ? "we have no aircraft for it" : "we have no schedule or aircraft for it";
}

/** The leg a departure's own check asks about; none where no route is settled. */
export function unheldLeg(
  u: Pick<UnheldDeparture, "origin" | "destination" | "sameDayLeg">
): { origin: string; destination: string } | undefined {
  const { origin, destination } = u;
  return origin && destination ? { origin, destination } : u.sameDayLeg;
}

/** "IAD to GSP": a found leg's place in the lines. */
export const legCodes = (l: { origin: string; destination: string }) =>
  `${l.origin} to ${l.destination}`;

/** That day's check, for the leg the opening names: without the leg the
 * dated page answers the day's other, held, leg and looks nothing up. A day
 * named with no route asks about the day, or, where we hold another of its
 * departures, about the leg its airport last flew. */
export function unheldDateHref(flightNumber: string, u: UnheldDeparture): string {
  const leg = unheldLeg(u);
  return answerPath({
    f: flightNumber,
    d: u.date,
    ...(leg ? { o: leg.origin, a: leg.destination } : {}),
  });
}

/** "UA837 from SFO to NRT on Friday, December 25, 2026": the departure as the
 * opening names it, before and after its plane is found. */
export function unheldOn(
  flightNumber: string,
  u: Pick<UnheldDeparture, "origin" | "destination" | "expected" | "zone">
): string {
  const leg = u.origin === null ? "" : ` from ${u.origin} to ${u.destination}`;
  return `${flightNumber}${leg} on ${zonedLongDate(u.expected, u.zone)}`;
}

/**
 * The words the page opens with, set apart as its answer, where the number is
 * expected to fly before the assigned departure on a plane we have no answer
 * for: they name that flight and day and say we do not know, or that it is
 * cancelled, so a later departure's yes is never the first word read at the
 * gate.
 */
export function unheldAnswer(
  flight: Pick<FlightFacts, "flightNumber">,
  u: UnheldDeparture,
  noneYet = false
): string {
  const on = unheldOn(flight.flightNumber, u);
  return u.cancelled
    ? `${on} ${cancelledClause([u.cancelled])}`
    : `${unheldWord(u, noneYet)} for ${on}`;
}

/** unheldAnswer in its whole sentence: why we do not know, or whom to ask
 * about a cancelled flight. `noneYet`: that day's own page says NONE_YET, by
 * the airline's count, whichever plane flies. */
export function unheldSentence(
  flight: Pick<FlightFacts, "flightNumber" | "airlineName">,
  u: UnheldDeparture,
  noneYet = false
): string {
  const answer = unheldAnswer(flight, u, noneYet);
  if (!u.cancelled) {
    const reason = unheldReason(u);
    return noneYet && !u.named
      ? `${answer}, by the airline's own count. ${capitalize(reason)}.`
      : `${answer}: ${reason}.`;
  }
  return [`${answer}.`, cancelledDoubt([u.cancelled]), `Check with ${flight.airlineName}.`]
    .filter(Boolean)
    .join(" ");
}

/** The assigned aircraft's verdict: the word firmLead opens with when no
 * sooner departure takes its place. */
export const firmAnswer = (a: NamedPlane) =>
  a.byType
    ? typeWord(a.byType.probability)
    : a.hasStarlink
      ? a.ahead?.unsure
        ? "Planned"
        : a.verified
          ? "Yes"
          : // Our checks can settle a United plane; no check settles the others'.
            a.basis
            ? "Likely yes"
            : "Probably"
      : a.unconfirmed
        ? "Not confirmed"
        : a.ahead?.unsure
          ? "Not so far"
          : "No";

/** The airline's count for the type, as the dated answer words it: a type
 * with none connected is "not yet", never our own no. */
const typeWord = (p: number) => (p <= 0 ? "Not yet" : `${capitalize(sharePhrase(p))} chance`);

/** The airline's own count has no aircraft of the type connected. */
export const NONE_YET = "No Starlink yet";

/**
 * firmAnswer beside a day's name, where no sentence follows to explain it: a
 * bare "Planned" or "Not so far" would leave the reader to guess at what. An
 * answer hours ahead says that it is today's plan and no promise.
 */
export function dayWord(a: NamedPlane): string {
  if (a.byType) return a.byType.probability <= 0 ? NONE_YET : firmAnswer(a);
  if (!a.ahead) return firmAnswer(a);
  if (a.ahead.unsure) {
    return a.hasStarlink ? "Starlink planned for now" : "No Starlink plane so far";
  }
  return `${firmAnswer(a)}, as ${a.ahead.oldRead ? `of ${monthDay(a.ahead.oldRead)}` : "planned now"}`;
}

/** What the opening says in unheldSentence's place once a look-up has named
 * the plane: the same departure, with the answer where "Not known yet" stood.
 * `on` is unheldOn's. A type's count is the API's own sentence, which names
 * the plane. */
export function foundOpening(on: string, a: NamedPlane): { verdict: string; why: string } {
  if (a.byType) {
    const word = a.byType.probability <= 0 ? firmAnswer(a) : `${firmAnswer(a)} of Starlink`;
    return { verdict: `${word} for ${on}`, why: `: ${a.byType.counted}` };
  }
  return {
    verdict: `${firmAnswer(a)} for ${on}`,
    why: `: it is assigned ${a.tail}, ${aircraftPhrase(a)}.${listingClause(a)}`,
  };
}

export function firmLead(
  flight: FlightFacts,
  a: AssignedDeparture,
  unheld?: UnheldDeparture | null,
  /** What the page says of `unheld`, where that is more than unheldSentence. */
  opening?: string
): string {
  const on = zonedLongDate(a.departure, a.departureZone);
  const counted = a.byType ? ` ${a.byType.counted}` : "";
  if (unheld) {
    // The opening has just named the leg and the year; only what differs is
    // said again, and the leg where a day shown has another.
    const oneLeg = !flight.days?.some((d) => d.departures.length > 1);
    const leg =
      oneLeg && unheld.origin === a.origin && unheld.destination === a.destination
        ? ""
        : ` from ${a.origin} to ${a.destination}`;
    const year = zonedLongDate(unheld.expected, unheld.zone).slice(-6);
    const day = on.endsWith(year) ? on.slice(0, -6) : on;
    return `${opening ?? unheldSentence(flight, unheld)} On ${day}, ${flight.flightNumber}${leg} is assigned ${a.tail}, ${aircraftPhrase(a)}, as of ${utcDateTime(a.seenAt)}.${counted}${listingClause(a)}`;
  }
  return `${firmAnswer(a)}: as of ${utcDateTime(a.seenAt)}, ${flight.airlineName} flight ${flight.flightNumber} from ${a.origin} to ${a.destination} on ${on} is assigned ${a.tail}, ${aircraftPhrase(a)}.${counted}${listingClause(a)}`;
}

/** Said once, right under the lead: the one thing that can make it wrong. A
 * answer hours ahead says its own (AssignedDeparture.ahead) in its place. */
export const SWAP_CAVEAT =
  "Aircraft can be swapped before departure, so check your date again on the day you fly.";

const SWAP_NOTE = "Aircraft can be swapped before departure.";

/**
 * The same answer for the share text (og:description) of a page that opens
 * with firmLead: the answer word, the tail and the aircraft phrase are
 * firmLead's own, so the preview and the page cannot disagree. A preview is
 * kept for days, so it stays dated twice (when the assignment was seen, and
 * the departure's day) and is true however late it is read. The search
 * description is kept for weeks, where one day's answer is true but of no more
 * use: it gives the usual one (usual.ts, usualDescription). Dates are short
 * to fit `max`, and the swap note is added only when the whole of it fits.
 * Where the page opens on a departure we hold no answer for, so does this:
 * that leg and day first, then the assigned one under its own date.
 */
export function firmDescription(
  flight: FlightFacts,
  a: AssignedDeparture,
  max: number,
  unheld?: UnheldDeparture | null
): string {
  if (unheld) return unheldDescription(flight, a, max, unheld);
  const said = (seen: string) =>
    `${firmAnswer(a)}: as of ${seen}, ${flight.flightNumber} ${a.origin}–${a.destination} on ${zonedShortDate(a.departure, a.departureZone)} is assigned ${a.tail}, ${aircraftPhrase(a, true)}.`;
  if (a.byType) {
    // The count is the answer, so every form keeps it: whole where it fits,
    // then its figures, then whose it is.
    const { counted, count } = a.byType;
    const forms = [
      `${said(utcDayTime(a.seenAt))} ${counted}`,
      `${said(monthDay(a.seenAt))} ${counted}`,
      ...(count ? [`${said(monthDay(a.seenAt))} ${countFigures(count)}`] : []),
      `${said(monthDay(a.seenAt))} By the count for its type.`,
    ];
    return forms.find((f) => f.length <= max) ?? forms[forms.length - 1];
  }
  const full = said(utcDayTime(a.seenAt));
  if (`${full} ${SWAP_NOTE}`.length <= max) return `${full} ${SWAP_NOTE}`;
  // A long aircraft name gives up the hour before it gives up its last words.
  return full.length <= max ? full : said(monthDay(a.seenAt));
}

/** "Alaska's count (Dec 8): 24 of 80 737 MAX 9s connected." Where our list
 * names every one the count has connected, it says so: that is why an
 * unlisted plane of the type reads "not yet". */
function countFigures(c: NonNullable<NonNullable<AssignedDeparture["byType"]>["count"]>): string {
  const head = `${c.airline}'s count (${monthDay(c.asOf)}): ${c.connected} of ${c.total}`;
  return c.named > 0 && c.connected <= c.named
    ? `${head} connected, all on our list.`
    : `${head} ${c.aircraft}${/\d$|[A-Z]$/.test(c.aircraft) ? "s" : ""} connected.`;
}

function unheldDescription(
  flight: FlightFacts,
  a: AssignedDeparture,
  max: number,
  unheld: UnheldDeparture
): string {
  // The year rides on the assigned date alone; the unheld day is at most two before it.
  const day = zonedDeparture(unheld.expected, unheld.zone).date;
  const word = unheldWord(unheld);
  const leg = shortLeg(flight, unheld);
  const why = unheld.named ? "see that date" : "no aircraft yet";
  const byType = a.byType
    ? ` (${typeWord(a.byType.probability).toLowerCase()}, by its type's count)`
    : "";
  const assigned = `${zonedShortDate(a.departure, a.departureZone)}: ${a.origin}–${a.destination} is assigned ${a.tail}, ${aircraftPhrase(a, true)}${byType}`;
  const seen = monthDay(a.seenAt);
  // Every form names the flight and both legs (the unheld one where a route
  // is named for it): the title beside it names the assigned leg alone. A
  // long aircraft phrase gives up the hour it was seen at, then the reason,
  // then the day it was seen, and nothing else.
  const off = unheld.cancelled && cancelledClause([unheld.cancelled]);
  const forms = off
    ? [
        `${leg} on ${day} ${off}. ${assigned}, as of ${utcDayTime(a.seenAt)}.`,
        `${leg} on ${day} ${off}. ${assigned}, as of ${seen}.`,
      ]
    : [
        `${word} for ${leg} on ${day}: ${why}. ${assigned}, as of ${utcDayTime(a.seenAt)}.`,
        `${word} for ${leg} on ${day}: ${why}. ${assigned}, as of ${seen}.`,
        `${word} for ${leg} on ${day}. ${assigned}, as of ${seen}.`,
        `${leg}, ${day}: ${word.toLowerCase()}. ${assigned}, as of ${seen}.`,
      ];
  return (
    forms.find((f) => f.length <= max) ??
    `${leg}, ${day}: ${off ? off.replace(/^is /, "") : word.toLowerCase()}. ${assigned}.`
  );
}

const shortLeg = (flight: FlightFacts, u: UnheldDeparture) =>
  u.origin === null ? flight.flightNumber : `${flight.flightNumber} ${u.origin}–${u.destination}`;

/**
 * The share text of a page that opens with a cancelled departure and
 * holds no assigned one after it. `usual`: the page's figure for other dates,
 * said when the whole of it fits.
 */
export function cancelledDescription(
  flight: FlightFacts,
  u: UnheldDeparture & { cancelled: { confirmed: boolean } },
  max: number,
  usual: string | null
): string {
  const said = `${shortLeg(flight, u)} on ${zonedShortDate(u.expected, u.zone)} ${cancelledClause([u.cancelled])}. Check with ${flight.airlineName}.`;
  const whole = usual ? `${said} ${usual}` : said;
  return whole.length <= max ? whole : said;
}
