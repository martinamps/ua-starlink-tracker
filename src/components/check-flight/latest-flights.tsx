/**
 * A flight number's latest departures, one row each: the day, the leg where
 * the number flies more than one, the plane that flew it, or that it "was
 * assigned", and whether that plane has Starlink now. Beneath a forecast it is the forecast's
 * evidence, counted in a sentence; elsewhere it sits with the number's history.
 */
import React, { type ReactNode } from "react";
import { isPartnerNumber } from "../../airlines/partner-numbers";
import type { SiteConfig } from "../../airlines/registry";
import { notYet } from "../../airlines/united-checks";
import type { LatestFlight } from "../../api/latest-flights";
import { isoDateDaysAgo } from "../../database/sql/windows";
import { LEG_WEIGHTING } from "../../scripts/leg-estimate";
import { LINK, Section } from "../layout";
import { tailHref } from "../tail-link";
import { fmt, monthDay, weekdayName } from "../ui/format";

/** "3 of the last 8 UA1492 departures we saw were on a plane that has Starlink now."
 * A plane whose listing doesn't count yet is counted beside them, never as one
 * without Starlink. So is a departure we can't name the plane of, as its own
 * dated page says: the plane it was assigned counts on neither side. */
export function latestFlightsCount(fn: string, flights: readonly LatestFlight[]): string {
  const n = flights.length;
  const flew = flights.filter((f) => !f.assigned);
  const unsure = n - flew.length;
  if (unsure === n) {
    const last = n === 1 ? "last" : `last ${fmt(n)}`;
    return `We can't confirm which plane flew the ${last} ${fn} ${n === 1 ? "departure" : "departures"} we saw.`;
  }
  const k = flew.filter((f) => f.starlink).length;
  const guessed = flew.filter((f) => f.starlink && f.probably).length;
  const waits = flew.filter((f) => f.unconfirmed).length;
  if (n === 1) {
    if (waits === 1) {
      return `The last ${fn} departure we saw was on a plane whose Starlink isn't confirmed${notYet()}.`;
    }
    const has = k === 0 ? "doesn't have" : guessed > 0 ? "probably has" : "has";
    return `The last ${fn} departure we saw was on a plane that ${has} Starlink now.`;
  }
  const count = `${fmt(k)} of the last ${fmt(n)} ${fn} departures we saw ${k === 1 ? "was" : "were"} on a plane that`;
  const beside = [
    waits > 0
      ? `; ${fmt(waits)} ${waits === 1 ? "was" : "were"} on one not confirmed${notYet()}`
      : "",
    unsure > 0 ? `; for ${fmt(unsure)} we can't confirm which plane flew` : "",
  ].join("");
  if (guessed === 0) return `${count} has Starlink now${beside}.`;
  if (guessed === k) return `${count} probably has Starlink now${beside}.`;
  return `${count} has Starlink now, or probably has it (${fmt(guessed)})${beside}.`;
}

/** A departure listed was on a plane that our own reading says has no Starlink. */
export const latestSaysNo = (flights: readonly LatestFlight[]): boolean =>
  flights.some((f) => !f.starlink && !f.unconfirmed);

/**
 * Every listed departure is one the leg's odds weigh: one pair, and none
 * older than the predictor's window. A rarely flown leg lists older days,
 * and a number that changed routes can list its old pair's, which the odds
 * dropped. Dates are the origin's, so the cutoff keeps two days in hand.
 */
export function oddsWeighAll(flights: readonly LatestFlight[], nowSec: number): boolean {
  if (flights.length === 0) return false;
  const cutoff = isoDateDaysAgo(LEG_WEIGHTING.windowDays - 2, nowSec);
  const pair = `${flights[0].origin}-${flights[0].destination}`;
  return flights.every((f) => `${f.origin}-${f.destination}` === pair && f.date >= cutoff);
}

/** Under a forecast, what its odds weigh: "and earlier" only where the leg's
 * window holds more departures than the list shows. A new leg's list is all
 * of them, and older days past the window weigh nothing. */
