/**
 * The undated flight page's opening when the next departure's aircraft is
 * already assigned and its Wi-Fi settled. Assistants and crawlers quote this
 * sentence with nothing around it, so it carries everything that keeps it
 * true alone: the flight, the departure's date and airports, the tail, and
 * the time the assignment was last seen. When the number is expected to fly
 * sooner on a plane we have no answer for (types.ts, UnheldDeparture), it
 * opens with that departure instead, and the assigned one follows under its
 * date. An aircraft no list of ours names (AssignedDeparture.byType) opens
 * with its type's count in the same frame: the share as the word, the count
 * after the aircraft.
 */
import { aircraftName } from "../../airlines/aircraft-families";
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

function aircraftPhrase(a: AssignedDeparture): string {
  const name = a.aircraft ? aircraftName(a.aircraft) : "aircraft";
  const plane = `${article(name)} ${name}`;
  // The type's count, said after it, is what this page holds of its Wi-Fi.
  if (a.byType) return plane;
  if (a.hasStarlink) {
    // The airline's site shows no Wi-Fi, so no check stands behind this yes.
    if (a.basis?.by === "type")
      return `${plane} (every ${a.basis.airline} ${name} has Starlink Wi-Fi)`;
    if (a.basis) return `${plane} on our list of Starlink aircraft`;
    return a.verified
      ? `${plane} with Starlink Wi-Fi`
      : `${plane} listed with Starlink Wi-Fi that we have not verified yet`;
  }
  if (a.wifi === "no") return `${plane} with no Wi-Fi`;
  if (!a.wifi || a.wifi === "non-Starlink") return `${plane} without Starlink Wi-Fi`;
  return `${plane} with ${a.wifi} Wi-Fi, not Starlink`;
}

/** The words that open the page in place of an answer (see firmAnswer). */
const unheldWord = (u: UnheldDeparture) => (u.named ? "Not answered here" : "Not known yet");

/**
 * What we hold of the departure the page opens on instead of an answer. Its
 * time is that day's own only when `scheduled`; another day's clock time does
 * not show the number flies that day, so the sentence says it has no schedule
 * for it and where the time comes from.
 */
function unheldReason(flight: FlightFacts, u: UnheldDeparture): string {
  const { time } = zonedDeparture(u.expected, u.zone);
  const that = `that day's ${flight.airlineName} flight ${flight.flightNumber}`;
  if (u.origin === null) {
    return u.sameDayLeg
      ? `we have no schedule, route or aircraft for another departure of ${that}, and the days we know do not settle whether it still makes one`
      : `we have no schedule or aircraft for ${that}, and it flies different routes on the days we know`;
  }
  if (u.named) {
    return `an aircraft is on record for ${that}, scheduled to leave ${u.origin} at ${time}, and that day's page says what we know of it`;
  }
  return u.scheduled
    ? `we have no aircraft for ${that}, scheduled to leave ${u.origin} at ${time}`
    : `we have no schedule or aircraft for ${that}, which leaves ${u.origin} at about ${time} on other days`;
}

/** That day's check, for the leg the opening names: without the leg the
 * dated page answers the day's other, held, leg and looks nothing up. A day
 * named with no route asks about the day, or, where we hold another of its
 * departures, about the leg its airport last flew. */
export function unheldDateHref(flightNumber: string, u: UnheldDeparture): string {
  const leg = u.origin === null ? u.sameDayLeg : { origin: u.origin, destination: u.destination };
  const base = `/check-flight/${flightNumber}/${u.date}`;
  return leg ? `${base}?origin=${leg.origin}&destination=${leg.destination}` : base;
}

/** "ROC to ORD on " before the day, or nothing where no route is named. */
const unheldLeg = (u: UnheldDeparture) =>
  u.origin === null ? "" : `${u.origin} to ${u.destination} on `;

/**
 * The words firmLead opens with; the page sets them apart as the answer. The
 * assigned aircraft's verdict, unless the number is expected to fly sooner on
 * a plane we have no answer for: then the opening names that leg and day and
 * says we do not know, so a later departure's yes is never the first word
 * read at the gate.
 */
