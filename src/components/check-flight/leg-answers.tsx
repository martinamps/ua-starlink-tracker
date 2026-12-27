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
import { flightPhrase, lowerFirst, zonedDeparture } from "../ui/format";
import { firmAnswer, unheldAnswer } from "./firm-lead";
import type { FlightFacts, FlightUpcomingDeparture, UnheldDeparture } from "./types";

type Pair = { origin: string; destination: string };

interface NextAnswer {
  departure: number;
  zone: string | null | undefined;
  word: string;
}

export interface UndatedLeg extends LegOdds {
  /** The leg's next departure whose plane we know. */
  next?: NextAnswer;
  /** One expected before it that we hold no answer for, or that is cancelled. */
  unheld?: UnheldDeparture;
}

const same = (a: Pair, b: Pair) =>
  (normalizeAirportCode(a.origin) ?? a.origin) === b.origin &&
  (normalizeAirportCode(a.destination) ?? a.destination) === b.destination;

/** An assigned plane's answer in firmAnswer's words. */
function upcomingWord(u: FlightUpcomingDeparture, nowSec: number): string | null {
  // Its answer is worded as a count or not at all: the leg's own page has it.
  if (u.wifiLabel === "Not known") return null;
  const measured = u.airline === AHEAD_SHARES.airline;
  const ahead = measured ? (u.starlink ? yesAhead : noAhead)([u], nowSec) : null;
  return firmAnswer({
    hasStarlink: u.starlink,
    verified: !u.probably,
    ...(u.wifiLabel === "Not confirmed" ? { unconfirmed: u.wifiLabel } : {}),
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
            word: firmAnswer(a),
          }
        : null;
    const [upcoming] = assigned
      ? []
      : flight.upcoming
          .filter((u) => same({ origin: u.departure_airport, destination: u.arrival_airport }, l))
          .flatMap((u): NextAnswer[] => {
            const word = upcomingWord(u, nowSec);
            return word ? [{ departure: u.departure_time, zone: u.departure_tz, word }] : [];
          });
    const next = assigned ?? upcoming;
    return { ...l, ...(next ? { next } : {}), ...(unheld ? { unheld } : {}) };
  });
  const words = new Set(legs.map((l) => `${l.unheld ? "sooner, then " : ""}${l.next?.word}`));
  const figure = flight.prediction?.probability;
  return words.size > 1 || (figure !== undefined && legsApart(figure, odds)) ? legs : null;
}

/** The unheld departure's words after its day: "not known yet", as the page's
 * opening on one departure says it, or that it is cancelled. */
const unheldWords = (u: UnheldDeparture) => {
  const [word, more] = unheldAnswer({ flightNumber: "|" }, u).split(" for |");
  if (more !== undefined) return lowerFirst(word);
  return u.cancelled?.confirmed ? "listed as cancelled" : "may be cancelled";
};

export function LegAnswers({
  flightNumber,
  legs,
  cities,
  lookedUp,
}: {
  flightNumber: string;
  legs: UndatedLeg[];
  cities: Cities;
  /** The departure the page looks up once it is on a screen: its words carry
   * the ids that src/client/entries/check-flight.ts writes the answer to. */
  lookedUp?: UnheldDeparture | null;
}) {
  return (
    <div data-legs className="mx-auto max-w-md text-left">
      <h2 className="font-display text-xl text-primary">
        <span className="inline-block">{coversFlights(flightNumber, legs)}</span>{" "}
        <span className="inline-block">Starlink on each:</span>
      </h2>{" "}
      <ul className="mt-2 divide-y divide-subtle border-y border-subtle">
        {legs.map((l) => (
          <LegRow
            key={`${l.origin}-${l.destination}`}
            flightNumber={flightNumber}
            leg={l}
            cities={cities}
            lookedUp={!!lookedUp && l.unheld === lookedUp}
          />
        ))}
      </ul>
    </div>
  );
}

function LegRow({
  flightNumber,
  leg: l,
  cities,
  lookedUp,
}: { flightNumber: string; leg: UndatedLeg; cities: Cities; lookedUp: boolean }) {
  const { next, unheld } = l;
  const odds = l.probability === null ? null : flightPhrase(l.probability, l.n_observations);
  const known = !!next || !!unheld;
  return (
    <li data-leg={`${l.origin}-${l.destination}`} className="py-3">
      <a
        href={answerPath({ f: flightNumber, o: l.origin, a: l.destination })}
        rel="nofollow"
        className="group block"
      >
        <span className="font-semibold text-accent group-hover:underline">
          {legCities(l, cities)}
        </span>{" "}
        <span className="text-sm text-secondary whitespace-nowrap">
          {`${l.origin} → ${l.destination}`}
        </span>
      </a>{" "}
      {unheld && (
        <p
          {...(lookedUp
            ? {
                id: "next-flight",
                "data-day": zonedDeparture(unheld.expected, unheld.zone).day,
                "aria-live": "polite",
                "aria-atomic": true,
              }
            : {})}
          className="text-primary"
        >
          {`${zonedDeparture(unheld.expected, unheld.zone).day}: `}
          <strong className="font-semibold">{unheldWords(unheld)}</strong>
          {lookedUp && <span id="next-flight-why" />}
        </p>
      )}{" "}
      {next && (
        <p className="text-primary">
          {`${zonedDeparture(next.departure, next.zone).day}: `}
          <strong className="font-semibold">{lowerFirst(next.word)}</strong>
          {(next.word === "Planned" || next.word === "Not so far") && ", can change"}
        </p>
      )}{" "}
      {odds && (
        <p className="text-primary">
          {known ? "Other days: " : "Chance: "}
          <strong className="font-semibold">{odds}</strong>
        </p>
      )}
      {!known && !odds && <p className="text-primary">Not known</p>}
    </li>
  );
}
