import { noScheduleNote, oldListNote } from "../airlines/ahead-shares";
import { AIRLINES, type SiteConfig } from "../airlines/registry";
import type { AirportRanking } from "../api/airport-ranking";
import type { PopularFlight } from "../database/database";
import { unixNow } from "../database/sql/windows";
import type { AirportDepartures, RouteSchedule, RouteScheduleRow } from "../types";
import { routePlannerPath } from "../utils/airport-renames";
import { airportTimezone } from "../utils/airport-tz";
import { AirportRankingPanel } from "./airport-ranking";
import { PopularFlightsLinks } from "./atoms";
import { AirportBars } from "./home/rollout";
import type { Link } from "./layout";
import { DataTable, PageHeader, PageShell, Panel, Section, SectionTitle, Td, Th } from "./layout";
import { type PageStamp, stampSentence } from "./page-stamp";
import type { RouteNetwork } from "./routes-map/network";
import { RoutesMap, showRouteMap } from "./routes-map/routes-map";
import { fmt, zonedDeparture } from "./ui/format";
import { Meter } from "./ui/meter";

interface RouteLeg {
  origin: string;
  destination: string;
  departures: number;
  next: number;
}

interface MergedRoute {
  key: string;
  a: string;
  b: string;
  /** Busier direction first. */
  legs: RouteLeg[];
  departures: number;
  next: RouteLeg;
}

/**
 * A↔B as one row. The schedule is capped at its busiest directions, so a
 * reverse leg outside the cap is simply absent: the row then shows the one
 * direction it has rather than inventing a zero.
 */
function mergeDirections(rows: RouteScheduleRow[]): MergedRoute[] {
  const byPair = new Map<string, RouteLeg[]>();
  for (const r of rows) {
    const [a, b] = [r.origin, r.destination].sort();
    const key = `${a}-${b}`;
    const legs = byPair.get(key) ?? [];
    legs.push({
      origin: r.origin,
      destination: r.destination,
      departures: r.departures,
      next: r.next_departure,
    });
    byPair.set(key, legs);
  }
  return [...byPair]
    .map(([key, legs]) => {
      legs.sort((x, y) => y.departures - x.departures || x.origin.localeCompare(y.origin));
      const next = legs.reduce((m, l) => (l.next < m.next ? l : m));
      return {
        key,
        a: legs[0].origin,
        b: legs[0].destination,
        legs,
        departures: legs.reduce((s, l) => s + l.departures, 0),
        next,
      };
    })
    .sort((x, y) => y.departures - x.departures || x.key.localeCompare(y.key));
}

function RoutesTable({ routes, linkable }: { routes: MergedRoute[]; linkable: boolean }) {
  const max = routes[0]?.departures ?? 0;
  const leg = (l: RouteLeg, primary: boolean) => {
    const label = primary ? (
      <>
        {l.origin} → {l.destination}
      </>
    ) : (
      <>
        {l.origin}→{l.destination}
      </>
    );
    return linkable ? (
      <a
        href={routePlannerPath(l.origin, l.destination)}
        className={`font-mono hover:text-accent transition-colors ${primary ? "text-primary" : "text-secondary"}`}
      >
        {label}
      </a>
    ) : (
      <span className="font-mono">{label}</span>
    );
  };
  return (
    <DataTable stackEarly>
      <thead>
        <tr>
          <Th>Route</Th>
          <Th>Starlink departures</Th>
          <Th numeric>Next departure</Th>
        </tr>
      </thead>
      <tbody>
        {routes.map((r) => {
          const at = zonedDeparture(r.next.next, airportTimezone(r.next.origin));
          return (
            <tr key={r.key}>
              <Td className="pr-3 align-top">
                {r.legs.length === 1 ? (
                  <div className="text-primary whitespace-nowrap">{leg(r.legs[0], true)}</div>
                ) : (
                  <>
                    <div className="font-mono text-primary whitespace-nowrap">
                      {r.a} ⇄ {r.b}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted">
                      {r.legs.map((l) => (
                        <span key={l.origin} className="whitespace-nowrap">
                          {leg(l, false)} <span className="tabular-nums">{fmt(l.departures)}</span>
                        </span>
                      ))}
                    </div>
                  </>
                )}
              </Td>
              <Td label="Starlink departures" className="w-full pr-3 align-top">
                <div className="flex items-center gap-2">
                  <span className="w-8 shrink-0 text-right font-semibold text-primary">
                    {fmt(r.departures)}
                  </span>
                  <Meter
                    share={max > 0 ? Math.max(0.03, r.departures / max) : 0}
                    className="w-full min-w-8"
                  />
                </div>
              </Td>
              <Td numeric label="Next departure" className="align-top text-secondary">
                <div className="whitespace-nowrap">{at.date}</div>
                <div className="whitespace-nowrap text-xs text-muted">
                  {at.time}
                  {r.legs.length > 1 && (
                    <span className="hidden sm:inline"> from {r.next.origin}</span>
                  )}
                </div>
              </Td>
            </tr>
          );
        })}
      </tbody>
    </DataTable>
  );
}

