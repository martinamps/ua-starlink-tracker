import type { SiteConfig } from "../../airlines/registry";
import {
  AIR_DATA_ID,
  type AirData,
  type AirWireLeg,
  BOARD_OPEN,
  airAloft,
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
 * the hours the stored schedule reaches. */
export function pulseSpan(pulse: FleetPulse): { next: string; end: string } {
  const hours = Math.floor((pulse.through - pulse.asOf) / 3600);
  if (hours >= 72) return { next: "3 days", end: "in 3 days" };
  if (hours <= 1) return { next: "hour", end: hours < 1 ? "in 30 min" : "in 1 hour" };
  return { next: `${fmt(hours)} hours`, end: `in ${fmt(hours)} hours` };
}

export const IN_THE_AIR_ID = "in-the-air";

/** Nose east at 0,0, about 20 units long. */
const PLANE =
  "M10 0L6-1.3H1.6L-3-7.5H-5.3L-2.6-1.3H-7L-9-3.8H-10.6L-9.3 0-10.6 3.8H-9L-7 1.3H-2.6L-5.3 7.5H-3L1.6 1.3H6Z";

/** The block's data, landing soonest first, in the compact form the page ships. */
export function airData(pulse: FleetPulse, site: SiteConfig, withMap: boolean): AirData {
  const zones: Record<string, string> = {};
  const dots: Record<string, [number, number]> = {};
  const aircraftTypes: string[] = [];
  const typeIndex = (t: string | null) => {
    if (!t) return -1;
    let i = aircraftTypes.indexOf(t);
    if (i < 0) i = aircraftTypes.push(t) - 1;
    return i;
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
        l.linkable ? 1 : 0,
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
  return { asOf: pulse.asOf, until: pulse.until, legs, zones, dots, aircraftTypes };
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
          <path id="air-plane-lg" d={PLANE} transform="scale(1.9)" />
          <path id="air-plane-sm" d={PLANE} transform="scale(0.85)" />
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
}: {
  pulse: FleetPulse;
  site: SiteConfig;
  basemapHref: string | null;
}) {
  const haveData = pulse.sparkline.length > 0 || pulse.legs.length > 0;
  const span = pulseSpan(pulse);
  const asOf = pulse.asOf;
  const data = airData(pulse, site, Boolean(basemapHref));
  const legs = expandAir(data);
  const aloft = legs.filter((l) => airAloft(l, asOf));
  const onMap = aloft.filter((l) => l.curve).length;
  const showMap = Boolean(basemapHref) && legs.some((l) => l.curve);
  const firstRows = aloft
    .slice(0, BOARD_OPEN)
    .map((l) => airRowHtml(l, data.zones, asOf))
    .join("");

  return (
    <Section bare wide id={IN_THE_AIR_ID}>
      <Panel className={haveData ? "glow-accent js-air" : "glow-accent"}>
        <div className="text-center">
          <Eyebrow>In the air now</Eyebrow>{" "}
          <div className="flex items-baseline justify-center gap-3 mb-1">
            <span className="status-dot animate-pulse-glow" hidden={pulse.now === 0} />
            <StatValue size="xl" accent>
              <span className="js-air-count">{haveData ? fmt(pulse.now) : "—"}</span>
            </StatValue>
          </div>{" "}
          <p className="text-sm text-secondary text-pretty">
            {haveData
              ? "Starlink aircraft in the air by their scheduled times"
              : "No flight data right now"}
          </p>{" "}
          {haveData && (
            <p className="js-air-none mt-2 text-sm text-muted" hidden={pulse.now > 0}>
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
            Placed for <span className="js-air-asof">{utcDayTime(asOf)}</span>.
          </p>
        )}{" "}
        {data.legs.length > 0 && (
          <div className="js-air-board mt-5 text-sm" hidden={pulse.now === 0}>
            <Eyebrow>Landing soonest first</Eyebrow>{" "}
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
        {pulse.sparkline.length > 1 && pulse.peak > 0 && (
          <div className="mt-6 text-center">
            <Sparkline
              values={pulse.sparkline}
              peak={pulse.peak}
              className="h-16 w-full"
              label={`Starlink aircraft in the air from now through the next ${span.next}. Peak ${fmt(pulse.peak)}.`}
            />{" "}
            <p className="mt-1 flex justify-between text-xs text-muted" aria-hidden="true">
              <span>Now</span> <span>{span.end}</span>
            </p>{" "}
            <p className="text-xs text-muted mt-2 tabular-nums">
              From now through the next {span.next}: peak {fmt(pulse.peak)}, low {fmt(pulse.trough)}{" "}
              in the air at once.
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
