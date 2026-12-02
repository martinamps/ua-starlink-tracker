/**
 * Geometry for the stated-counts chart on /airlines (count-lines.tsx): where
 * each dated count sits, which airline gets a panel of its own, and where
 * each line's name goes. Pure, in the units of the SVG's viewBox, so the
 * chart is laid out on the server once per width and needs no script.
 *
 * What the picture may and may not say is held here:
 *  - a line joins an airline's own dated counts with straight segments and
 *    has exactly one vertex per count. A step would say the count stood still
 *    until the next statement, and a curve would draw values nobody stated;
 *    a straight segment is the plainest join between two marked points;
 *  - nothing is drawn past an airline's last count;
 *  - every scale is linear from zero, so a slope is aircraft per month. One
 *    airline far ahead of the rest gets a panel and a scale of its own over
 *    the same dates, said in the panel's caption, never a second axis on the
 *    others' plot.
 */

import type { CountPoint, CountSeries } from "../../airlines/count-history";
import { formatFactDate } from "../../airlines/rollout-facts";
import { fmt, monthYear } from "../ui/format";

/** The chart is drawn only while this many airlines have a line (two or more
 * dated counts); fewer, and it would be dots. */
export const MIN_LINES = 4;

/** The leading airline is set apart once its highest count is this many
 * times the next airline's: on one linear scale the rest would be squeezed
 * into the bottom half or less. */
const SET_APART_RATIO = 2;

/** Dark steps of eight hues, fixed order, checked against the panel surface
 * for separation under colour-vision deficiency and for 3:1 contrast. A ninth
 * airline gets the neutral ink: its name on the line still tells it apart. */
const SERIES_COLORS = [
  "#338ced",
  "#e76624",
  "#00a888",
  "#d28e05",
  "#e24d8b",
  "#0aac23",
  "#9887ef",
  "#eb6263",
];
const NEUTRAL_INK = "var(--color-text-secondary)";

export const seriesColor = (index: number) => SERIES_COLORS[index] ?? NEUTRAL_INK;

export const hasLine = (s: CountSeries) => s.points.length >= 2;

export const worthDrawing = (series: readonly CountSeries[]) =>
  series.filter(hasLine).length >= MIN_LINES;

const peak = (s: CountSeries) => Math.max(...s.points.map((p) => p.count));

/** Highest count first: the order of the table and of the spoken summary. */
export const byPeak = (series: readonly CountSeries[]) =>
  [...series].sort((a, b) => peak(b) - peak(a));

/** The airline drawn on a scale of its own, or null while one scale serves. */
export function setApart(series: readonly CountSeries[]): CountSeries | null {
  const [first, second] = byPeak(series);
  return first && second && peak(first) >= SET_APART_RATIO * peak(second) ? first : null;
}

export const countLabel = (p: Pick<CountPoint, "count" | "atLeast">) =>
  `${fmt(p.count)}${p.atLeast ? "+" : ""}`;

export const countWords = (p: Pick<CountPoint, "count" | "atLeast">) =>
  `${p.atLeast ? "more than " : ""}${fmt(p.count)}`;

/** The chart in words, for a reader who cannot see it. */
export function chartDescription(series: readonly CountSeries[]): string {
  const apart = setApart(series);
  const lines = byPeak(series).map(
    (s) =>
      `${s.name}: ${s.points.map((p) => `${countWords(p)} on ${formatFactDate(p.on)}`).join(", ")}.`
  );
  return [
    "Aircraft with Starlink as each airline stated it, by date.",
    ...lines,
    ...(apart ? [`${apart.name} is drawn on a scale of its own, above the others.`] : []),
  ].join(" ");
}

// ── Layout ───────────────────────────────────────────────────────────────────

export interface Variant {
  /** viewBox width; the SVG is shown at about this many CSS pixels. */
  width: number;
  /** Plot height of the panel that holds one airline set apart. */
  apartHeight: number;
  /** Plot height of the panel that holds everyone else, or everyone. */
  height: number;
  font: number;
}

export const VARIANTS = {
  phone: { width: 288, apartHeight: 84, height: 208, font: 11 },
  tablet: { width: 600, apartHeight: 104, height: 240, font: 12 },
  desktop: { width: 1000, apartHeight: 120, height: 280, font: 12 },
} as const satisfies Record<string, Variant>;

