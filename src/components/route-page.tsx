import { Fragment } from "react";
import { type SiteConfig, siteAirline } from "../airlines/registry";
import type { RouteFlightBoard } from "../api/route-flights";
import { airportWithCode, routePairLabel } from "../utils/airport-places";
import { onDay, routePlannerPath } from "../utils/airport-renames";
import type { Link } from "./layout";
import { ButtonLink, Chip, LINK, PageHeader, PageShell, Section } from "./layout";
import {
  type RouteOutlookView,
  countSentence,
  directionSentence,
  followSentence,
} from "./outlook-copy";
import { RouteFlightsSection, type UnusedDate } from "./route-flights";
import { bestOddsRow, stillFlying, upcomingStarlink } from "./route-flights-copy";
import { fmt, monthDay, monthYear, pct, probTier } from "./ui/format";
import { Meter } from "./ui/meter";

interface RoutePageProps {
  site: SiteConfig;
  origin: string;
  destination: string;
  /** Every nonstop on the pair with its odds and next assigned plane. */
  board: RouteFlightBoard;
  /** The day asked for, where the board leaves it out. */
  unusedDate?: UnusedDate | null;
  /** The answer in one dated sentence (routeLead); null on a board filtered
   * to one day or with no nonstop. */
  lead?: string | null;
  /** Every marketing number seen on the pair, beyond the board's week. */
  flightNumbers?: string[];
  /** Those of them that have left it: the day we last saw each here, as
   * YYYY-MM-DD (numbersLeft). */
  numbersLeft?: ReadonlyMap<string, string>;
  /** The server's routeHasData answer for destination→origin; the reverse-leg
   * link renders only when that page serves. */
  reverseLinkable?: boolean;
  /** The pair's airports whose /routes/{airport} page serves. */
  airportLinks?: string[];
  /** The route's Starlink share by month and its types' install pace; absent
   * where we saw too few departures to state a month. */
  outlook?: RouteOutlookView | null;
  /** Where no nonstop is likely: the types they fly, with each type page's
   * count (app.ts routeTypeCounts). */
  typeCounts?: RouteTypeCount[];
  /** The nonstops fly types typeCounts has no room for. */
  moreTypes?: boolean;
  pageLinks?: Link[];
  currentPath?: string;
}

/** Is Starlink getting more common here: each full month's share of the
 * departures we saw, then the pace of the types that fly the route. */
function RouteOutlookSection({ outlook }: { outlook: RouteOutlookView }) {
  const direction = directionSentence(outlook);
  return (
    <Section
      id="trend"
      title="Starlink on this route, month by month"
      dek={`The share of departures we saw on a Starlink aircraft.${direction ? ` ${direction}` : ""}`}
    >
      <ul className="space-y-2 text-sm">
        {outlook.months.map((m) => (
          <li key={m.month} className="flex items-center gap-3">
            <span className="w-20 shrink-0 text-secondary">
              {monthYear(m.month)}
              {!m.complete && <span className="block text-xs text-muted">so far</span>}
            </span>
            <Meter
              share={m.share}
              className="flex-1"
              label={`${monthYear(m.month)}: ${pct(m.starlink, m.departures)}`}
            />
            <span className="w-24 shrink-0 text-right text-muted tabular-nums">
              <span className="text-primary">{pct(m.starlink, m.departures)}</span> of{" "}
              {fmt(m.departures)}
            </span>
          </li>
        ))}
      </ul>
      {outlook.types.map((t) => (
        <p key={t.short} className="mt-4 text-sm leading-relaxed text-secondary">
          {t.href ? (
            <a href={t.href} className={LINK}>
              {t.short}
            </a>
          ) : (
            <span className="text-primary">{t.short}</span>
          )}
          {`, ${pct(t.share, 1)} of these departures: `}
          {countSentence(t.outlook, "")} {followSentence(t)}
        </p>
      ))}
    </Section>
  );
}

/** A type a route's nonstops fly, with its /fleet/{slug} page's count. */
export interface RouteTypeCount {
  short: string;
  href: string;
  starlink: number;
  total: number;
}

/**
 * Why no nonstop is likely, in the fleet's numbers: "These nonstops fly the
 * 757 (0 of 61 have Starlink) and 777 (8 of 96)." Each type links its page.
 * It comes after the phone's own "None is likely" (PhoneConnections): read
 * before it, a type with many Starlink planes seems to deny that line.
 */
