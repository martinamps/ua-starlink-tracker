import { plannerCheckLine } from "../airlines/aircraft-timing";
import { type SiteConfig, siteAirline } from "../airlines/registry";
import { aircraftTiming } from "../api/check-flight-core";
import type { RouteFlightBoard } from "../api/route-flights";
import { clientScriptSrc } from "../client/bundle";
import { renderRouteFlights } from "../client/route-flights";
import {
  type PlanBody,
  dateNoteHtml,
  renderResults,
  scheduleNote,
  stopLine,
} from "../client/route-planner";
import { routePlannerPath } from "../utils/airport-renames";
import { AirportField, busyAirports } from "./airport-field";
import { ClientScriptTag } from "./layout";
import type { Link } from "./layout";
import { Chip, Eyebrow, PageHeader, PageShell, Panel, SectionTitle, buttonClass } from "./layout";

/** A search the address names (?origin=&destination=), answered on the server. */
export interface PlannerSearch {
  origin: { value: string; name: string | null };
  destination: { value: string; name: string | null };
  /** What the date box holds: YYYY-MM-DD, or "" for an undated search. */
  date: string;
  /** Why the answer leaves that date out (unusedDateNote), said above it. */
  dateNote?: string | null;
  /** The pair's nonstops; null when an airport is unknown or not placed. */
  board: RouteFlightBoard | null;
  /** /api/plan-route's body for the search; null when one box is empty. */
  plan: PlanBody | null;
  /** The answer below is the search's own, so the script does not ask again.
   * Unset while an airport is not on record: the script may still read that
   * text as a city's name. */
  drawn?: true;
  /** `plan` is the answer to a search of two airports, not a note that asks
   * for one: what the view count takes for a plan (src/client/view-count.ts). */
  answered?: true;
}

interface RoutePlannerPageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
  popularRoutes?: Array<{ origin: string; destination: string }>;
  /** Of the airports a typed code is weighed against, the ones this airline serves. */
  servedAirports?: string[];
  search?: PlannerSearch;
}

/**
 * The search's answer in the script's own markup (the two string renderers
 * its bundle draws with), so a visitor with no script, a link preview and an
 * assistant read what a browser shows. History cards stay out of the page, as
 * on the route page: the first one opened is fetched.
 */
function drawnAnswer(search: PlannerSearch | undefined): {
  note: string;
  board: string;
  results: string;
} {
  if (!search?.plan) return { note: "", board: "", results: "" };
  const { board: b } = search;
  const historySrc = b
    ? `/api/route-flights?${new URLSearchParams({
        origin: b.origin,
        destination: b.destination,
        ...(b.date ? { date: b.date } : {}),
        history: "1",
      })}`
    : undefined;
  const board = b ? renderRouteFlights(b, stopLine(search.plan, b), historySrc) : "";
  const out = { innerHTML: "" };
  renderResults(out, search.plan, board !== "");
  const note =
    search.dateNote ??
    search.plan.moved_note ??
    scheduleNote(search.plan.itineraries ?? [], b, search.date);
  return { note: dateNoteHtml(note), board, results: out.innerHTML };
}

