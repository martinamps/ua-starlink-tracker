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

export const airAloft = (l: AirLeg, now: number) => l.departure <= now && now < l.arrival;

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
  return `<li class="border-t border-subtle py-3 first:border-t-0"><div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"><span class="font-mono text-primary">${flight} <span class="whitespace-nowrap text-secondary">${esc(l.origin)} → ${esc(l.destination)}</span></span> <span class="text-xs text-muted tabular-nums">due ${esc(due)}</span></div> ${bar} <div class="flex flex-wrap justify-between gap-x-3 text-xs text-muted"><span>${plane}${type}</span> <span class="tabular-nums">left ${esc(left)}</span></div></li> `;
}

/** The plane glyph's length in map units at scale 1 (in-the-air.tsx's PLANE). */
const PLANE_LEN = 20;

/**
 * The two glyph sizes the map draws, in map units: phones get the large one,
 * since a 1000-unit map is about 316 px wide there. `gap` is how close two
 * marks may sit before they read as one: about a glyph's length, or a count
 * badge's width, whichever is wider, at that size.
 */
export const AIR_GLYPH = {
  lg: { scale: 1.9, badge: 24, font: 30, cls: "sm:hidden" },
  sm: { scale: 0.85, badge: 11, font: 13, cls: "hidden sm:inline" },
} as const;
export type AirGlyph = keyof typeof AIR_GLYPH;
export const airGap = (size: AirGlyph) =>
  Math.max(PLANE_LEN * AIR_GLYPH[size].scale, 2 * AIR_GLYPH[size].badge);

/** A mark on the map: one plane, or the planes that would overlap there. */
export interface AirMark {
  x: number;
  y: number;
  /** The nose's heading, for a single plane. */
  deg: number;
  legs: AirLeg[];
}

function airPoint(l: AirLeg, at: number): AirMark | null {
  if (!l.curve) return null;
  const t = airShare(l, at);
  const u = 1 - t;
  const [x0, y0, cx, cy, x2, y2] = l.curve;
  const x = u * u * x0 + 2 * u * t * cx + t * t * x2;
  const y = u * u * y0 + 2 * u * t * cy + t * t * y2;
  const dx = 2 * u * (cx - x0) + 2 * t * (x2 - cx);
  const dy = 2 * u * (cy - y0) + 2 * t * (y2 - cy);
  const deg = dx === 0 && dy === 0 ? 0 : Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
  return { x, y, deg, legs: [l] };
}

/**
 * The planes as marks, where any two closer than `gap` map units are one mark
 * that carries how many it holds: a hub's arrival and departure drawn 6 px
 * apart read as one plane, and the map then showed fewer than its count.
 * Merging repeats until no two marks are that close, so a merged mark never
 * sits on another; each holds its legs in the order given.
 */
export function airMarks(legs: AirLeg[], at: number, gap: number): AirMark[] {
  let marks = legs.map((l) => airPoint(l, at)).filter((m): m is AirMark => m !== null);
  const order = new Map(legs.map((l, i) => [l, i]));
  const g2 = gap * gap;
  for (;;) {
    const cell = new Map<string, number[]>();
    const key = (cx: number, cy: number) => `${cx},${cy}`;
    marks.forEach((m, i) => {
      const k = key(Math.floor(m.x / gap), Math.floor(m.y / gap));
      const held = cell.get(k);
      if (held) held.push(i);
      else cell.set(k, [i]);
    });
    const parent = marks.map((_, i) => i);
    const root = (i: number): number => {
      let r = i;
      while (parent[r] !== r) r = parent[r];
      return r;
    };
    let merged = false;
    marks.forEach((m, i) => {
      const cx = Math.floor(m.x / gap);
      const cy = Math.floor(m.y / gap);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (const j of cell.get(key(cx + ox, cy + oy)) ?? []) {
            if (j <= i) continue;
            const n = marks[j];
            if ((n.x - m.x) ** 2 + (n.y - m.y) ** 2 >= g2) continue;
            const a = root(i);
            const b = root(j);
            if (a !== b) {
              parent[Math.max(a, b)] = Math.min(a, b);
              merged = true;
            }
          }
        }
      }
    });
    if (!merged) return marks;
    const groups = new Map<number, AirMark[]>();
    marks.forEach((m, i) => {
      const r = root(i);
      const held = groups.get(r);
      if (held) held.push(m);
      else groups.set(r, [m]);
    });
    marks = [...groups.values()].map((group) => {
      const all = group.flatMap((m) => m.legs);
      all.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
      // Weighted by planes held, so the mark sits where its planes are.
      const w = (m: AirMark) => m.legs.length;
      const total = group.reduce((s, m) => s + w(m), 0);
      return {
        x: group.reduce((s, m) => s + m.x * w(m), 0) / total,
        y: group.reduce((s, m) => s + m.y * w(m), 0) / total,
        deg: group[0].deg,
        legs: all,
      };
    });
  }
}

const legTitle = (l: AirLeg) => `${l.flight} ${l.origin} to ${l.destination}, ${l.tail}`;

/** One mark at one glyph size. A single plane points along its curve and,
 * on wider screens, clicks through to its flight; on phones the planes sit
 * closer than a finger, and the board links each one. Several are a badge
 * with their number, linked to nothing: the board lists each. */
function airMarkSvg(m: AirMark, size: AirGlyph): string {
  const at = `translate(${m.x.toFixed(1)} ${m.y.toFixed(1)})`;
  if (m.legs.length > 1) {
    const { badge, font } = AIR_GLYPH[size];
    const title = `<title>${esc(`${m.legs.length} planes: ${m.legs.map(legTitle).join("; ")}`)}</title>`;
    return `<g transform="${at}">${title}<circle r="${badge}"/><text class="fill-surface stroke-none font-semibold" font-size="${font}" text-anchor="middle" dominant-baseline="central">${m.legs.length}</text></g>`;
  }
  const l = m.legs[0];
  const title = `<title>${esc(legTitle(l))}</title>`;
  const glyph = `<use href="#air-plane-${size}"/>`;
  const body = l.flightPage
    ? `<a href="/check-flight/${esc(l.flight)}" tabindex="-1" class="pointer-events-none sm:pointer-events-auto">${title}<circle r="14" class="fill-transparent stroke-none"/>${glyph}</a>`
    : `${title}${glyph}`;
  return `<g transform="${at} rotate(${m.deg})">${body}</g>`;
}

/** Every plane in the air at `at`, as marks at each glyph size: the page's
 * CSS shows the phone's set or the wider screens' set, and each set merges
 * by its own glyph's size. */
export function airPlanesSvg(legs: AirLeg[], at: number): string {
  return (Object.keys(AIR_GLYPH) as AirGlyph[])
    .map((size) => {
      const marks = airMarks(legs, at, airGap(size))
        .map((m) => airMarkSvg(m, size))
        .join("");
      return `<g class="${AIR_GLYPH[size].cls}">${marks}</g>`;
    })
    .join("");
}

/** The faint route line under a plane. */
export function airRouteSvg(l: AirLeg): string {
  const c = l.curve;
  return c ? `<path d="M${c[0]} ${c[1]}Q${c[2]} ${c[3]} ${c[4]} ${c[5]}"/>` : "";
}
