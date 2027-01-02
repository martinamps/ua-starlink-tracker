/**
 * A /check-flight/{fn} permalink's crawlable substance: next departures, the
 * number's Starlink history, the routes it flies and its sibling numbers.
 */
import React, { type ReactNode } from "react";
import { aircraftName } from "../../airlines/aircraft-families";
import type { SiteConfig } from "../../airlines/registry";
import { toIata } from "../../utils/airport-code";
import { airportWithCode, routePlaceNames } from "../../utils/airport-places";
import { onDay, routePlannerPath } from "../../utils/airport-renames";
import { airportTimezone, departureDay } from "../../utils/airport-tz";
import { Chip, Eyebrow, LINK, Section, StatInline } from "../layout";
import { countSentence, followSentence } from "../outlook-copy";
import { flightsWeighed } from "../route-flights-copy";
import { tailHref, tailOrRowHref } from "../tail-link";
import { formatDuration, shortDate, zonedDeparture, zonedIsoDate } from "../ui/format";
import { unheldDateHref } from "./firm-lead";
import { LatestFlights } from "./latest-flights";
import { pageRoute } from "./page-leg";
import { sightingsHistory } from "./sightings";
import type {
  FlightFacts,
  FlightRouteFact,
  FlightUpcomingDeparture,
  UnheldDeparture,
} from "./types";

/**
 * The day of a row's newest evidence, YYYY-MM-DD. A departure has its own
 * (`last_seen_on`). The hour a schedule was read has the UTC day or the departure
 * airport's, whichever is earlier: on an evening in the United States UTC is
 * already at tomorrow, and from noon UTC so is Majuro.
 */
function lastSeenDay(r: FlightRouteFact): string | null {
  const sec = r.last_seen_at;
  if (!sec || sec * 1000 > Date.now()) return null;
  if (r.last_seen_on) return r.last_seen_on;
  const utcDay = zonedIsoDate(sec, "UTC");
  const airportDay = departureDay(toIata(r.departure_airport), sec);
  return airportDay < utcDay ? airportDay : utcDay;
}