export const firmAnswer = (a: AssignedDeparture, unheld?: UnheldDeparture | null) =>
  unheld
    ? `${unheldWord(unheld)} for ${unheldLeg(unheld)}${zonedLongDate(unheld.expected, unheld.zone)}`
    : a.byType
      ? typeWord(a.byType.probability)
      : a.hasStarlink
        ? a.ahead?.unsure
          ? "Planned"
          : a.verified
            ? "Yes"
            : "Likely yes"
        : a.ahead?.unsure
          ? "Not so far"
          : "No";

/** The airline's count for the type, as the dated answer words it: a type
 * with none connected is "not yet", never our own no. */
const typeWord = (p: number) => (p <= 0 ? "Not yet" : `${capitalize(sharePhrase(p))} chance`);

export function firmLead(
  flight: FlightFacts,
  a: AssignedDeparture,
  unheld?: UnheldDeparture | null
): string {
  const answer = firmAnswer(a, unheld);
  const on = zonedLongDate(a.departure, a.departureZone);
  const counted = a.byType ? ` ${a.byType.counted}` : "";
  if (unheld) {
    return `${answer}: ${unheldReason(flight, unheld)}. The next departure we have an answer for, from ${a.origin} to ${a.destination} on ${on}, is assigned ${a.tail}, ${aircraftPhrase(a)}, as of ${utcDateTime(a.seenAt)}.${counted}`;
  }
  return `${answer}: as of ${utcDateTime(a.seenAt)}, ${flight.airlineName} flight ${flight.flightNumber} from ${a.origin} to ${a.destination} on ${on} is assigned ${a.tail}, ${aircraftPhrase(a)}.${counted}`;
}

/** Said once, right under the lead: the one thing that can make it wrong. A
 * answer hours ahead says its own (AssignedDeparture.ahead) in its place. */
export const SWAP_CAVEAT =
  "Aircraft can be swapped before departure, so check your date again on the day you fly.";

const SWAP_NOTE = "Aircraft can be swapped before departure.";

/**
 * The same answer for the search description of a page that opens with
 * firmLead: the answer word, the tail and the aircraft phrase are firmLead's
 * own, so the snippet and the page cannot disagree. A search engine keeps a
 * snippet for days, so it stays dated twice (when the assignment was seen, and
 * the departure's day) and is true however late it is read. Dates are short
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
    `${firmAnswer(a)}: as of ${seen}, ${flight.flightNumber} ${a.origin}–${a.destination} on ${zonedShortDate(a.departure, a.departureZone)} is assigned ${a.tail}, ${aircraftPhrase(a)}.`;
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
  const leg =
    unheld.origin === null
      ? flight.flightNumber
      : `${flight.flightNumber} ${unheld.origin}–${unheld.destination}`;
  const why = unheld.named ? "see that date" : "no aircraft yet";
  const byType = a.byType
    ? ` (${typeWord(a.byType.probability).toLowerCase()}, by its type's count)`
    : "";
  const assigned = `${zonedShortDate(a.departure, a.departureZone)}: ${a.origin}–${a.destination} is assigned ${a.tail}, ${aircraftPhrase(a)}${byType}`;
  const seen = monthDay(a.seenAt);
  // Every form names the flight and both legs (the unheld one where a route
  // is named for it): the title beside it names the assigned leg alone. A
  // long aircraft phrase gives up the hour it was seen at, then the reason,
  // then the day it was seen, and nothing else.
  const forms = [
    `${word} for ${leg} on ${day}: ${why}. ${assigned}, as of ${utcDayTime(a.seenAt)}.`,
    `${word} for ${leg} on ${day}: ${why}. ${assigned}, as of ${seen}.`,
    `${word} for ${leg} on ${day}. ${assigned}, as of ${seen}.`,
    `${leg}, ${day}: ${word.toLowerCase()}. ${assigned}, as of ${seen}.`,
  ];
  return (
    forms.find((f) => f.length <= max) ?? `${leg}, ${day}: ${word.toLowerCase()}. ${assigned}.`
  );
}
