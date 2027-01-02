/**
 * The undated page's opening for a number that covers several flights ("legs",
 * client/leg-odds.ts) where one answer isn't true of them all: each leg in
 * flying order, with its next departure's own answer and day, and its odds for
 * the other days. It stands in place of firm-lead.ts's opening on one leg's
 * departure and of the number's one figure, which a traveller on another leg
 * would take as theirs.
 */
import { AHEAD_SHARES, noAhead, yesAhead } from "../../airlines/ahead-shares";
import { normalizeAirportCode } from "../../api/check-flight-core";
import { answerPath } from "../../client/answer-path";
import {
  type Cities,
  type LegOdds,
  coversFlights,
  legCities,
  legsApart,
} from "../../client/leg-odds";
import { UNLIKELY, usualPlaneBrief } from "../../client/usual-plane";
import { airportTimezone, localDateISO } from "../../utils/airport-tz";
import { LINK } from "../layout";
import { capitalize, flightPhrase } from "../ui/format";
import { DayName, DayWord, OtherDates, SAID, isOpen, wordOf } from "./day-list";
import { dayWord } from "./firm-lead";
import type {
  DayDeparture,
  DaySaid,
  FlightDay,
  FlightFacts,
  FlightUpcomingDeparture,
  UnheldDeparture,
} from "./types";

type Pair = { origin: string; destination: string };

interface NextAnswer {
  departure: number;
  zone: string | null | undefined;
  word: string;
}

export interface UndatedLeg extends LegOdds {
  /** The leg's next departure whose plane we know. */
  next?: NextAnswer;
  /** The one on a later day whose plane we know too. */
  after?: NextAnswer;
  /** One expected before it that we hold no answer for, or that is cancelled. */
  unheld?: UnheldDeparture;
}

const dayOf = ({ departure, zone }: NextAnswer) => (zone ? localDateISO(departure, zone) : null);

const same = (a: Pair, b: Pair) =>
  (normalizeAirportCode(a.origin) ?? a.origin) === b.origin &&
  (normalizeAirportCode(a.destination) ?? a.destination) === b.destination;

/** An assigned plane's answer in dayWord's words. */
function upcomingWord(u: FlightUpcomingDeparture, nowSec: number): string | null {
  // Its answer is worded as a count or not at all: the leg's own page has it.
  if (u.wifiLabel === "Not known") return null;
  const unconfirmed = u.wifiLabel === "Not confirmed" && !u.unread;
  // Scheduled on a plane of no type we know: it is on no list of ours, and its
  // day's page doesn't call it a no either.
  if (!u.starlink && !unconfirmed && u.airline && !u.aircraft_type) return null;
  // A stored no names no airline: it is the number's own.
  const ahead = (u.starlink ? yesAhead : noAhead)(u.airline ?? AHEAD_SHARES.airline, [u], nowSec);
  return dayWord({
    hasStarlink: u.starlink,
    verified: !u.probably && !u.likely,
    ...(u.likely ? { basis: { by: "list" as const } } : {}),
    ...(unconfirmed ? { unconfirmed: u.wifiLabel } : {}),
    tail: u.tail_number,
    aircraft: u.aircraft_type,
    wifi: null,
    ...(ahead ? { ahead } : {}),
  });
}

/**
 * The legs to open the undated page with, or null where one opening is true of
 * them all: each with the same answer next, or none with one, and odds alike.
 * Null too where the departure the page knows a plane for is on none of them,
 * a leg not flown before: no row would hold its answer.
 */
