/**
 * A flight number's latest departures, one row each: the day, the leg where
 * the number flies more than one, the plane that flew it, or that it "was
 * assigned", and whether that plane has Starlink now. Beneath a forecast it is the forecast's
 * evidence, counted in a sentence; elsewhere it sits with the number's history.
 */
import React, { type ReactNode } from "react";
import { isPartnerNumber } from "../../airlines/partner-numbers";
import { listed } from "../../airlines/published-count";
import type { SiteConfig } from "../../airlines/registry";
import type { CoveredFlight, LatestFlight } from "../../api/latest-flights";
import { isoDateDaysAgo } from "../../database/sql/windows";
import { LEG_WEIGHTING } from "../../scripts/leg-estimate";
import { LINK, Section } from "../layout";
import { tailHref } from "../tail-link";
import { fmt, monthDay, weekdayName } from "../ui/format";

/** What we can't say yet of a plane that is neither a yes nor a no. Only one
 * that the sheet lists is told by its Starlink: of any other that hints at a yes. */
const openWords = ({ reads }: LatestFlight): string =>
  reads === "none"
    ? "Wi-Fi we haven't checked yet"
    : reads === "unsettled"
      ? "Wi-Fi we haven't confirmed yet"
      : "Starlink isn't confirmed yet";

/** "3 of the last 8 UA1492 departures we saw were on a plane that has Starlink now."
 * A plane whose listing doesn't count yet, or whose Wi-Fi we haven't checked, is
 * counted beside them, never as one without Starlink. So is a departure we
 * can't name the plane of, as its own dated page says: the plane it was
 * assigned counts on neither side. */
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
  const unchecked = flew.filter((f) => f.reads === "none").length;
  const waits = flew.filter((f) => f.unconfirmed).length - unchecked;
  if (n === 1) {
    if (flew[0].unconfirmed) {
      return `The last ${fn} departure we saw was on a plane whose ${openWords(flew[0])}.`;
    }
    const has = k === 0 ? "doesn't have" : guessed > 0 ? "probably has" : "has";
    return `The last ${fn} departure we saw was on a plane that ${has} Starlink now.`;
  }
  const count = `${fmt(k)} of the last ${fmt(n)} ${fn} departures we saw ${k === 1 ? "was" : "were"} on a plane that`;
  const beside = [
    waits > 0 ? `; ${fmt(waits)} ${waits === 1 ? "was" : "were"} on one not confirmed yet` : "",
    unchecked > 0 ? `; for ${fmt(unchecked)} we haven't checked the plane's Wi-Fi yet` : "",
    unsure > 0 ? `; for ${fmt(unsure)} we can't confirm which plane flew` : "",
  ].join("");
  if (guessed === 0) return `${count} has Starlink now${beside}.`;
  if (guessed === k) return `${count} probably has Starlink now${beside}.`;
  return `${count} has Starlink now, or probably has it (${fmt(guessed)})${beside}.`;
}

type LegFlights = { leg: string; on: readonly LatestFlight[] };

/** A count for each leg. Legs with one departure listed each, of which the
 * same is to be said, share a sentence: an island hopper's five stops had
 * five, alike but for the airports. */
export function latestFlightsCounts(fn: string, byLeg: readonly LegFlights[]): string {
  const alone = byLeg.filter(({ on }) => on.length === 1);
  return byLeg
    .flatMap(({ leg, on }) => {
      const same = latestFlightsCount(fn, on);
      const alike =
        on.length === 1 ? alone.filter((l) => latestFlightsCount(fn, l.on) === same) : [];
      if (alike.length < 2) return [latestFlightsCount(`${fn} ${leg}`, on)];
      return alike[0].leg === leg
        ? [lastOfEach(`${fn} ${listed(alike.map((l) => l.leg))}`, on[0])]
        : [];
    })
    .join(" ");
}

/** latestFlightsCount's words for one departure, of several legs' last ones. */
function lastOfEach(legs: string, f: LatestFlight): string {
  const departures = `last departures we saw of ${legs}`;
  if (f.assigned) return `We can't confirm which planes flew the ${departures}.`;
  if (f.unconfirmed) return `The ${departures} were on planes whose ${openWords(f)}.`;
  const have = !f.starlink ? "don't have" : f.probably ? "probably have" : "have";
  return `The ${departures} were on planes that ${have} Starlink now.`;
}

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
  covers = [],
  asked = covers,
  belowOdds,
  odds,
  earlierWeighed = false,
  nowSec,
  id = "latest-flights",
  className,
}: {
  site: SiteConfig;
  fn: string;
  flights: readonly LatestFlight[];
  /** The flights the number covers now, the listed one or more. */
  covers?: readonly CoveredFlight[];
  /** Those of them the page was asked about. */
  asked?: readonly CoveredFlight[];
  /** Placed under a forecast: say how the two relate. */
  belowOdds: boolean;
  /** The odds themselves, on a page whose opening left them to this list. */
  odds?: ReactNode;
  /** The odds also weigh departures older than the listed ones. */
  earlierWeighed?: boolean;
  nowSec: number;
  /** A second copy that a page renders for another width takes its own id. */
  id?: string;
  className?: string;
}) {
  if (flights.length === 0) return null;
  const legOf = (f: CoveredFlight | LatestFlight) => `${f.origin} → ${f.destination}`;
  const inList = new Set(flights.map(legOf));
  // As the page's opening names them, in flying order; then any it has left.
  const legs = new Set([...covers.map(legOf).filter((l) => inList.has(l)), ...inList]);
  // One count over the number's flights reads as each traveller's own. A leg
  // seen once, as a diversion or a charter's, is no flight of the number.
  const byLeg = [...legs].map((leg) => ({ leg, on: flights.filter((f) => legOf(f) === leg) }));
  // So does a count of one flight, unsaid, on a number that covers another.
  const several = covers.length > 1 || covers.some((c) => !inList.has(legOf(c)));
  const missing = asked.map(legOf).filter((l) => !inList.has(l));
  const regular = byLeg.filter(
    ({ leg, on }) => on.length > 1 || covers.some((c) => legOf(c) === leg)
  );
  const apart = several || (legs.size > 1 && regular.length > 0);
  const counted = regular.length > 0 ? regular : byLeg;
  // Shared with partners, the number's route is often theirs, so each departure
  // of the airline's own names where it went.
  const namesLeg = isPartnerNumber(fn) || several || legs.size > 1;
  return (
    <Section title={`Latest ${fn} flights`} id={id} className={className}>
      <p className="mb-3 text-sm text-secondary text-pretty">
        {apart ? latestFlightsCounts(fn, counted) : latestFlightsCount(fn, flights)}
        {missing.length > 0 && ` This list has no ${missing.join(" or ")} departures.`}
        {odds ? (
          <span data-odds-note=""> {odds}</span>
        ) : (
          belowOdds && <span data-odds-note=""> {oddsWeighNote(earlierWeighed)}</span>
        )}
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