function RouteTypeCounts({
  types,
  one,
  more,
}: { types: RouteTypeCount[]; one: boolean; more: boolean }) {
  return (
    <p className="relative mx-auto -mt-3 mb-6 max-w-2xl text-center text-sm text-secondary text-pretty">
      {`${one ? "This nonstop" : "These nonstops"} ${more ? "mostly " : ""}${one ? "flies" : "fly"} the `}
      {types.map((t, i) => (
        <Fragment key={t.href}>
          {i > 0 && (i === types.length - 1 ? (types.length > 2 ? ", and " : " and ") : ", ")}
          <a href={t.href} className={LINK}>
            {t.short}
          </a>
          {` (${fmt(t.starlink)} of ${fmt(t.total)}${i === 0 ? " have Starlink" : ""})`}
        </Fragment>
      ))}
      .
    </p>
  );
}

/** A row we can answer for: odds of its own, or a plane assigned to a
 * departure that hasn't left. "Not enough history" and "Depends on aircraft"
 * rows have neither, and a plane we haven't checked answers nothing. */
function knownRow(f: RouteFlightBoard["flights"][number]): boolean {
  const a = f.assignment;
  return f.probability !== null || (a !== null && !a.past && a.starlink !== "unknown");
}

/**
 * A board with nonstops, none of them likely to have Starlink: no Starlink
 * plane assigned to a coming departure, no row's odds in the likely tier, and
 * at least one row we can answer for. There a traveller's next question is
 * whether a connection does better.
 */
export function noLikelyNonstop(board: RouteFlightBoard): boolean {
  return (
    board.flights.some(knownRow) &&
    upcomingStarlink(board).length === 0 &&
    !board.flights.some((f) => f.probability !== null && probTier(f.probability) === "likely")
  );
}

/** A board with nonstops and no row we can answer for: every one reads
 * "Not enough history" or "Depends on aircraft". "None is likely" would be a
 * guess there. */
export function nonstopOddsUnknown(board: RouteFlightBoard): boolean {
  return board.flights.length > 0 && !board.flights.some(knownRow);
}

/** Why we can't tell, in the board's own words: its rows' labels. */
export function unknownOddsSentence(board: RouteFlightBoard): string {
  const one = board.flights.length === 1;
  const head = one
    ? "We can't tell yet whether this nonstop has Starlink"
    : "We can't tell yet whether these nonstops have Starlink";
  const labels = new Set(board.flights.map((f) => f.odds_label));
  const only = labels.size === 1 ? [...labels][0] : null;
  if (only === "Not enough history")
    return `${head}: we haven't logged enough of ${one ? "its" : "their"} flights.`;
  if (only === "Depends on aircraft")
    return `${head}: it depends on which aircraft flies ${one ? "it" : "them"}.`;
  return `${head}: ${one ? "it has" : "none has"} odds yet.`;
}

/** The best nonstop's odds where they sit between unlikely and likely (40% to
 * 69%): there "none is likely" under "Best odds: 55%" read as a contradiction,
 * so the sentence gives the best figure instead. Null otherwise. The row is the
 * lead's own (bestOddsRow), so a departure already assigned a non-Starlink
 * plane never lends this line a figure the lead skipped. */
function bestMaybeLabel(board: RouteFlightBoard): string | null {
  const best = bestOddsRow(board);
  return best?.probability != null && probTier(best.probability) === "maybe"
    ? best.odds_label
    : null;
}

/** Nonstops with odds of their own beside ones without: "none is likely"
 * speaks only for the first, and a "Depends on aircraft" row may well fly a
 * Starlink plane. Null where every row can be told, or none can. */
export function mixedOddsSentence(board: RouteFlightBoard): string | null {
  const known = board.flights.filter(knownRow).length;
  const rest = board.flights.filter((f) => !knownRow(f));
  if (known === 0 || rest.length === 0) return null;
  const maybe = bestMaybeLabel(board);
  const head = maybe
    ? known === 1
      ? `The one nonstop we can tell about has ${maybe} Starlink odds.`
      : `The best of the ${fmt(known)} nonstops we can tell about has ${maybe} Starlink odds.`
    : known === 1
      ? "The one nonstop we can tell about isn't likely to have Starlink."
      : `None of the ${fmt(known)} nonstops we can tell about is likely to have Starlink.`;
  const one = rest.length === 1;
  const other = one ? "The other" : `The other ${fmt(rest.length)}`;
  const labels = new Set(rest.map((f) => f.odds_label));
  const only = labels.size === 1 ? [...labels][0] : null;
  if (only === "Depends on aircraft")
    return `${head} ${other} ${one ? "depends" : "depend"} on which aircraft flies ${one ? "it" : "them"}.`;
  if (only === "Not enough history")
    return `${head} For ${one ? "the other" : `the other ${fmt(rest.length)}`}, we haven't logged enough flights to tell.`;
  return `${head} ${other} ${one ? "has" : "have"} no odds yet.`;
}

