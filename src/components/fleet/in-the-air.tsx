import { aircraftName, normalizeAircraftType } from "../../airlines/aircraft-families";
import { AIRLINES, type SiteConfig, siteForAirline } from "../../airlines/registry";
import {
  AIR_DATA_ID,
  AIR_GLYPH,
  type AirData,
  type AirWireLeg,
  BOARD_OPEN,
  airAloftAt,
  airRowHtml,
  expandAir,
} from "../../client/air-board";
import type { FleetPulse } from "../../types";
import { airportTimezone } from "../../utils/airport-tz";
import { MAP_HEIGHT, MAP_WIDTH } from "../../utils/map-projection";
import { Sparkline } from "../charts/sparkline";
import { scriptSafeJson } from "../faq";
import { Eyebrow, Panel, Section, StatValue } from "../layout";
import { airportPairCurve } from "../routes-map/network";
import { tailHref } from "../tail-link";
import { fmt, utcDayTime } from "../ui/format";

/** What the line covers, from now: "3 days" when it runs the whole way, else
 * the hours the stored schedule reaches, or its minutes under an hour, so the
 * caption and the mark under the line name the same span. */
export function pulseSpan(pulse: FleetPulse): { next: string; end: string } {
  const minutes = Math.floor((pulse.through - pulse.asOf) / 60);
  const hours = Math.floor(minutes / 60);
  if (hours >= 72) return { next: "3 days", end: "in 3 days" };
  if (hours < 1) return { next: `${fmt(minutes)} minutes`, end: `in ${fmt(minutes)} min` };
  if (hours === 1) return { next: "hour", end: "in 1 hour" };
  return { next: `${fmt(hours)} hours`, end: `in ${fmt(hours)} hours` };
}

export const IN_THE_AIR_ID = "in-the-air";

/**
 * Past this since the newest schedule write, the updater has stopped: it
 * writes a plane every few seconds, so the stored legs only run out and a
 * count read from them falls toward zero while nothing flies less.
 */
export const IN_AIR_SCHEDULE_STALE_SEC = 3 * 3600;

/**
 * The in-the-air count for clock second `now`, the one United's home line and
 * /fleet both print: the legs aloft at that second by the same rule the fleet
 * script recounts with, and whether the schedule under them has gone quiet,
 * judged on its own newest write (`scheduleAt`, epoch seconds; null while
 * none is held), never on the footer stamp, which other sources hold back.
 */
export function inAirNow(
  pulse: Pick<FleetPulse, "legs" | "until">,
  scheduleAt: number | null,
  now: number
) {
  const { at, aloft } = airAloftAt(pulse.legs, pulse.until, now);
  const quiet = scheduleAt === null || at - scheduleAt > IN_AIR_SCHEDULE_STALE_SEC;
  return { at, n: aloft.length, quiet };
}

/** What both pages say in place of a count once the schedule has gone quiet. */
export function QuietSchedule({ scheduleAt }: { scheduleAt: number }) {
  return (
    <>
      Flight schedules were last refreshed {utcDayTime(scheduleAt)}, so there is no count of
      Starlink planes in the air right now.
    </>
  );
}

/** Nose east at 0,0, about 20 units long. */
const PLANE =
  "M10 0L6-1.3H1.6L-3-7.5H-5.3L-2.6-1.3H-7L-9-3.8H-10.6L-9.3 0-10.6 3.8H-9L-7 1.3H-2.6L-5.3 7.5H-3L1.6 1.3H6Z";

