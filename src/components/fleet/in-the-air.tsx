import { Fragment } from "react";
import type { SiteConfig } from "../../airlines/registry";
import {
  type LegCurve,
  legTransform,
  scheduledAloft,
  scheduledShare,
} from "../../client/air-position";
import type { FleetPulse, ScheduledAirborneLeg } from "../../types";
import { airportTimezone } from "../../utils/airport-tz";
import { MAP_HEIGHT, MAP_WIDTH } from "../../utils/map-projection";
import { Sparkline } from "../charts/sparkline";
import { Eyebrow, LINK, Panel, Section, StatValue } from "../layout";
import { airportPairCurve } from "../routes-map/network";
import { tailHref } from "../tail-link";
import { fmt, utcDayTime, zonedDeparture } from "../ui/format";
import { Meter } from "../ui/meter";

// computePulse's window runs six hours back to 66 ahead; "next 3 days" is
// close enough for a reader and avoids the odd 6/66 split.
const PULSE_WINDOW = "next 3 days";

export const IN_THE_AIR_ID = "in-the-air";

/** Rows shown before the rest fold under "all": a phone screen's worth. */
const BOARD_OPEN = 8;

/** Nose east at 0,0, about 20 units long. */
const PLANE =
  "M10 0L6-1.3H1.6L-3-7.5H-5.3L-2.6-1.3H-7L-9-3.8H-10.6L-9.3 0-10.6 3.8H-9L-7 1.3H-2.6L-5.3 7.5H-3L1.6 1.3H6Z";

interface Placed {
  leg: ScheduledAirborneLeg;
  curve: LegCurve | null;
}

const curvePath = (c: LegCurve) =>
  `M${Math.round(c.x0)} ${Math.round(c.y0)}Q${Math.round(c.cx)} ${Math.round(c.cy)} ${Math.round(c.x2)} ${Math.round(c.y2)}`;

/** The attributes client/entries/fleet.ts reads to move a leg on. */
function legData(leg: ScheduledAirborneLeg, curve?: LegCurve | null) {
  return {
    "data-dep": leg.departure,
    "data-arr": leg.arrival,
    ...(curve
      ? {
          "data-curve": [curve.x0, curve.y0, curve.cx, curve.cy, curve.x2, curve.y2]
            .map((n) => n.toFixed(1))
            .join(" "),
        }
      : {}),
  };
}

/** SVG takes no `hidden`: a leg not in the air yet, or any more, draws nothing. */
const svgShown = (leg: ScheduledAirborneLeg, asOf: number) =>
  scheduledAloft(leg.departure, leg.arrival, asOf) ? undefined : "none";

const rowKey = (leg: ScheduledAirborneLeg) => `${leg.airline}-${leg.tail}-${leg.departure}`;

const legTitle = (leg: ScheduledAirborneLeg) =>
  `${leg.flightNumber} ${leg.origin} to ${leg.destination}, ${leg.tail}`;

function PlaneGlyph({ leg, hit = false }: { leg: ScheduledAirborneLeg; hit?: boolean }) {
  return (
    <>
      <title>{`${legTitle(leg)} `}</title>
      {hit && <circle r="14" className="fill-transparent stroke-none" />}
      <path d={PLANE} transform="scale(1.9)" className="sm:hidden" />
      <path d={PLANE} transform="scale(0.85)" className="hidden sm:inline" />
    </>
  );
}