export type VariantKey = keyof typeof VARIANTS;

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface PlacedLabel {
  name: string;
  value: string;
  /** Baseline start of the text. */
  x: number;
  y: number;
  box: Box;
  /** From the line's last count to a name that could not sit beside it. */
  leader: [number, number, number, number] | null;
}

export interface PlacedSeries {
  series: CountSeries;
  color: string;
  /** One per count, in date order. */
  marks: Array<{ x: number; y: number; point: CountPoint }>;
  label: PlacedLabel;
}

export interface Panel {
  top: number;
  bottom: number;
  caption: string | null;
  captionY: number;
  ticks: Array<{ value: number; y: number }>;
  series: PlacedSeries[];
}

export interface ChartLayout {
  width: number;
  height: number;
  font: number;
  left: number;
  /** Where the dates end. Past it, to `gridRight`, is room for the names of
   * the lines that end last. */
  right: number;
  gridRight: number;
  /** Month starts inside the dates drawn; `label` is empty for an unlabelled tick. */
  months: Array<{ x: number; label: string }>;
  axisY: number;
  panels: Panel[];
}

const DAY = 86_400_000;
const MARK_R = 4;
const LABEL_GAP = MARK_R + 4;
/** The most of the width given up to names at the right-hand end. */
const MAX_NAME_ROOM = 0.35;
const LEFT = 32;
const RIGHT = 8;
const CAPTION_BAND = 20;
const PANEL_GAP = 12;
const AXIS_BAND = 22;
const MIN_TICK_GAP = 28;
const NICE = [1, 2, 2.5, 5, 10];

const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** The smallest round step of at least `raw`, whole aircraft only. */
function niceStep(raw: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const n of NICE) {
    const step = n * magnitude;
    if (step >= raw && Number.isInteger(step)) return step;
  }
  return 10 * magnitude;
}

/** A linear scale from zero: the tightest round top that leaves the highest
 * count a little headroom, with gridlines no closer than a label needs. */
export function countScale(max: number, height: number): { top: number; step: number } {
  let best: { top: number; step: number; n: number } | null = null;
  for (let n = 2; n <= Math.min(5, Math.floor(height / MIN_TICK_GAP)); n++) {
    const step = niceStep((max * 1.08) / n);
    const top = step * n;
    if (!best || top < best.top || (top === best.top && n > best.n)) best = { top, step, n };
  }
  return best ?? { top: niceStep(max * 1.08), step: niceStep(max * 1.08) };
}

