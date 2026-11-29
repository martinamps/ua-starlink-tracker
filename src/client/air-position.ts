/**
 * Where a plane would be if it kept to its schedule: the share of its
 * scheduled time gone, laid along the same curve /routes draws between two
 * airports (a quadratic through the projected great-circle midpoint). One
 * module for the server's first frame and the browser's later ones, so the
 * two can never place a plane two ways. An estimate, never a tracked fix.
 */

export interface LegCurve {
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x2: number;
  y2: number;
}

/** 0..1 of the scheduled time gone at `now`. */
export function scheduledShare(departure: number, arrival: number, now: number): number {
  if (arrival <= departure) return now >= arrival ? 1 : 0;
  return Math.max(0, Math.min(1, (now - departure) / (arrival - departure)));
}

/** The point at share `t` of the curve, and its heading in degrees (0 = east,
 * clockwise, as an SVG rotate() reads it). */
export function pointOnLeg(c: LegCurve, t: number): { x: number; y: number; deg: number } {
  const u = 1 - t;
  const x = u * u * c.x0 + 2 * u * t * c.cx + t * t * c.x2;
  const y = u * u * c.y0 + 2 * u * t * c.cy + t * t * c.y2;
  const dx = 2 * u * (c.cx - c.x0) + 2 * t * (c.x2 - c.cx);
  const dy = 2 * u * (c.cy - c.y0) + 2 * t * (c.y2 - c.cy);
  const deg = dx === 0 && dy === 0 ? 0 : (Math.atan2(dy, dx) * 180) / Math.PI;
  return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, deg: Math.round(deg) };
}

/** The SVG transform that puts a glyph drawn nose-east at 0,0 on the curve. */
export function legTransform(c: LegCurve, t: number): string {
  const p = pointOnLeg(c, t);
  return `translate(${p.x} ${p.y}) rotate(${p.deg})`;
}

/** Whether a leg is in the air at `now` by its schedule. */
export const scheduledAloft = (departure: number, arrival: number, now: number) =>
  departure <= now && now < arrival;
