/**
 * The lines at the top of an undated page that its own facts leave without an
 * answer, each with the page of that day, and leg, which it links to. That
 * page reads more of our rows than this one does (a look-up's stored no, the
 * airline's count, the day's odds), so the server asks it and the line says
 * the same (src/server/day-said.ts).
 */
import type { LegOdds } from "../../client/leg-odds";
import { zonedWallTimeSec } from "../../utils/airport-tz";
import { dayHref, isOpen } from "./day-list";
import { unheldDateHref } from "./firm-lead";
import { legDays, legLineHref, undatedLegs } from "./leg-answers";
import type { DayDeparture, FlightFacts, UnheldDeparture } from "./types";

export interface OpenLine {
  href: string;
  next: UnheldDeparture;
}

const NOON_MIN = 12 * 60;

/** A line's departure as the look-up asks for one. Where we expect none, noon
 * stands for its time, which only its date is read from. */
const asked = (
  date: string,
  zone: string,
  leg: { origin: string; destination: string } | null | undefined,
  d?: DayDeparture
): UnheldDeparture =>
  d?.unheld ?? {
    origin: leg?.origin ?? null,
    destination: leg?.destination ?? null,
    expected: d?.at ?? zonedWallTimeSec(date, NOON_MIN, zone),
    zone,
    date,
    scheduled: false,
    named: false,
  };

export function openLines(
  flight: FlightFacts,
  legOdds: readonly LegOdds[] | undefined,
  nowSec: number
): OpenLine[] {
  const fn = flight.flightNumber;
  const days = flight.days ?? [];
  const legs = undatedLegs(flight, legOdds, nowSec);
  const lines = legs
    ? legs.flatMap((l) =>
        legDays(l, days)
          .filter(({ word, d }) => !word && (!d || isOpen(d)))
          .map(({ date, zone, d }) => ({
            href: legLineHref(fn, l, date),
            next: asked(date, zone, l, d),
          }))
      )
    : days.flatMap((day) =>
        day.departures.length === 0
          ? // Its day's page would answer for the legs that this one wasn't asked about.
            day.leg === null
            ? []
            : [{ href: dayHref(fn, day), next: asked(day.date, day.zone, day.leg) }]
          : day.departures.filter(isOpen).map((d) => ({
              href: dayHref(fn, day, d),
              next: asked(
                day.date,
                day.zone,
                d.origin && d.destination ? { origin: d.origin, destination: d.destination } : null,
                d
              ),
            }))
      );
  // The sentences and the list below name these too, with or without a line.
  const unheld = (flight.unheld ?? [])
    .filter((u) => !u.cancelled)
    .map((u) => ({ href: unheldDateHref(fn, u), next: u }));
  return [...new Map([...unheld, ...lines].map((l) => [l.href, l])).values()];
}
