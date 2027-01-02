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
import { answerPath } from "../../client/answer-path";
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
import { NONE_YET, dayWord, legCodes, unheldDateHref, unheldLeg } from "./firm-lead";
import type { DayDeparture, DaySaid, FlightDay, FlightFacts } from "./types";
import { typeSettled, usualAnswer } from "./usual";

/** A line we hold no answer for: what its day's own page says stands in it. */
export const isOpen = (d: DayDeparture) => !d.answer && !d.cancelled && !d.unheld?.cancelled;

/** The page of a line's day, for its leg where the day or the page has one. */
export function dayHref(fn: string, day: FlightDay, d?: DayDeparture): string {
  if (d?.unheld) return unheldDateHref(fn, d.unheld);
  const leg = day.departures.length > 1 && d?.origin && d.destination ? d : day.leg;
  return answerPath({
    f: fn,
    d: day.date,
    ...(leg?.origin && leg.destination ? { o: leg.origin, a: leg.destination } : {}),
  });
}

export function wordOf(d: DayDeparture): string {
  const off = d.cancelled ?? d.unheld?.cancelled;
  if (off) return off.confirmed ? "Listed as cancelled" : "May be cancelled";
  return d.answer ? dayWord(d.answer) : "Not known yet";
}

/** What we give for any date, where that is a figure or settled by the type;
 * null where it takes the sentence below the lines. */
export function otherDatesWord(flight: FlightFacts): string | null {
  const usual = usualAnswer(flight);
  if (flight.usualPlane) return usual.figure;
  if (usual.basis === "flight_history" && flight.prediction) {
    return `${capitalize(probPhrase(flight.prediction.probability))} Starlink odds`;
  }
  if (typeSettled(flight)) return usual.figure;
  const p = flight.typeRule?.probability ?? null;
  if (p === null) return null;
  // The airline's count has none of the type connected: a far day's page says "Not yet".
  if (p <= 0) return flight.typeRule?.aircraft ? NONE_YET : null;
  return p < 1 ? `${capitalize(sharePhrase(p))} chance` : null;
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
              <span className={SAID}>
                {day.departures.length === 0 &&
                  (() => {
                    const href = dayHref(fn, day);
                    return <DayWord href={href} date={day.date} said={flight.daySaid?.[href]} />;
                  })()}
                {day.departures.map((d) => {
                  const first = !!asked && d.unheld === asked;
                  const several = day.departures.length > 1;
                  const href = dayHref(fn, day, d);
                  const said = isOpen(d) ? flight.daySaid?.[href] : undefined;
                  // With no route on record, the leg that the line's page is asked about.
                  const pair = unheldLeg(d.unheld ?? d);
                  const leg = namesLeg && (pair || first) && (
                    <span
                      id={first ? "next-flight-leg" : undefined}
                      data-codes={first && pair ? legCodes(pair) : undefined}
                      className="block text-sm text-secondary"
                    >
                      {pair && routePlaceNames(pair.origin, pair.destination)}
                    </span>
                  );
                  return (
                    <span key={`${d.origin}${d.at}`} className="block [&+&]:mt-2">
                      {legFirst && leg}{" "}
                      {!first && isOpen(d) ? (
                        <DayWord href={href} date={day.date} said={said} short={several} />
                      ) : (
                        <strong
                          id={first ? "next-flight-word" : undefined}
                          className="block font-semibold text-primary"
                        >
                          {said?.word ?? wordOf(d)}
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
          <span className={SAID}>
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

const ROW = "flex flex-wrap items-baseline gap-x-3 px-4 py-2.5";
// Under the day where the line has no room beside it (a phone at twice the
// text size, where "Yes" broke after its second letter).
export const SAID = "min-w-0 grow basis-32";
// It grows to its text: "Wednesday" stays under 6rem in most systems' fonts,
// but takes 6.5rem in a wide one (DejaVu Sans, Verdana) and was cut in two.
const DAY = "min-w-24 shrink-0";

/** A line with no plane: what its day's page says, and a link to that page,
 * which looks the plane up, unless it has settled the day without one. */
export function DayWord({
  href,
  date,
  said,
  short,
}: {
  href: string;
  date: string;
  said?: DaySaid;
  short?: boolean;
}) {
  return (
    <>
      <strong className={`${short ? "" : "block "}font-semibold text-primary`}>
        {said?.word ?? "Not known yet"}
      </strong>
      {!said?.found && (
        <>
          {" "}
          <a href={href} rel="nofollow" className={`${LINK} whitespace-nowrap text-sm`}>
            {`Check ${short ? monthDay(date) : weekdayDate(date)}`}
          </a>
        </>
      )}
    </>
  );
}