function AirMap({
  placed,
  basemapHref,
  asOf,
  hrefFor,
}: {
  placed: Placed[];
  basemapHref: string;
  asOf: number;
  hrefFor: (leg: ScheduledAirborneLeg) => string | null;
}) {
  const drawn = placed.filter((p): p is { leg: ScheduledAirborneLeg; curve: LegCurve } =>
    Boolean(p.curve)
  );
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
      <svg
        viewBox={`0 0 ${MAP_WIDTH} ${MAP_HEIGHT}`}
        className="absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        <g fill="none" strokeLinecap="round" className="stroke-accent" strokeOpacity="0.28">
          {drawn.map(({ leg, curve }) => (
            <path
              key={`r-${leg.airline}-${leg.tail}-${leg.departure}`}
              d={curvePath(curve)}
              strokeWidth="1.6"
              strokeDasharray="5 6"
              className="js-air-leg"
              display={svgShown(leg, asOf)}
              {...legData(leg)}
            />
          ))}
        </g>
        <g className="fill-accent stroke-surface" strokeWidth="1.2">
          {drawn.map(({ leg, curve }) => {
            const href = hrefFor(leg);
            // Wider screens click through to the flight; on phones the planes
            // sit closer than a finger, and the board below links each one.
            return (
              <g
                key={`p-${leg.airline}-${leg.tail}-${leg.departure}`}
                className="js-air-plane"
                transform={legTransform(curve, scheduledShare(leg.departure, leg.arrival, asOf))}
                display={svgShown(leg, asOf)}
                {...legData(leg, curve)}
              >
                {href ? (
                  <a
                    href={href}
                    tabIndex={-1}
                    className="pointer-events-none sm:pointer-events-auto"
                  >
                    <PlaneGlyph leg={leg} hit />
                  </a>
                ) : (
                  <PlaneGlyph leg={leg} />
                )}
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}

function BoardRow({
  leg,
  site,
  asOf,
}: {
  leg: ScheduledAirborneLeg;
  site: SiteConfig;
  asOf: number;
}) {
  const tailLink = tailHref(site, leg.tail, leg.airline);
  const due = zonedDeparture(leg.arrival, airportTimezone(leg.destination)).time;
  const left = zonedDeparture(leg.departure, airportTimezone(leg.origin)).time;
  return (
    <li
      className="js-air-row border-t border-subtle py-3 first:border-t-0"
      hidden={!scheduledAloft(leg.departure, leg.arrival, asOf)}
      {...legData(leg)}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-mono text-primary">
          {leg.linkable ? (
            <a href={`/check-flight/${leg.flightNumber}`} className={LINK}>
              {leg.flightNumber}
            </a>
          ) : (
            leg.flightNumber
          )}{" "}
          <span className="text-secondary">
            {leg.origin} → {leg.destination}
          </span>
        </span>{" "}
        <span className="text-xs text-muted tabular-nums">due {due}</span>
      </div>{" "}
      <Meter
        share={scheduledShare(leg.departure, leg.arrival, asOf)}
        size="xs"
        className="js-air-meter my-1.5"
      />{" "}
      <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted">
        <span>
          {tailLink ? (
            <a href={tailLink} className="font-mono text-secondary hover:text-accent">
              {leg.tail}
            </a>
          ) : (
            <span className="font-mono">{leg.tail}</span>
          )}
          {leg.aircraftType ? ` · ${leg.aircraftType}` : ""}
        </span>{" "}
        <span className="tabular-nums">left {left}</span>
      </div>
    </li>
  );
}

/**
 * The Starlink aircraft the stored schedule has in the air: how many, where
 * each would be by its scheduled times, and a board of them landing soonest
 * first. Planes are placed from times, never tracked, and say so. The page
 * ships legs leaving within the hour too, hidden, so the fleet script keeps a
 * cached copy right: it brings each one in at its departure and takes it off
 * at its arrival.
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
  const asOf = pulse.asOf;
  const placed: Placed[] = pulse.legs.map((leg) => ({
    leg,
    curve: basemapHref ? airportPairCurve(leg.origin, leg.destination) : null,
  }));
  const aloft = placed.filter((p) => scheduledAloft(p.leg.departure, p.leg.arrival, asOf));
  const onMap = aloft.filter((p) => p.curve).length;
  const board = [...placed].sort(
    (a, b) => a.leg.arrival - b.leg.arrival || a.leg.flightNumber.localeCompare(b.leg.flightNumber)
  );
  const hrefFor = (leg: ScheduledAirborneLeg) =>
    leg.linkable ? `/check-flight/${leg.flightNumber}` : tailHref(site, leg.tail, leg.airline);
  const showMap = Boolean(basemapHref) && placed.some((p) => p.curve);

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
          )}
        </div>{" "}
        {showMap && (
          <AirMap
            placed={placed}
            basemapHref={basemapHref as string}
            asOf={asOf}
            hrefFor={hrefFor}
          />
        )}{" "}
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
        {board.length > 0 && (
          <div className="js-air-board mt-5 text-sm" hidden={pulse.now === 0}>
            <Eyebrow>Landing soonest first</Eyebrow>
            <ul className="js-air-top" data-open={BOARD_OPEN}>
              {board.slice(0, BOARD_OPEN).map(({ leg }) => (
                <Fragment key={rowKey(leg)}>
                  <BoardRow leg={leg} site={site} asOf={asOf} />{" "}
                </Fragment>
              ))}
            </ul>
            {board.length > BOARD_OPEN && (
              <details className="js-air-more mt-1">
                <summary className="cursor-pointer py-2 text-secondary hover:text-accent">
                  The rest of them
                </summary>
                <ul className="js-air-rest border-t border-subtle">
                  {board.slice(BOARD_OPEN).map(({ leg }) => (
                    <Fragment key={rowKey(leg)}>
                      <BoardRow leg={leg} site={site} asOf={asOf} />{" "}
                    </Fragment>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}{" "}
        {pulse.sparkline.length > 0 && pulse.peak > 0 && (
          <div className="mt-6 text-center">
            <Sparkline
              values={pulse.sparkline}
              peak={pulse.peak}
              className="h-16 w-full"
              label={`Starlink aircraft in the air, ${PULSE_WINDOW}. Peak ${fmt(pulse.peak)}.`}
            />
            <p className="text-xs text-muted mt-2 tabular-nums">
              Next 3 days: peak {fmt(pulse.peak)}, low {fmt(pulse.trough)} in the air at once.
            </p>
          </div>
        )}
      </Panel>
    </Section>
  );
}