export function oddsWeighNote(earlier: boolean): string {
  return earlier
    ? "The odds above weigh these and earlier departures, the latest most."
    : "The odds above weigh these departures, the latest most.";
}

export function LatestFlights({
  site,
  fn,
  flights,
  belowOdds,
  odds,
  earlierWeighed = false,
  noMayBeOld,
  nowSec,
  id = "latest-flights",
  className,
}: {
  site: SiteConfig;
  fn: string;
  flights: readonly LatestFlight[];
  /** Placed under a forecast: say how the two relate. */
  belowOdds: boolean;
  /** The odds themselves, on a page whose opening left them to this list. */
  odds?: ReactNode;
  /** The odds also weigh departures older than the listed ones. */
  earlierWeighed?: boolean;
  /** noMayBeOldNote's sentence, said where a row says no; absent where the page has said it. */
  noMayBeOld?: string;
  nowSec: number;
  /** A second copy that a page renders for another width takes its own id. */
  id?: string;
  className?: string;
}) {
  if (flights.length === 0) return null;
  const legOf = (f: LatestFlight) => `${f.origin} → ${f.destination}`;
  const legs = new Set(flights.map(legOf));
  // One count over the number's flights reads as each traveller's own. A leg
  // seen once, as a diversion or a charter's, is no flight of the number.
  const byLeg = [...legs].map((leg) => ({ leg, on: flights.filter((f) => legOf(f) === leg) }));
  const apart = legs.size > 1 && byLeg.every(({ on }) => on.length > 1);
  // Shared with partners, the number's route is often theirs, so each departure
  // of the airline's own names where it went.
  const namesLeg = isPartnerNumber(fn) || legs.size > 1;
  return (
    <Section title={`Latest ${fn} flights`} id={id} className={className}>
      <p className="mb-3 text-sm text-secondary text-pretty">
        {apart
          ? byLeg.map(({ leg, on }) => latestFlightsCount(`${fn} ${leg}`, on)).join(" ")
          : latestFlightsCount(fn, flights)}
        {odds ? (
          <span data-odds-note=""> {odds}</span>
        ) : (
          belowOdds && <span data-odds-note=""> {oddsWeighNote(earlierWeighed)}</span>
        )}
        {noMayBeOld && latestSaysNo(flights) && ` ${noMayBeOld}`}
      </p>
      <ul className="divide-y divide-subtle text-sm">
        {flights.map((f) => {
          const href = f.starlink ? tailHref(site, f.tail) : null;
          return (
            <React.Fragment key={`${f.date}-${f.origin}-${f.tail}`}>
              <li className="flex flex-wrap items-start justify-between gap-x-3 py-2 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1 basis-40">
                  <div className="text-primary">
                    {`${weekdayName(f.date).slice(0, 3)}, ${monthDay(f.date, nowSec)}`}
                    {namesLeg ? (
                      <span className="text-secondary">{` · ${f.origin} → ${f.destination}`}</span>
                    ) : null}
                  </div>{" "}
                  <div className="text-muted">
                    {f.assigned ? "was assigned " : ""}
                    {href ? (
                      <a href={href} className={`font-mono ${LINK}`}>
                        {f.tail}
                      </a>
                    ) : (
                      <span className="font-mono">{f.tail}</span>
                    )}
                    {f.type ? ` · ${f.type}` : ""}
                  </div>
                </div>{" "}
                <span
                  className={`shrink-0 whitespace-nowrap ${f.probably || (f.assigned && f.starlink) ? "text-secondary" : f.starlink ? "text-success" : "text-muted"}`}
                >
                  {f.probably
                    ? "Probably Starlink"
                    : f.starlink
                      ? "Starlink"
                      : f.unconfirmed
                        ? "Not confirmed"
                        : "No Starlink"}
                </span>
              </li>{" "}
            </React.Fragment>
          );
        })}
      </ul>
    </Section>
  );
}