export function undatedLegs(
  flight: Pick<FlightFacts, "upcoming" | "nextAssigned" | "unheld" | "prediction">,
  odds: readonly LegOdds[] | undefined,
  nowSec: number
): UndatedLeg[] | null {
  if (!odds || odds.length < 2) return null;
  const { nextAssigned: a } = flight;
  if (a && !odds.some((l) => same(a, l))) return null;
  const legs = odds.map((l): UndatedLeg => {
    const unheld = flight.unheld?.find((u) => {
      const leg = u.origin === null ? u.sameDayLeg : u;
      return !!leg?.origin && !!leg.destination && same(leg as Pair, l);
    });
    const assigned: NextAnswer | null =
      a && same(a, l)
        ? {
            departure: a.departure,
            zone: a.departureZone,
            word: dayWord(a),
          }
        : null;
    const upcoming = flight.upcoming
      .filter((u) => same({ origin: u.departure_airport, destination: u.arrival_airport }, l))
      .flatMap((u): NextAnswer[] => {
        const word = upcomingWord(u, nowSec);
        return word ? [{ departure: u.departure_time, zone: u.departure_tz, word }] : [];
      })
      // Two planes on record for one day, with different answers, are none.
      .filter((u, _, all) => all.every((v) => dayOf(v) !== dayOf(u) || v.word === u.word));
    const next = assigned ?? upcoming[0];
    const after = next && upcoming.find((u) => (dayOf(u) ?? "") > (dayOf(next) ?? ""));
    return {
      ...l,
      ...(next ? { next } : {}),
      ...(after ? { after } : {}),
      ...(unheld ? { unheld } : {}),
    };
  });
  const words = new Set(legs.map((l) => `${l.unheld ? "sooner, then " : ""}${l.next?.word}`));
  const figure = flight.prediction?.probability;
  return words.size > 1 || (figure !== undefined && legsApart(figure, odds)) ? legs : null;
}

/** A leg's lines: its departure on each day the page shows (flight-days.ts),
 * or where it leaves on neither, the one we hold no plane for. Then its known
 * departures, up to two lines with an answer among them: the page's days start
 * with the number's next departure. Where that is another leg's, late on the
 * 24th, they end before this leg's tomorrow, the 26th, and a plane we know
 * would read as odds for "other dates". */
export function legDays(l: UndatedLeg, days: readonly FlightDay[]): LegDay[] {
  const own = airportTimezone(l.origin);
  const shown = days.flatMap(({ date, zone: first, departures }): LegDay[] => {
    // The day's own zone is that of its first departure, which may be another leg's.
    const zone = own ?? first;
    if (departures.length === 0) return [{ date, zone }];
    const d = departures.find(
      (d) => d.origin && d.destination && same({ origin: d.origin, destination: d.destination }, l)
    );
    if (d) return [{ date, zone, d }];
    return l.unheld?.date === date ? [{ date, zone, d: heldOut(l.unheld) }] : [];
  });
  const { unheld, next, after } = l;
  const lines: LegDay[] = shown.some((s) => s.d)
    ? shown
    : unheld
      ? [{ date: unheld.date, zone: unheld.zone, d: heldOut(unheld) }]
      : [];
  for (const known of [next, after]) {
    const date = known && dayOf(known);
    if (!date || !known.zone || lines.some((s) => s.date === date)) continue;
    if (lines.length > 1 && lines.some((s) => s.d?.answer || s.word)) break;
    lines.push({ date, zone: known.zone, word: known.word });
  }
  return lines.sort((a, b) => a.date.localeCompare(b.date));
}

/** The leg's own page, for a day or for all of them. */
export const legLineHref = (flightNumber: string, l: Pair, date?: string) =>
  answerPath({ f: flightNumber, d: date, o: l.origin, a: l.destination });

interface LegDay {
  date: string;
  zone: string;
  /** Absent for a day we hold nothing of the number for. */
  d?: DayDeparture;
  word?: string;
}

const heldOut = (u: UnheldDeparture): DayDeparture => ({
  at: u.expected,
  origin: u.origin,
  destination: u.destination,
  unheld: u,
});