/** The count of the window's departures, or that there are none; dated where
 * the schedule was last read too long ago, and never "none" then. */
export function routesDek(
  schedule: RouteSchedule,
  names: { airline: string; short: string | null },
  oldRead: number | undefined,
  nowSec: number
): string {
  const { totalDepartures: total, windowLabel, rows } = schedule;
  const named = names.short ? `${names.short} ` : "";
  if (total === 0) {
    return oldRead
      ? noScheduleNote(`${named}flights`, oldRead)
      : `No ${names.airline} Starlink departures are assigned in the ${windowLabel} yet.`;
  }
  const count = `${fmt(total)} ${named}Starlink departures in the ${windowLabel}.`;
  if (!oldRead) return count;
  const next = Math.min(...rows.map((r) => r.next_departure));
  // Part of the window lies past what an old read holds: a floor.
  return `At least ${count} ${oldListNote(next, oldRead, nowSec)}`;
}

interface RoutesPageProps {
  schedule: RouteSchedule;
  /** When the schedule was last read, where that is too long ago to count by. */
  oldRead?: number;
  airports?: AirportDepartures;
  /** Per-day ranking of every airport; takes the place of the top-airport bars. */
  ranking?: AirportRanking;
  site: SiteConfig;
  popularFlights?: PopularFlight[];
  pageLinks?: Link[];
  currentPath?: string;
  /** The schedule's own time, never request time. */
  stamp?: PageStamp | null;
  network?: RouteNetwork;
  basemapHref?: string;
  /** An airport's page where it indexes, else null (plain text). */
  airportHref?: (airport: string) => string | null;
}

export default function RoutesPage({
  stamp,
  schedule,
  oldRead,
  airports,
  ranking,
  site,
  popularFlights = [],
  pageLinks,
  currentPath,
  network,
  basemapHref,
  airportHref,
}: RoutesPageProps) {
  const scopeCode = site?.scope && site.scope !== "ALL" ? site.scope : null;
  const airlineName = scopeCode ? AIRLINES[scopeCode].name : "tracked airlines";
  const shortName = scopeCode ? AIRLINES[scopeCode].shortName : null;
  const routes = mergeDirections(schedule.rows);
  const linkable = site.features.routePlannerPage;

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title="Where Starlink is flying"
        dek={routesDek(schedule, { airline: airlineName, short: shortName }, oldRead, unixNow())}
      />

      {network && basemapHref && showRouteMap(network) && (
        <RoutesMap
          net={network}
          basemapHref={basemapHref}
          windowLabel={schedule.windowLabel}
          stamp={stamp}
          airportHref={airportHref}
          airlineLabel={shortName ? `${shortName} ` : ""}
          runningOut={oldRead !== undefined}
        />
      )}

      {routes.length > 0 && (
        <section className="relative mx-auto mb-8 grid w-full max-w-6xl gap-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <SectionTitle>Busiest Starlink routes</SectionTitle>
            <p className="mt-1 text-sm text-secondary text-pretty">
              Both directions combined. Times are local to the departure airport.
            </p>
            <Panel pad="sm" className="mt-4">
              <RoutesTable routes={routes} linkable={linkable} />
              <p className="mt-4 text-xs text-muted text-pretty">
                Counts only aircraft assigned so far, so a missing route may still have Starlink.
                {stampSentence(stamp)}
              </p>
            </Panel>
          </div>
          {ranking && ranking.rows.length > 0 ? (
            <AirportRankingPanel ranking={ranking} stamp={stamp} airportHref={airportHref} />
          ) : airports && airports.rows.length > 0 ? (
            <div className="min-w-0">
              <SectionTitle>Busiest airports</SectionTitle>
              <p className="mt-1 text-sm text-secondary">By departure airport.</p>
              <Panel pad="sm" className="mt-4">
                <AirportBars rows={airports.rows} columns={1} airportHref={airportHref} />
              </Panel>
            </div>
          ) : null}
        </section>
      )}

      {popularFlights.length > 0 && (
        <Section wide bare>
          <PopularFlightsLinks flights={popularFlights} airlineName={airlineName} />
        </Section>
      )}

      <section className="relative mx-auto mb-8 w-full max-w-6xl text-center">
        <p className="text-sm text-secondary">
          Planning a trip?{" "}
          <a href="/route-planner" className="text-accent hover:underline">
            Find the flights most likely to have Starlink
          </a>{" "}
          or{" "}
          <a href="/check-flight" className="text-accent hover:underline">
            check your flight
          </a>
          .
        </p>
      </section>
    </PageShell>
  );
}