/** Every nonstop can be told and none is likely. A lone nonstop is "this",
 * never "none of these". */
export function noneLikelySentence(board: RouteFlightBoard): string {
  const one = board.flights.length === 1;
  const maybe = bestMaybeLabel(board);
  if (!maybe)
    return one
      ? "This nonstop isn't likely to have Starlink."
      : "None of these nonstops is likely to have Starlink.";
  return one
    ? `This nonstop has ${maybe} Starlink odds.`
    : `The best of these nonstops has ${maybe} Starlink odds.`;
}

/** Every nonstop on the board has stopped flying the route, by the date of the
 * last one seen, or its number is on another route by the board's day; null
 * while any still flies, or with none listed. */
export function allStoppedSentence(board: RouteFlightBoard): string | null {
  const last = board.flights.map((f) => f.not_seen_since ?? "").sort();
  if (!last[0]) return null;
  // The move can be ahead, and one of them may have flown today.
  if (board.flights.some((f) => f.on_another_route_since)) {
    const on = board.date ? `on ${monthDay(board.date)}` : "now";
    return last.length === 1
      ? `We don't expect this flight number on this route ${on}. Another may fly it.`
      : `We don't expect these flight numbers on this route ${on}. Others may fly it.`;
  }
  const since = monthDay(last[last.length - 1]);
  return last.length === 1
    ? `We haven't seen this nonstop since ${since}.`
    : `We haven't seen any of these nonstops since ${since}.`;
}

/**
 * On a phone, where no nonstop is likely, or none can be told, the way to
 * connections comes straight after the answer. The page's own link to them
 * sits under the board and the month list, about two screens down at 390 px,
 * and a reader told "none" mostly stops there. A reader told "we can't tell"
 * has no nonstop to bet on either, and the planner may find a trip whose
 * legs have known odds. A board with both says each part, and so does one
 * whose nonstops have all stopped; the other answers speak only of those that
 * still fly. It keeps the board's day, which the planner reads. From `sm` up
 * the page is drawn as before. With no `href` the answer stands alone.
 */
function PhoneConnections({
  board: listed,
  href,
}: {
  board: RouteFlightBoard;
  href: string | null;
}) {
  const board = stillFlying(listed);
  const noneLikely = noLikelyNonstop(board);
  // Odds too low for a plane now flying the route say nothing of "none".
  const lagging = noneLikely && !!listed.odds_note;
  const answer = lagging
    ? null
    : noneLikely
      ? (mixedOddsSentence(board) ?? noneLikelySentence(board))
      : nonstopOddsUnknown(board)
        ? unknownOddsSentence(board)
        : allStoppedSentence(listed);
  if (!answer && !(lagging && href)) return null;
  return (
    <div id="phone-connections" className="mx-auto mb-6 w-full max-w-3xl text-center sm:hidden">
      <p className="text-sm text-secondary text-pretty">
        {[answer, href && "The planner ranks connections by how much of the trip is on Starlink."]
          .filter(Boolean)
          .join(" ")}
      </p>{" "}
      {href && (
        <ButtonLink
          {...onDay(href, board.date)}
          variant="secondary"
          className="mt-2 min-h-11 w-full"
        >
          Compare connections
        </ButtonLink>
      )}
    </div>
  );
}

const NumberChips = ({ numbers }: { numbers: readonly string[] }) => (
  <div className="flex flex-wrap gap-1.5">
    {numbers.map((fn) => (
      <Chip key={fn} size="sm" href={`/check-flight/${fn}`}>
        {fn}
      </Chip>
    ))}
  </div>
);

/**
 * Every number seen on the pair, those that have left it apart, by the month we
 * last saw them. United moves many numbers about monthly: counted against the
 * government's files, over half of those listed had left, on 85 of 100 pages.
 * They stay on the page, as the next move brings some back: just before one, up
 * to 8 of 100 flights of the week ahead were on a number listed as left.
 */
