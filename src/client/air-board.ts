/**
 * /fleet's in-the-air block as data and markup, for the server's first frame
 * and the fleet script's later ones. The page ships every leg once, as one
 * compact JSON block, and draws at most a phone screen of board rows; the
 * script draws the planes and the rest of the board from the same data, so a
 * busy hour (400+ planes) costs the page tens of kilobytes, not a megabyte.
 */
import { zonedDeparture } from "../components/ui/format";
import { esc } from "./esc";
import { meterHtml } from "./meter";

/** One leg as shipped: [flight, flight page?, tail, tail page?, origin,
 * destination, departure and arrival in seconds from asOf, index into
 * `types` or -1, the curve's control point or 0 when the leg is off the map]. */
export type AirWireLeg = [
  string,
  0 | 1,
  string,
  0 | 1,
  string,
  string,
  number,
  number,
  number,
  [number, number] | 0,
];

export interface AirData {
  /** The second the server placed the legs for. */
  asOf: number;
  /** The last second the legs cover: departures after it aren't in them, so
   * no count past it can be stood behind. */
  until: number;
  /** Landing soonest first. */
  legs: AirWireLeg[];
  /** Each airport's IANA zone, where known. */
  zones: Record<string, string>;
  /** Each on-map airport's dot, in map units. */
  dots: Record<string, [number, number]>;
  aircraftTypes: string[];
}

/** A leg as the drawing code reads it. */
export interface AirLeg {
  flight: string;
  flightPage: boolean;
  tail: string;
  tailPage: boolean;
  origin: string;
  destination: string;
  departure: number;
  arrival: number;
  aircraftType: string | null;
  /** x0 y0 cx cy x2 y2, or null off the map. */
  curve: [number, number, number, number, number, number] | null;
}

export const AIR_DATA_ID = "in-the-air-data";
/** Board rows the server draws, and the script keeps open: a phone screen's worth. */
export const BOARD_OPEN = 8;

const ACCENT = "var(--color-accent)";

export function expandAir(data: AirData): AirLeg[] {
  return data.legs.map(([flight, fp, tail, tp, origin, destination, d, a, ti, ctl]) => {
    const p0 = data.dots[origin];
    const p2 = data.dots[destination];
    return {
      flight,
      flightPage: fp === 1,
      tail,
      tailPage: tp === 1,
      origin,
      destination,
      departure: data.asOf + d,
      arrival: data.asOf + a,
      aircraftType: data.aircraftTypes[ti] ?? null,
      curve: ctl && p0 && p2 ? [p0[0], p0[1], ctl[0], ctl[1], p2[0], p2[1]] : null,
    };
  });
}

type Timed = Pick<AirLeg, "departure" | "arrival">;

export const airAloft = (l: Timed, now: number) => l.departure <= now && now < l.arrival;

export function airShare(l: AirLeg, now: number): number {
  if (l.arrival <= l.departure) return now >= l.arrival ? 1 : 0;
  return Math.max(0, Math.min(1, (now - l.departure) / (l.arrival - l.departure)));
}

/**
 * The second to draw for at browser time `now`: now itself while the data
 * covers it, else the data's last second, flagged stale. A count is never
 * stamped with a time the data can't speak for.
 */
export function airFrame(data: Pick<AirData, "until">, now: number) {
  return now > data.until ? { at: data.until, stale: true } : { at: now, stale: false };
}

/**
 * The legs in the air at clock `now`, framed as airFrame frames it: the one
 * count United's home line, /fleet's first frame and the fleet script's later
 * ones all show, so at the same second the pages agree.
 */
export function airAloftAt<L extends Timed>(legs: L[], until: number, now: number) {
  const frame = airFrame({ until }, now);
  return { ...frame, aloft: legs.filter((l) => airAloft(l, frame.at)) };
}

/** One board row: flight, route, due time, a progress bar, tail, type, left. */
export function airRowHtml(l: AirLeg, zones: Record<string, string>, at: number): string {
  const due = zonedDeparture(l.arrival, zones[l.destination]).time;
  const left = zonedDeparture(l.departure, zones[l.origin]).time;
  const flight = l.flightPage
    ? `<a href="/check-flight/${esc(l.flight)}" class="text-accent hover:underline">${esc(l.flight)}</a>`
    : esc(l.flight);
  const plane = l.tailPage
    ? `<a href="/fleet/${esc(l.tail)}" class="font-mono text-secondary hover:text-accent">${esc(l.tail)}</a>`
    : `<span class="font-mono">${esc(l.tail)}</span>`;
  const type = l.aircraftType ? ` · ${esc(l.aircraftType)}` : "";
  const bar = meterHtml(airShare(l, at), { color: ACCENT, size: "xs", className: "my-1.5" });
  return `<li class="border-t border-subtle py-3 first:border-t-0"><div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"><span class="font-mono text-primary">${flight} <span class="text-secondary">${esc(l.origin)} → ${esc(l.destination)}</span></span> <span class="text-xs text-muted tabular-nums">due ${esc(due)}</span></div> ${bar} <div class="flex flex-wrap justify-between gap-x-3 text-xs text-muted"><span>${plane}${type}</span> <span class="tabular-nums">left ${esc(left)}</span></div></li> `;
}

/** One plane on the map, nose along the curve at its share of flight time.
 * Wider screens click through to the flight; on phones the planes sit closer
 * than a finger, and the board links each one. */
export function airPlaneSvg(l: AirLeg, at: number): string {
  if (!l.curve) return "";
  const t = airShare(l, at);
  const u = 1 - t;
  const [x0, y0, cx, cy, x2, y2] = l.curve;
  const x = u * u * x0 + 2 * u * t * cx + t * t * x2;
  const y = u * u * y0 + 2 * u * t * cy + t * t * y2;
  const dx = 2 * u * (cx - x0) + 2 * t * (x2 - cx);
  const dy = 2 * u * (cy - y0) + 2 * t * (y2 - cy);
  const deg = dx === 0 && dy === 0 ? 0 : Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
  const title = `<title>${esc(`${l.flight} ${l.origin} to ${l.destination}, ${l.tail}`)}</title>`;
  const glyph = `<use href="#air-plane-lg" class="sm:hidden"/><use href="#air-plane-sm" class="hidden sm:inline"/>`;
  const body = l.flightPage
    ? `<a href="/check-flight/${esc(l.flight)}" tabindex="-1" class="pointer-events-none sm:pointer-events-auto">${title}<circle r="14" class="fill-transparent stroke-none"/>${glyph}</a>`
    : `${title}${glyph}`;
  return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${deg})">${body}</g>`;
}

/** The faint route line under a plane. */
export function airRouteSvg(l: AirLeg): string {
  const c = l.curve;
  return c ? `<path d="M${c[0]} ${c[1]}Q${c[2]} ${c[3]} ${c[4]} ${c[5]}"/>` : "";
}
