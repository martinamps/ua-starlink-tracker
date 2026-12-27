/**
 * The undated flight page's first lines: one per day, the day in front of its
 * answer, then the dates neither line is for. The sentences under them say the
 * same with the plane and the time it was seen.
 *
 * The server names each day by its weekday and date. "Today" and "Tomorrow"
 * are true for hours, and copies of this page are kept for weeks, so only the
 * open page says them, beside the date (src/client/day-words.ts).
 *
 * No answer here is green: of several days', the one in color was read first
 * by people who fly on another.
 */
import { Fragment } from "react";
import { routePlaceNames } from "../../utils/airport-places";
import { LINK } from "../layout";
import {
  capitalize,
  monthDay,
  probPhrase,
  sharePhrase,
  weekdayDate,
  weekdayName,
} from "../ui/format";
import { dayWord, unheldDateHref } from "./firm-lead";
import type { DayDeparture, FlightDay, FlightFacts } from "./types";
import { typeSettled, usualAnswer } from "./usual";

export function wordOf(d: DayDeparture): string {
  const off = d.cancelled ?? d.unheld?.cancelled;
  if (off) return off.confirmed ? "Listed as cancelled" : "May be cancelled";
  return d.answer ? dayWord(d.answer) : "Not known yet";
}

/** What we give for any date, where that is a figure or settled by the type;
 * null where it takes the sentence below the lines. */
export function otherDatesWord(flight: FlightFacts): string | null {
  const usual = usualAnswer(flight);
  if (usual.basis === "flight_history" && flight.prediction) {
    return `${capitalize(probPhrase(flight.prediction.probability))} Starlink odds`;
  }
  if (typeSettled(flight)) return usual.figure;
  const p = flight.typeRule?.probability ?? null;
  return p !== null && p > 0 && p < 1 ? `${capitalize(sharePhrase(p))} chance` : null;
}

export function DayList({
  flight,
  days,
  lookedUp,
}: {
  flight: FlightFacts;
  days: readonly FlightDay[];
  /** The page looks its first departure up itself: that answer is put here too. */
  lookedUp: boolean;
}) {
  const fn = flight.flightNumber;
  // Of two flights on a day, each is named before its answer, as the day is:
  // the first yes was read as both flights'. All lines then keep that order.
  const legFirst = days.some((d) => d.departures.length > 1);
  const namesLeg = legFirst || flight.routes.length > 1;
  const other = otherDatesWord(flight);
  const asked = lookedUp ? flight.unheld?.[0] : undefined;
  // Where every plane that flies the number is alike, a day with no plane held
  // has the answer that its own page gives. A plane looked up and logged for
  // the day is that page's to answer from.
  const settled = typeSettled(flight) ? usualAnswer(flight).figure : null;
  return (
    // Kept out of a search engine's snippet: the sentences below are the text
    // it may quote, and a kept copy of a day's yes or no is soon untrue.
    <div data-nosnippet>
      <ul
        id="flight-days"
        className="mx-auto max-w-md divide-y divide-subtle rounded-lg border border-subtle bg-surface text-left"
      >
        {days.map((day) => (
          <Fragment key={day.date}>
            <li className={ROW}>
              <DayName date={day.date} zone={day.zone} />
              <span className="min-w-0 flex-1">
                {day.departures.length === 0 &&
                  (settled ? (
                    <strong className="block font-semibold text-primary">{settled}</strong>
                  ) : (
                    <Unknown href={`/check-flight/${fn}/${day.date}`} date={day.date} />
                  ))}
                {day.departures.map((d) => {
                  const first = !!asked && d.unheld === asked;
                  const several = day.departures.length > 1;
                  const unknown =
                    !first && !d.answer && !d.cancelled && !d.unheld?.cancelled && !d.unheld?.named;
                  const word = unknown && settled ? settled : wordOf(d);
                  const places =
                    d.origin && d.destination && routePlaceNames(d.origin, d.destination);
                  const leg = namesLeg && (places || first) && (
                    <span
                      id={first && !places ? "next-flight-leg" : undefined}
                      className="block text-sm text-secondary"
                    >
                      {places}
                    </span>
                  );
                  const link = d.unheld
                    ? unheldDateHref(fn, d.unheld)
                    : `/check-flight/${fn}/${day.date}${several ? `?origin=${d.origin}&destination=${d.destination}` : ""}`;
                  return (
                    <span key={`${d.origin}${d.at}`} className="block [&+&]:mt-2">
                      {legFirst && leg}{" "}
                      {!first && word === "Not known yet" ? (
                        <Unknown href={link} date={day.date} short={several} />
                      ) : (
                        <strong
                          id={first ? "next-flight-word" : undefined}
                          className="block font-semibold text-primary"
                        >
                          {word}
                        </strong>
                      )}{" "}
                      {!legFirst && leg}
                    </span>
                  );
                })}
              </span>
            </li>{" "}
          </Fragment>
        ))}
        <li className={ROW}>
          <OtherDates />
          <span className="min-w-0 flex-1">
            {other && <strong className="block font-semibold text-primary">{other}</strong>}{" "}
            <a href="#check-flight-form" className={`${LINK} text-sm`}>
              Choose your day
            </a>
          </span>
        </li>
      </ul>
    </div>
  );
}

/** A line's day, as the server names it; the open page says "Today" (day-words.ts). */
export function DayName({ date, zone }: { date: string; zone: string }) {
  return (
    <>
      <span className={DAY}>
        <span data-day={date} data-zone={zone} className="block font-semibold text-primary">
          {weekdayName(date)}
        </span>{" "}
        <span className="block text-sm text-secondary">{monthDay(date)}</span>
      </span>
      <span className="sr-only">: </span>
    </>
  );
}

export function OtherDates() {
  return (
    <>
      <span className={DAY}>
        <span className="block font-semibold text-primary">Other dates</span>
      </span>
      <span className="sr-only">: </span>
    </>
  );
}

const ROW = "flex items-baseline gap-3 px-4 py-2.5";
const DAY = "w-24 shrink-0";

export function Unknown({ href, date, short }: { href: string; date: string; short?: boolean }) {
  return (
    <>
      <strong className={`${short ? "" : "block "}font-semibold text-primary`}>
        Not known yet
      </strong>{" "}
      <a href={href} rel="nofollow" className={`${LINK} whitespace-nowrap text-sm`}>
        {`Check ${short ? monthDay(date) : weekdayDate(date)}`}
      </a>
    </>
  );
}