function FlightNumbersSection({
  numbers,
  left,
}: {
  numbers: readonly string[];
  left: ReadonlyMap<string, string>;
}) {
  const current = numbers.filter((fn) => !left.has(fn));
  const count = numbers.length - current.length;
  const months = new Map<string, string[]>();
  for (const fn of numbers) {
    const month = left.get(fn)?.slice(0, 7);
    if (month) months.set(month, [...(months.get(month) ?? []), fn]);
  }
  const earlier = (
    <>
      <p className="text-sm text-secondary text-pretty">
        {current.length > 0
          ? "Flight numbers often move to other routes. Last seen on this one in:"
          : `We no longer see ${count === 1 ? "this number" : "any of these"} on this route. Flight numbers often move to other routes, and others may fly this one now. Last seen here in:`}
      </p>{" "}
      <ul className="mt-3 space-y-3">
        {[...months]
          .sort(([a], [b]) => b.localeCompare(a))
          .map(([month, seen]) => (
            <li key={month} className="sm:flex sm:gap-3">
              <span className="mb-1.5 block w-20 shrink-0 text-sm text-muted sm:mb-0 sm:pt-1">
                {monthYear(month)}
              </span>{" "}
              <NumberChips numbers={seen} />
            </li>
          ))}
      </ul>
    </>
  );
  return (
    <Section id="flight-numbers" title="All flight numbers on this route">
      {current.length > 0 && <NumberChips numbers={current} />}
      {count > 0 &&
        (current.length > 0 ? (
          <details className="mt-3">
            <summary className="cursor-pointer py-3 text-sm text-accent hover:underline">
              {`Show ${fmt(count)} more we no longer see here`}
            </summary>{" "}
            {earlier}
          </details>
        ) : (
          earlier
        ))}
    </Section>
  );
}

/** /route-planner/{origin}/{destination}: the nonstop board, every number
 * flown on the pair, then the way back. */
export default function RoutePage({
  site,
  origin,
  destination,
  board,
  unusedDate = null,
  lead = null,
  flightNumbers = [],
  numbersLeft = new Map(),
  reverseLinkable = false,
  airportLinks = [],
  outlook = null,
  typeCounts = [],
  moreTypes = false,
  pageLinks,
  currentPath,
}: RoutePageProps) {
  // A code stays on its city's line: "Denver (DEN)" never breaks before the bracket.
  const pair = routePairLabel(origin, destination).replaceAll(" (", "\u00a0(");
  // Where an airline is answered by aircraft type, the planner lists nonstops alone.
  const plannerHref = siteAirline(site).flightHistoryModel
    ? `/route-planner?origin=${origin}&destination=${destination}`
    : null;
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader title={`Which ${pair} flights have Starlink?`} dek={lead ?? undefined} />
      <PhoneConnections board={board} href={plannerHref} />{" "}
      {typeCounts.length > 0 && (
        <RouteTypeCounts
          types={typeCounts}
          one={stillFlying(board).flights.length === 1}
          more={moreTypes}
        />
      )}{" "}
      <RouteFlightsSection
        board={board}
        path={routePlannerPath(origin, destination)}
        plannerHref={plannerHref}
        unusedDate={unusedDate}
      />
      {outlook && <RouteOutlookSection outlook={outlook} />}
      {flightNumbers.length > 0 && (
        <FlightNumbersSection numbers={flightNumbers} left={numbersLeft} />
      )}
      <section className="relative mx-auto mb-8 w-full max-w-3xl text-center">
        <p className="text-sm text-secondary">
          {reverseLinkable && (
            <a {...onDay(routePlannerPath(destination, origin), board.date)} className={LINK}>
              {destination} to {origin}
            </a>
          )}
          {plannerHref && (
            <>
              {reverseLinkable && " · "}
              <a {...onDay(plannerHref, board.date)} className={LINK}>
                Connections
              </a>
            </>
          )}
          {airportLinks.map((airport, i) => (
            <span key={airport}>
              {(i > 0 || reverseLinkable || plannerHref) && " · "}
              <a href={`/routes/${airport}`} className={LINK}>
                Starlink flights from {airportWithCode(airport)}
              </a>
            </span>
          ))}
        </p>
      </section>
    </PageShell>
  );
}