export function LegAnswers({
  flightNumber,
  legs,
  days,
  daySaid,
  cities,
  lookedUp,
}: {
  flightNumber: string;
  legs: UndatedLeg[];
  days: readonly FlightDay[];
  daySaid?: Record<string, DaySaid>;
  cities: Cities;
  /** The departure the page looks up once it is on a screen: its words carry
   * the ids that src/client/entries/check-flight.ts writes the answer to. */
  lookedUp?: UnheldDeparture | null;
}) {
  return (
    <>
      <div data-legs className="mx-auto max-w-md text-left">
        <h2 className="font-display text-xl text-primary">
          <span className="inline-block">{coversFlights(flightNumber, legs)}</span>{" "}
          <span className="inline-block">Starlink on each:</span>
        </h2>{" "}
        <ul
          id="flight-days"
          className="mt-2 divide-y divide-subtle rounded-lg border border-subtle bg-surface"
        >
          {legs.map((l) => (
            <LegRow
              key={`${l.origin}-${l.destination}`}
              flightNumber={flightNumber}
              leg={l}
              lines={legDays(l, days)}
              daySaid={daySaid}
              cities={cities}
              lookedUp={l.unheld === lookedUp ? lookedUp : null}
            />
          ))}
        </ul>
      </div>{" "}
      <p className="mt-2 text-sm">
        <a href="#check-flight-form" className={LINK}>
          Choose your day
        </a>
      </p>
    </>
  );
}

const LINE = "mt-2 flex flex-wrap items-baseline gap-x-3";

function LegRow({
  flightNumber,
  leg: l,
  lines,
  daySaid,
  cities,
  lookedUp,
}: {
  flightNumber: string;
  leg: UndatedLeg;
  lines: LegDay[];
  daySaid?: Record<string, DaySaid>;
  cities: Cities;
  lookedUp?: UnheldDeparture | null;
}) {
  const odds = l.probability === null ? null : flightPhrase(l.probability, l.n_observations);
  const why = l.usualPlane ? `${capitalize(usualPlaneBrief(l.usualPlane))}.` : l.fewNote;
  return (
    <li data-leg={`${l.origin}-${l.destination}`} className="px-4 py-3">
      <a href={legLineHref(flightNumber, l)} rel="nofollow" className="group block">
        <span className="font-semibold text-accent group-hover:underline">
          {legCities(l, cities)}
        </span>{" "}
        <span className="text-sm text-secondary whitespace-nowrap">
          {`${l.origin} → ${l.destination}`}
        </span>
      </a>{" "}
      {lines.map(({ date, zone, d, word }) => {
        const asked = !!lookedUp && d?.unheld === lookedUp;
        const href = legLineHref(flightNumber, l, date);
        const open = !word && (!d || isOpen(d));
        const said = open ? daySaid?.[href] : undefined;
        const shown = said?.word ?? word ?? (d ? wordOf(d) : "Not known yet");
        return (
          // As in day-list.tsx: a kept copy of a day's yes or no is soon untrue.
          <div key={date} data-nosnippet className={LINE}>
            <DayName date={date} zone={zone} />
            {asked ? (
              <span
                id="next-flight"
                aria-live="polite"
                aria-atomic
                className={`${SAID} text-primary`}
              >
                <strong id="next-flight-word" className="font-semibold">
                  {shown}
                </strong>
                <span id="next-flight-why" />
              </span>
            ) : (
              <span className={SAID}>
                {open ? (
                  <DayWord href={href} date={date} said={said} short />
                ) : (
                  <strong className="font-semibold text-primary">{shown}</strong>
                )}
              </span>
            )}
          </div>
        );
      })}{" "}
      <div className={LINE}>
        {lines.length > 0 && <OtherDates />}
        <strong className={`${SAID} font-semibold text-primary`}>
          {l.usualPlane ? UNLIKELY : odds ? `${capitalize(odds)} chance` : "Not known"}
        </strong>
      </div>
      {why ? <p className="mt-1 text-sm text-muted text-pretty">{` ${why}`}</p> : null}
    </li>
  );
}