/** The block's data, landing soonest first, in the compact form the page ships. */
export function airData(pulse: FleetPulse, site: SiteConfig, withMap: boolean): AirData {
  const zones: Record<string, string> = {};
  const dots: Record<string, [number, number]> = {};
  const aircraftTypes: string[] = [];
  // The site's own name for the type ("E175", "CRJ700"), not the feed's code.
  const typeIndex = (raw: string | null) => {
    if (!raw || normalizeAircraftType(raw) === "unknown") return -1;
    const t = aircraftName(raw);
    let i = aircraftTypes.indexOf(t);
    if (i < 0) i = aircraftTypes.push(t) - 1;
    return i;
  };
  // A site with no flight pages (the hub) links a leg straight to the page on
  // its airline's own site, where its own /check-flight address would only
  // redirect. An airline with no such site gets no link: the hub's address
  // for its flight answers 404, and a board never links to one.
  const sites: string[] = [];
  const flightPage = (l: FleetPulse["legs"][number]): number => {
    if (!l.linkable) return 0;
    if (site.features.checkFlightPage) return 1;
    const cfg = AIRLINES[l.airline];
    const own = cfg ? siteForAirline(cfg.code, true) : null;
    if (!own?.features.checkFlightPage) return 0;
    const origin = `https://${own.canonicalHost}`;
    let i = sites.indexOf(origin);
    if (i < 0) i = sites.push(origin) - 1;
    return i + 2;
  };
  const legs: AirWireLeg[] = [...pulse.legs]
    .sort((a, b) => a.arrival - b.arrival || a.flightNumber.localeCompare(b.flightNumber))
    .map((l) => {
      for (const code of [l.origin, l.destination]) {
        const z = airportTimezone(code);
        if (z) zones[code] = z;
      }
      const c = withMap ? airportPairCurve(l.origin, l.destination) : null;
      if (c) {
        dots[l.origin] = [Math.round(c.x0), Math.round(c.y0)];
        dots[l.destination] = [Math.round(c.x2), Math.round(c.y2)];
      }
      return [
        l.flightNumber,
        flightPage(l),
        l.tail,
        tailHref(site, l.tail, l.airline) ? 1 : 0,
        l.origin,
        l.destination,
        l.departure - pulse.asOf,
        l.arrival - pulse.asOf,
        typeIndex(l.aircraftType),
        c ? [Math.round(c.cx), Math.round(c.cy)] : 0,
      ];
    });
  return {
    asOf: pulse.asOf,
    until: pulse.until,
    legs,
    zones,
    dots,
    aircraftTypes,
    ...(sites.length > 0 ? { sites } : {}),
  };
}