export function FlightFactBlocks({
  site,
  flight,
  latestShown = false,
  latestOdds,
  day = null,
  account = null,
}: {
  site: SiteConfig;
  flight: FlightFacts;
  /** The page already printed the latest departures, under its forecast. */
  latestShown?: boolean;
  /** The odds for other dates, where the opening left them to that list. */
  latestOdds?: ReactNode;
  /** The day the page answers for, unless it's over: links to the route and to
   * its other flights keep it. */
  day?: string | null;
  /** The whole account of the aircraft behind the odds, where the opening gave
   * the short one (brief.ts). */
  account?: ReactNode;
}) {
  const fn = flight.flightNumber;
  const flown = flight.starlinkFlown ?? null;
  const hasHistory =
    flight.observedTotal > 0 ||
    flight.aircraftTypes.length > 0 ||
    flight.lastStarlink !== null ||
    flown !== null ||
    !!account;
  const pred = flight.prediction;
  const modelled = !!pred && pred.n_observations > 0;
  const checked = flight.observedTotal > 0;
  const last = flight.lastStarlink;
  // Our checks name the number and not the flight.
  const together =
    checked && (flight.covers?.length ?? 0) > 1
      ? ` ${flight.aircraftSite ? "The sightings" : "The checks"} count every route of ${fn} together.`
      : "";
  const sightings = sightingsHistory(flight);
  const routes = flight.routesFlown ?? flight.routes;
  const flownNow = routes.filter((r) => r.current);
  const seenEarlier = routes
    .filter((r) => !r.current)
    .map((r) => ({ r, day: lastSeenDay(r) ?? "" }))
    .sort((a, b) => b.day.localeCompare(a.day))
    .map(({ r }) => r);
  const siblingsOn = pageRoute(flight);
  const outlook = flight.typeOutlook ?? null;
  // A departure we have no answer for takes its place in the list, so the
  // list never reads as if the number's next flight were the first one held.
  const departures: Array<
    { at: number } & ({ held: FlightUpcomingDeparture } | { unheld: UnheldDeparture })
  > = [
    ...flight.upcoming.map((held) => ({ at: held.departure_time, held })),
    ...(flight.unheld ?? []).map((unheld) => ({ at: unheld.expected, unheld })),
  ].sort((a, b) => a.at - b.at);
  return (
    <>
      {flight.upcoming.length > 0 && (
        <Section title={`Next ${fn} departures`}>
          <ul className="divide-y divide-subtle text-sm">
            {departures.map((row) =>
              "unheld" in row ? (
                <UnheldRow
                  key={`unheld-${row.unheld.origin ?? "day"}-${row.at}`}
                  fn={fn}
                  d={row.unheld}
                  next={row.unheld === flight.unheld?.[0]}
                  state={flight.daySaid?.[unheldDateHref(fn, row.unheld)]?.found?.row.state}
                />
              ) : (
                <HeldRow key={`${row.held.tail_number}-${row.at}`} site={site} u={row.held} />
              )
            )}
          </ul>
        </Section>
      )}

      {hasHistory && (
        <Section title={`${fn} Starlink history`}>
          <div className="space-y-2 text-sm leading-relaxed text-secondary">
            {sightings && <p>{sightings + together}</p>}
            {!sightings && (modelled || checked) && (
              <p>
                {modelled && (
                  <>
                    Based on{" "}
                    {pred.n_planned ? (
                      flightsWeighed(pred.n_observations, pred.n_planned)
                    ) : (
                      <>
                        <StatInline n={pred.n_observations} /> {pred.old ? "older" : "recent"}{" "}
                        flight
                        {pred.n_observations === 1 ? "" : "s"}
                      </>
                    )}
                    {checked ? "; " : "."}
                  </>
                )}
                {checked && (
                  <>
                    Starlink found in <StatInline n={flight.observedStarlink} /> of{" "}
                    <StatInline n={flight.observedTotal} /> Wi-Fi checks
                    {flight.observedSince ? ` since ${shortDate(flight.observedSince)}` : ""}
                    {last ? (
                      <>
                        {" "}
                        (last <span className="font-mono">{last.tail}</span>,{" "}
                        {shortDate(last.checked_at)})
                      </>
                    ) : null}
                    .{together}
                  </>
                )}
              </p>
            )}{" "}
            {last && !checked && (
              <p>
                Last verified on Starlink: <span className="font-mono">{last.tail}</span>,{" "}
                {shortDate(last.checked_at)}.
              </p>
            )}{" "}
            {flown && (
              <>
                <StarlinkFlownLine site={site} flown={flown} />{" "}
              </>
            )}
            {flight.aircraftTypes.length > 0 && (
              <p>
                Aircraft seen on {fn}:{" "}
                {(
                  flight.aircraftTypeLinks ??
                  flight.aircraftTypes.map((label) => ({ label, href: null }))
                ).map((t, i) => (
                  <React.Fragment key={t.label}>
                    {i > 0 && ", "}
                    {t.href ? (
                      <a href={t.href} className="text-accent hover:underline">
                        {t.label}
                      </a>
                    ) : (
                      t.label
                    )}
                  </React.Fragment>
                ))}
                .
              </p>
            )}{" "}
            {outlook && (
              <p id="type-outlook">
                {countSentence(outlook.outlook, `${outlook.airline} ${outlook.short}s`)}{" "}
                {followSentence(outlook)}
              </p>
            )}{" "}
            {account && (
              <details data-account="">
                <summary className="cursor-pointer py-1">
                  How we worked out the answer above
                </summary>
                <p className="mt-1">{account}</p>
              </details>
            )}
          </div>
        </Section>
      )}

      {!latestShown && flight.latestFlights && flight.latestFlights.length > 0 && (
        <LatestFlights
          site={site}
          fn={fn}
          flights={flight.latestFlights}
          covers={flight.covers}
          asked={flight.coversAsked}
          belowOdds={false}
          odds={latestOdds}
          nowSec={Math.floor(Date.now() / 1000)}
        />
      )}

      {routes.length > 0 && (
        <Section title={`Routes ${fn} flies`}>
          <RouteRows routes={flownNow} day={day} />{" "}
          {seenEarlier.length > 0 && (
            <>
              {flownNow.length > 0 ? (
                <Eyebrow as="h3" className="mb-3 mt-5">
                  Seen earlier
                </Eyebrow>
              ) : (
                <p className="mb-3 text-sm text-muted">No current route found.</p>
              )}{" "}
              <RouteRows routes={seenEarlier} day={day} />{" "}
            </>
          )}
          {flight.airportLinks && flight.airportLinks.length > 0 ? (
            <p className="mt-3 text-sm text-secondary">
              {flight.airportLinks.map((airport, i) => (
                <React.Fragment key={airport}>
                  {i > 0 ? " · " : ""}
                  <a href={`/routes/${airport}`} className={LINK}>
                    Starlink flights from {airportWithCode(airport)}
                  </a>
                </React.Fragment>
              ))}
            </p>
          ) : null}
        </Section>
      )}

      {flight.siblings.length > 0 && siblingsOn && (
        <Section title={`Other ${siblingsOn.origin} → ${siblingsOn.destination} flights`}>
          <div className="flex flex-wrap gap-2">
            {flight.siblings.map((s) => (
              <Chip
                key={s}
                href={`/check-flight/${s}${day ? `/${day}` : ""}`}
                rel={day ? "nofollow" : undefined}
              >
                {s}
              </Chip>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}

/** A route with a departure to come says so and gives no day: it may not have
 * flown yet, and "last seen" today would read as if it had. */
function RouteRows({ routes, day }: { routes: FlightRouteFact[]; day: string | null }) {
  if (routes.length === 0) return null;
  return (
    <ul className="divide-y divide-subtle text-sm">
      {routes.map((r) => {
        const seenDay = lastSeenDay(r);
        const seen =
          r.current === "scheduled"
            ? "On the current schedule"
            : seenDay && `Last seen ${shortDate(seenDay)}`;
        const places = routePlaceNames(r.departure_airport, r.arrival_airport);
        return (
          <React.Fragment key={`${r.departure_airport}-${r.arrival_airport}`}>
            <li className="flex flex-wrap items-start justify-between gap-x-3 py-2 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1 basis-40">
                <div className={r.current ? "text-primary" : "text-secondary"}>
                  {r.departure_airport} → {r.arrival_airport}
                  {r.dur_sec ? (
                    <span className="text-secondary"> · {formatDuration(r.dur_sec)}</span>
                  ) : null}
                </div>{" "}
                {places && <div className="text-secondary">{places}</div>}{" "}
                {seen ? <div className="text-muted">{seen}</div> : null}
              </div>{" "}
              {r.linkable ? (
                <a
                  {...onDay(routePlannerPath(r.departure_airport, r.arrival_airport), day)}
                  className="shrink-0 whitespace-nowrap text-accent hover:underline"
                >
                  Plan this route
                </a>
              ) : null}
            </li>{" "}
          </React.Fragment>
        );
      })}
    </ul>
  );
}

function HeldRow({ site, u }: { site: SiteConfig; u: FlightUpcomingDeparture }) {
  return (
    <>
      <li className="flex flex-wrap items-start justify-between gap-x-3 py-2 first:pt-0 last:pb-0">
        <div className="min-w-0 flex-1 basis-40">
          <div className="text-primary">
            {u.departure_airport} → {u.arrival_airport}
            <span className="text-secondary">
              {" · "}
              {
                zonedDeparture(
                  u.departure_time,
                  u.departure_tz ?? airportTimezone(u.departure_airport)
                ).full
              }
            </span>
          </div>{" "}
          <div className="text-muted">
            {u.starlink && tailHref(site, u.tail_number, u.airline) ? (
              <a
                href={tailHref(site, u.tail_number, u.airline) ?? undefined}
                className="font-mono hover:text-accent transition-colors"
              >
                {u.tail_number}
              </a>
            ) : (
              <span className="font-mono">{u.tail_number}</span>
            )}
            {u.aircraft_type ? ` · ${aircraftName(u.aircraft_type)}` : ""}
          </div>
        </div>{" "}
        <span
          className={`shrink-0 whitespace-nowrap ${u.probably || u.likely ? "text-secondary" : u.starlink ? "text-success" : "text-muted"}`}
        >
          {u.wifiLabel}
        </span>
      </li>{" "}
    </>
  );
}

function UnheldRow({
  fn,
  d,
  next,
  state,
}: {
  fn: string;
  d: UnheldDeparture;
  /** What that day's page has settled of its plane. */
  state?: string;
  /** The departure the page opens with: its look-up fills this row in too. */
  next: boolean;
}) {
  const when = zonedDeparture(d.expected, d.zone);
  return (
    <>
      <li
        data-unheld-departure
        className="flex flex-wrap items-start justify-between gap-x-3 py-2 first:pt-0 last:pb-0"
      >
        <div className="min-w-0 flex-1 basis-40">
          {d.origin === null ? (
            <div className="text-primary">{when.day}</div>
          ) : (
            <div className="text-primary">
              {d.origin} → {d.destination}
              <span className="text-secondary">
                {` · ${when.day}, `}
                {/* One box in the line: its look-up changes the words and not where
                    the line breaks. */}
                <span id={next ? "next-flight-time" : undefined} className="inline-block">
                  {d.scheduled ? when.time : `about ${when.time}`}
                </span>
              </span>
            </div>
          )}{" "}
          <div id={next ? "next-flight-state" : undefined} className="text-muted">
            {state ??
              (d.cancelled
                ? d.cancelled.confirmed
                  ? "Listed as cancelled"
                  : "May be cancelled"
                : d.named
                  ? "An aircraft is on record: see that date"
                  : d.origin === null
                    ? "No schedule, route or aircraft on record yet"
                    : d.scheduled
                      ? "No aircraft on record yet"
                      : "No schedule or aircraft on record yet")}
          </div>
        </div>{" "}
        <a
          href={unheldDateHref(fn, d)}
          rel="nofollow"
          className="shrink-0 whitespace-nowrap text-accent hover:underline"
        >
          {`Check ${when.date}`}
        </a>
      </li>{" "}
    </>
  );
}

/** "N845AK, a 737 MAX 8 with Starlink, flew AS619 on Dec 3, 2026." A day's
 * fact: our own polls follow these planes, so it says nothing of how often. */
function StarlinkFlownLine({
  site,
  flown,
}: {
  site: SiteConfig;
  flown: NonNullable<FlightFacts["starlinkFlown"]>;
}) {
  const href = tailOrRowHref(site, flown.tail, flown.airline);
  const tail = <span className="font-mono">{flown.tail}</span>;
  const type = flown.aircraftType ? aircraftName(flown.aircraftType) : null;
  const what = type ? `${/^[AE]/.test(type) ? "an" : "a"} ${type}` : "a plane";
  return (
    <p id="starlink-flown">
      {href ? (
        <a href={href} className={LINK}>
          {tail}
        </a>
      ) : (
        tail
      )}
      {`, ${what} ${flown.likely ? "that likely has Starlink (listed, not confirmed)" : "with Starlink"}, flew ${flown.flightNumber} on ${shortDate(flown.depDate)}.`}
    </p>
  );
}