const labelWidth = (s: CountSeries, font: number) =>
  (s.name.length + 1 + countLabel(s.points[s.points.length - 1]).length) * font * 0.6;

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** Whether the segment p→q passes through the box (Liang–Barsky). */
function crosses(p: [number, number], q: [number, number], box: Box): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const edges: Array<[number, number]> = [
    [-dx, p[0] - box.x0],
    [dx, box.x1 - p[0]],
    [-dy, p[1] - box.y0],
    [dy, box.y1 - p[1]],
  ];
  for (const [d, room] of edges) {
    if (d === 0) {
      if (room < 0) return false;
      continue;
    }
    const t = room / d;
    if (d < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

const grow = (box: Box, by: number): Box => ({
  x0: box.x0 - by,
  y0: box.y0 - by,
  x1: box.x1 + by,
  y1: box.y1 + by,
});

/** How many spots the search for a clash-free set of names may try. */
const SEARCH_BUDGET = 4000;

/**
 * A name for each line, beside its last count: to the right where there is
 * room, else above or below it, else above the line's last stretch, else
 * lifted clear on a short stem. A spot is free if the name stays inside the
 * plot and off every line, every marked count, every other name and every
 * stem. The names are placed together: where one airline's best spot leaves
 * another none, the first gives way.
 */
function placeLabels(
  drawn: Array<Omit<PlacedSeries, "label">>,
  bounds: Box,
  font: number
): PlacedSeries[] {
  const height = font + 3;
  const gap = LABEL_GAP;
  const markBox = (m: { x: number; y: number }): Box => ({
    x0: m.x - MARK_R - 1,
    y0: m.y - MARK_R - 1,
    x1: m.x + MARK_R + 1,
    y1: m.y + MARK_R + 1,
  });
  const marks = drawn.flatMap((d) => d.marks.map((m) => ({ of: d, last: false, box: markBox(m) })));
  for (const d of drawn) {
    const end = marks.filter((m) => m.of === d).at(-1);
    if (end) end.last = true;
  }
  const segments = drawn.flatMap((d) =>
    d.marks.slice(1).map((m, i): [[number, number], [number, number]] => [
      [d.marks[i].x, d.marks[i].y],
      [m.x, m.y],
    ])
  );
  const stemBox = ([x, y0, , y1]: [number, number, number, number]): Box => ({
    x0: x - 1,
    y0: Math.min(y0, y1),
    x1: x + 1,
    y1: Math.max(y0, y1),
  });
  const inside = (c: PlacedLabel) =>
    c.box.x0 >= bounds.x0 &&
    c.box.x1 <= bounds.x1 &&
    c.box.y0 >= bounds.y0 &&
    c.box.y1 <= bounds.y1;

  const spotsFor = (d: Omit<PlacedSeries, "label">): PlacedLabel[] => {
    const end = d.marks[d.marks.length - 1];
    const before = d.marks[d.marks.length - 2];
    const width = labelWidth(d.series, font);
    const at = (x0: number, y0: number, lifted = false): PlacedLabel => ({
      name: d.series.name,
      value: countLabel(end.point),
      x: x0,
      y: y0 + height - 4,
      box: { x0, y0, x1: x0 + width, y1: y0 + height },
      leader: lifted ? [end.x, end.y - MARK_R - 1, end.x, y0 + height + 1] : null,
    });
    const above = end.y - gap - height;
    const below = end.y + gap;
    return [
      at(end.x + gap, end.y - height / 2),
      at(end.x + MARK_R - width, above),
      at(end.x - MARK_R, above),
      at(end.x - width / 2, above),
      ...(before
        ? [at((before.x + end.x - width) / 2, Math.min(before.y, end.y) - 3 - height)]
        : []),
      at(end.x + MARK_R - width, below),
      at(end.x - MARK_R, below),
      at(end.x - gap - width, end.y - height / 2),
      ...[1, 2, 3, 4].flatMap((k) => {
        const y = above - k * (height + 2);
        return [at(end.x + MARK_R - width, y, true), at(end.x - width / 2, y, true)];
      }),
    ];
  };

  // Names keep a pixel of air from each other; a name may come right up to a
  // line or a mark, whose boxes already carry their rings.
  const clashes = (d: Omit<PlacedSeries, "label">, c: PlacedLabel, taken: readonly Box[]) => {
    const roomy = grow(c.box, 1);
    const stem = c.leader ? stemBox(c.leader) : null;
    const hits = (b: Box) => overlaps(roomy, b) || (stem !== null && overlaps(stem, b));
    return (
      taken.filter(hits).length +
      marks.filter(
        (m) =>
          overlaps(c.box, m.box) ||
          (stem !== null && !(m.of === d && m.last) && overlaps(stem, m.box))
      ).length +
      segments.filter(([p, q]) => crosses(p, q, c.box)).length
    );
  };
  const taking = (c: PlacedLabel) => [c.box, ...(c.leader ? [stemBox(c.leader)] : [])];

  // Rightmost first: a name at the right edge has the fewest places to go.
  const order = [...drawn].sort((a, b) => {
    const [ea, eb] = [a.marks[a.marks.length - 1], b.marks[b.marks.length - 1]];
    return eb.x - ea.x || ea.y - eb.y;
  });
  const spots = new Map(order.map((d) => [d, spotsFor(d).filter(inside)]));

  let budget = SEARCH_BUDGET;
  const search = (i: number, taken: readonly Box[]): PlacedLabel[] | null => {
    if (i === order.length) return [];
    for (const c of spots.get(order[i]) ?? []) {
      if (budget-- <= 0) return null;
      if (clashes(order[i], c, taken) > 0) continue;
      const rest = search(i + 1, [...taken, ...taking(c)]);
      if (rest) return [c, ...rest];
    }
    return null;
  };
  let chosen = search(0, []);
  if (!chosen) {
    // No clash-free set within the budget: each name takes its least bad spot.
    const taken: Box[] = [];
    chosen = order.map((d) => {
      // With no spot inside the plot at all, the first choice stands.
      const all = spots.get(d)?.length ? (spots.get(d) as PlacedLabel[]) : spotsFor(d).slice(0, 1);
      const c = [...all].sort((a, b) => clashes(d, a, taken) - clashes(d, b, taken))[0];
      taken.push(...taking(c));
      return c;
    });
  }
  const labels = new Map(order.map((d, i) => [d, (chosen as PlacedLabel[])[i]]));
  return drawn.map((d) => ({ ...d, label: labels.get(d) as PlacedLabel }));
}

/** Month starts across the dates drawn, labelled as often as they fit. */
function monthTicks(from: number, to: number, x: (ms: number) => number, font: number) {
  const starts: number[] = [];
  const d = new Date(from);
  let ms = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  while (ms <= to) {
    starts.push(ms);
    const m = new Date(ms);
    ms = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1);
  }
  const room = starts.length > 1 ? x(starts[1]) - x(starts[0]) : Number.POSITIVE_INFINITY;
  const every = Math.max(1, Math.ceil((font * 2.6) / room));
  return starts.map((start, i) => {
    const [month, year] = monthYear(new Date(start).toISOString().slice(0, 7)).split(" ");
    const january = new Date(start).getUTCMonth() === 0;
    const labelled = i % every === 0;
    return {
      x: x(start),
      label: labelled ? (january || i === 0 ? `${month} ${year}` : month) : "",
    };
  });
}

export function chartLayout(series: readonly CountSeries[], variant: Variant): ChartLayout {
  const { width, font } = variant;
  const left = LEFT;
  const gridRight = width - RIGHT;
  const apart = setApart(series);
  const groups = apart
    ? [
        {
          members: [apart],
          height: variant.apartHeight,
          caption: `${apart.name}, on its own scale`,
        },
        {
          members: series.filter((s) => s !== apart),
          height: variant.height,
          caption: "Every other airline",
        },
      ]
    : [{ members: [...series], height: variant.height, caption: null }];

  const days = series.flatMap((s) => s.points.map((p) => dayMs(p.on)));
  const [first, final] = [Math.min(...days), Math.max(...days)];
  const pad = Math.max((final - first) * 0.04, 4 * DAY);
  const [from, to] = [first - pad, final + pad];
  // The dates stop short of the right edge by as much as it takes for every
  // line's name to fit to the right of its last count.
  const nameRoom = Math.max(
    ...series.map((s) => {
      const along = (dayMs(s.points[s.points.length - 1].on) - from) / (to - from);
      const over = left + along * (width - left) + LABEL_GAP + labelWidth(s, font) - (width - 1);
      return over / along;
    })
  );
  const right = width - Math.min(Math.max(nameRoom, RIGHT), width * MAX_NAME_ROOM);
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);

  const panels: Panel[] = [];
  let cursor = 0;
  for (const group of groups) {
    const top = cursor + CAPTION_BAND;
    const bottom = top + group.height;
    const scale = countScale(Math.max(...group.members.map(peak)), group.height);
    const y = (count: number) => bottom - (count / scale.top) * (bottom - top);
    const ticks = Array.from({ length: scale.top / scale.step + 1 }, (_, i) => ({
      value: i * scale.step,
      y: y(i * scale.step),
    }));
    const drawn = group.members.map((s) => ({
      series: s,
      color: seriesColor(series.indexOf(s)),
      marks: s.points.map((point) => ({ x: x(dayMs(point.on)), y: y(point.count), point })),
    }));
    panels.push({
      top,
      bottom,
      caption: group.caption,
      captionY: top - 7,
      ticks,
      series: placeLabels(
        drawn,
        { x0: left + 2, y0: top - 4, x1: width - 1, y1: bottom - 2 },
        font
      ),
    });
    cursor = bottom + PANEL_GAP;
  }
  const axisY = cursor - PANEL_GAP;
  return {
    width,
    height: axisY + AXIS_BAND,
    font,
    left,
    right,
    gridRight,
    months: monthTicks(from, to, x, font),
    axisY,
    panels,
  };
}