function AirMap({ basemapHref }: { basemapHref: string }) {
  return (
    <div
      className="relative mt-5 w-full overflow-hidden rounded"
      style={{ aspectRatio: `${MAP_WIDTH} / ${MAP_HEIGHT}` }}
    >
      <img
        src={basemapHref}
        alt=""
        width={MAP_WIDTH}
        height={MAP_HEIGHT}
        className="absolute inset-0 h-full w-full"
        decoding="async"
      />
      {/* The fleet script draws the routes and planes from the data block. */}
      <svg
        viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`}
        className="absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        <defs>
          <path id="air-plane-lg" d={PLANE} transform={`scale(${AIR_GLYPH.lg.scale})`} />
          <path id="air-plane-sm" d={PLANE} transform={`scale(${AIR_GLYPH.sm.scale})`} />
        </defs>
        <g
          className="js-air-routes stroke-accent"
          fill="none"
          strokeLinecap="round"
          strokeOpacity="0.28"
          strokeWidth="1.6"
          strokeDasharray="5 6"
        />
        <g className="js-air-planes fill-accent stroke-surface" strokeWidth="1.2" />
      </svg>
    </div>
  );
}

/**
 * The Starlink aircraft the stored schedule has in the air: how many, where
 * each would be by its scheduled times, and a board of them landing soonest
 * first. Planes are placed from times, never tracked, and say so. The data
 * covers the hour after the page was made; past that the script stops and
 * says the picture is from then, rather than count down to nothing.
 */
export function InTheAir({
  pulse,
  site,
  basemapHref,
  scheduleAt,
  now,
}: {
  pulse: FleetPulse;
  site: SiteConfig;
  basemapHref: string | null;
  /** The schedule's own newest write, epoch seconds; null while none is held. */
  scheduleAt: number | null;
  /** The request's clock second, the one United's home line counts at too. */
  now: number;
}) {
  const anyData = pulse.sparkline.length > 0 || pulse.legs.length > 0;
  const { at, n, quiet } = inAirNow(pulse, scheduleAt, now);
  if (anyData && quiet) {
    // A stalled schedule's legs only run out: no count, map, board or curve
    // from them, and no script to recount them as live.
    return (
      <Section bare wide id={IN_THE_AIR_ID}>
        <Panel className="glow-accent">
          <div className="text-center">
            <Eyebrow as="h2">In the air now</Eyebrow>
            <div className="flex items-baseline justify-center gap-3 mb-1">
              <StatValue size="xl" accent>
                —
              </StatValue>
            </div>{" "}
            <p className="js-air-quiet text-sm text-secondary text-pretty">
              {scheduleAt === null ? (
                "No flight data right now"
              ) : (
                <QuietSchedule scheduleAt={scheduleAt} />
              )}
            </p>
          </div>
        </Panel>
      </Section>
    );
  }
  const haveData = anyData;
  const span = pulseSpan(pulse);
  // The line was sampled when the memo was made, up to a minute before this
  // request's count: the caption's peak and low take the count in, so the
  // number above never sits outside the range printed under it.
  const peak = Math.max(pulse.peak, n);
  const trough = Math.min(pulse.trough, n);
  const data = airData(pulse, site, Boolean(basemapHref));
  const legs = expandAir(data);
  const aloft = airAloftAt(legs, data.until, at).aloft;
  const onMap = aloft.filter((l) => l.curve).length;
  const showMap = Boolean(basemapHref) && legs.some((l) => l.curve);
  const firstRows = aloft
    .slice(0, BOARD_OPEN)
    .map((l) => airRowHtml(l, data.zones, at))
    .join("");

  return (
    <Section bare wide id={IN_THE_AIR_ID}>
      <Panel className={haveData ? "glow-accent js-air" : "glow-accent"}>
        <div className="text-center">
          <Eyebrow as="h2">In the air now</Eyebrow>
          <div className="flex items-baseline justify-center gap-3 mb-1">
            <span className="status-dot animate-pulse-glow" hidden={n === 0} />
            <StatValue size="xl" accent>
              <span className="js-air-count">{haveData ? fmt(n) : "—"}</span>
            </StatValue>
          </div>{" "}
          <p className="text-sm text-secondary text-pretty">
            {haveData
              ? "Starlink aircraft in the air by their scheduled times"
              : "No flight data right now"}
          </p>{" "}
          {haveData && (
            <p className="js-air-none mt-2 text-sm text-muted" hidden={n > 0}>
              None of them is scheduled to be flying at this moment.
            </p>
          )}{" "}
          {haveData && (
            <p className="js-air-stale mt-2 text-sm text-warn text-pretty" hidden>
              This picture is from the time below: the page holds no later departures.{" "}
              <button type="button" className="js-air-reload underline hover:text-accent">
                Reload for the current one
              </button>
              .
            </p>
          )}
        </div>{" "}
        {showMap && <AirMap basemapHref={basemapHref as string} />}{" "}
        {haveData && (
          <p className="mt-3 text-xs text-muted text-pretty">
            Each plane sits where its schedule says it would be: the share of its flight time gone,
            along the great circle between its airports. That is an estimate, not a tracked
            position, and a delay, diversion or cancellation won't show.
            {showMap && (
              <span className="js-air-offmap" hidden={aloft.length === onMap}>
                {" "}
                <span className="js-air-offmap-n">{fmt(aloft.length - onMap)}</span> of them fly
                beyond this map, and are on the list below.
              </span>
            )}{" "}
            Placed for <span className="js-air-asof">{utcDayTime(at)}</span>.
          </p>
        )}{" "}
        {data.legs.length > 0 && (
          <div className="js-air-board mt-5 text-sm" hidden={n === 0}>
            <Eyebrow as="h3">Landing soonest first</Eyebrow>
            <ul
              className="js-air-top"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: rows escape every value (airRowHtml)
              dangerouslySetInnerHTML={{ __html: firstRows }}
            />{" "}
            <details className="js-air-more mt-1" hidden={aloft.length <= BOARD_OPEN}>
              <summary className="cursor-pointer py-2 text-secondary hover:text-accent">
                The rest of them
              </summary>
              <ul className="js-air-rest border-t border-subtle" />
            </details>
          </div>
        )}{" "}
        {pulse.sparkline.length > 1 && peak > 0 && (
          <div className="mt-6 text-center">
            <Sparkline
              values={pulse.sparkline}
              peak={peak}
              className="h-16 w-full"
              label={`Starlink aircraft in the air from now through the next ${span.next}. Peak ${fmt(peak)}.`}
            />{" "}
            <p className="mt-1 flex justify-between text-xs text-muted" aria-hidden="true">
              <span>Now</span> <span>{span.end}</span>
            </p>{" "}
            <p className="text-xs text-muted mt-2 tabular-nums">
              From now through the next {span.next}: peak {fmt(peak)}, low {fmt(trough)} in the air
              at once.
            </p>
          </div>
        )}
        {data.legs.length > 0 && (
          <script
            type="application/json"
            id={AIR_DATA_ID}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
            dangerouslySetInnerHTML={{ __html: scriptSafeJson(data) }}
          />
        )}
      </Panel>
    </Section>
  );
}
