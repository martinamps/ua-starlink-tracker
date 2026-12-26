/**
 * Where each airport's name goes on the /routes map. Pure, in map units.
 */
export interface NamedDot {
  code: string;
  x: number;
  y: number;
  /** The dot's radius. */
  r: number;
}

export interface PlacedName {
  code: string;
  /** Middle of the text. */
  x: number;
  y: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

const boxAround = (x: number, y: number, w: number, h: number): Box => ({
  x0: x - w,
  y0: y - h,
  x1: x + w,
  y1: y + h,
});

/** The room a character of the map's monospace face takes, in ems: its width,
 * and its capitals' height with air above and below. */
const CHAR_EM = 0.62;
const LINE_EM = 1;
const GAP = 4;

/**
 * Names for the airports given, busiest first. Each goes right of its dot, or
 * else left of it, below it or above it: the first place that is inside the
 * map and clear of the names before it and of every named dot, or failing
 * that of the names alone. An airport with no such place goes unnamed, as
 * every quieter one does.
 */
export function placeNames(
  busiestFirst: readonly NamedDot[],
  font: number,
  map: { width: number; height: number }
): PlacedName[] {
  const dots: Box[] = busiestFirst.map(({ x, y, r }) => boxAround(x, y, r, r));
  const names: Box[] = [];
  const placed: PlacedName[] = [];
  for (const { code, x, y, r } of busiestFirst) {
    const w = (code.length * CHAR_EM * font) / 2;
    const h = (LINE_EM * font) / 2;
    const spots = [
      { x: x + r + GAP + w, y },
      { x: x - r - GAP - w, y },
      { x, y: y + r + GAP + h },
      { x, y: y - r - GAP - h },
    ]
      .map((c) => ({ ...c, box: boxAround(c.x, c.y, w, h) }))
      .filter(
        ({ box }) =>
          box.x0 >= 0 &&
          box.y0 >= 0 &&
          box.x1 <= map.width &&
          box.y1 <= map.height &&
          !names.some((n) => overlaps(n, box))
      );
    const spot = spots.find(({ box }) => !dots.some((d) => overlaps(d, box))) ?? spots[0];
    if (!spot) continue;
    names.push(spot.box);
    placed.push({ code, x: spot.x, y: spot.y });
  }
  return placed;
}