export default function RoutePlannerPage({
  site,
  pageLinks,
  currentPath,
  popularRoutes = [],
  servedAirports = [],
  search,
}: RoutePlannerPageProps) {
  const cfg = siteAirline(site);
  const airlineName = cfg.name;
  const shortName = cfg.shortName;
  const answer = drawnAnswer(search);
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title="Find the flights most likely to have Starlink"
        dek={
          <>
            Search {airlineName} nonstops{cfg.flightHistoryModel ? " and connections" : ""} between
            any two airports.
          </>
        }
      />

      <div className="relative max-w-3xl mx-auto w-full mb-8">
        <Panel className="glow-accent">
          <form
            id="route-form"
            // From sm up the date and the button stand beside the boxes, not
            // under them: an open airport list floats over what is below its
            // box, and it lay over the button.
            className="flex flex-col gap-4 sm:grid sm:grid-cols-[minmax(0,1fr)_11rem] sm:items-start"
            data-picker-src={clientScriptSrc("airport-picker") ?? undefined}
            data-busy-airports={busyAirports(popularRoutes).join(" ") || undefined}
            data-served-airports={servedAirports.join(" ") || undefined}
            data-drawn={search?.drawn ? "" : undefined}
            data-plan={
              search?.drawn && search.answered
                ? answer.board !== "" || (search.plan?.itineraries?.length ?? 0) > 0
                  ? "found"
                  : "none"
                : undefined
            }
          >
            <div className="flex flex-col sm:flex-row gap-4 items-start sm:row-span-2">
              <AirportField
                id="origin"
                name="origin"
                label="From"
                placeholder="SFO"
                value={search?.origin.value}
                hint={search?.origin.name}
              />
              <div className="hidden md:flex items-center pt-11 text-muted">
                <svg
                  width="32"
                  height="12"
                  viewBox="0 0 32 12"
                  fill="none"
                  role="img"
                  aria-label="to"
                >
                  <path d="M0 6h28M24 2l6 4-6 4" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </div>{" "}
              <AirportField
                id="destination"
                name="destination"
                label="To"
                placeholder="JAX"
                value={search?.destination.value}
                hint={search?.destination.name}
              />
            </div>{" "}
            <div id="airport-status" role="status" className="sr-only" />{" "}
            <div>
              <Eyebrow as="label" htmlFor="travel-date" className="mb-2 block">
                Date
              </Eyebrow>{" "}
              <input
                type="date"
                id="travel-date"
                name="date"
                defaultValue={search?.date || undefined}
                className="w-full bg-base border border-neutral rounded px-3 py-2 sm:h-13.5 text-primary focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/30"
              />
            </div>{" "}
            <button type="submit" className={`${buttonClass("primary", "lg")} w-full`}>
              Find flights
            </button>
          </form>{" "}
          <p className="text-xs text-muted mt-3 text-center">
            {cfg.flightHistoryModel
              ? "Nonstops first, then connections by share of flying time on Starlink, stops and trip length."
              : "Nonstops only, best Starlink odds first."}
          </p>
        </Panel>
      </div>

      <section
        id="route-flights"
        className="relative max-w-3xl mx-auto w-full scroll-mt-4 empty:hidden"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: renderRouteFlights escapes every value; the planner's bundle draws the same board
        dangerouslySetInnerHTML={{ __html: answer.note + answer.board }}
      />
      <div
        id="route-results"
        className="relative max-w-3xl mx-auto w-full mb-10 scroll-mt-4"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: renderResults escapes every value; the planner's bundle draws the same cards
        dangerouslySetInnerHTML={{ __html: answer.results }}
      />

      <div className="relative max-w-2xl mx-auto w-full mb-10">
        <Panel>
          <SectionTitle className="mb-3">How it works</SectionTitle>
          <div className="space-y-3 text-sm text-secondary leading-relaxed">
            {cfg.flightHistoryModel ? (
              <p>
                Odds come from which aircraft each {shortName} flight has used recently. A
                connection can beat the nonstop when the nonstop usually gets an aircraft without
                Starlink.
              </p>
            ) : (
              // No flight-history model: carrierPrediction answers a number by
              // its subfleet's share, and carrierRouteAnswer a route by its
              // type rule or, with none, by compareRouteForAirline, whose
              // mixed route is the kinds seen when two or more are, and the
              // one seen beside a sibling under half equipped (oneKindSeen)
              // when only the best-equipped kind is.
              <p>
                Odds come from the aircraft type
                {cfg.officialTracker
                  ? " and, where we have seen enough, the flight's own recent departures"
                  : ", not from each flight's own history"}
                . On {shortName}, a flight's number or route tells us the kind of aircraft that
                flies it, and its odds start from the share of that kind with Starlink.
                {!cfg.routeTypeRule &&
                  " Where we have seen more than one kind on a route, we show each kind's share, so go by the odds on each flight. Where we have seen only the best-equipped kind, we also give the share of a kind less than half equipped that may fly it too."}
              </p>
            )}{" "}
            <p>
              Aircraft can change.{" "}
              <a href="/check-flight" className="text-accent hover:underline">
                Check your flight
              </a>{" "}
              {plannerCheckLine(aircraftTiming(cfg), airlineName)}
            </p>
          </div>
        </Panel>
      </div>

      {popularRoutes.length > 0 && (
        <section className="relative w-full max-w-4xl mx-auto mb-8">
          <Panel>
            <SectionTitle className="mb-3">Popular Starlink routes</SectionTitle>
            <div className="flex flex-wrap gap-2">
              {popularRoutes.map((r) => (
                <Chip
                  key={`${r.origin}-${r.destination}`}
                  href={routePlannerPath(r.origin, r.destination)}
                >
                  {r.origin} → {r.destination}
                </Chip>
              ))}
            </div>
          </Panel>
        </section>
      )}

      <ClientScriptTag name="route-planner" />
    </PageShell>
  );
}
