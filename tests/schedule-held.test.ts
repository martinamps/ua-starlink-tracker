/**
 * Whether a flight missing from the Starlink planes' schedule means anything:
 * only where that schedule was read as far as the hours the flight leaves in.
 */
import { describe, expect, test } from "bun:test";
import { HELD_SEC, scheduleHeld } from "../src/outlook/schedule-held";

const HOUR = 3600;
const DAY = 24 * HOUR;
const READ = Date.parse("2026-12-23T12:00:00Z") / 1000;

/** Ten departures an hour from `days` back to `until`, thinned past the read to `share`. */
function departures(days: number, until: number, share = 1): number[] {
  const out: number[] = [];
  for (let t = READ - days * DAY; t < until; t += 360)
    if (t < READ || ((t - READ) / 360) % 100 < share * 100) out.push(t);
  return out;
}

describe("scheduleHeld", () => {
  test("holds as far as the planes were read, and no further", () => {
    const read = departures(7, READ + 30 * HOUR);
    expect(scheduleHeld(read, READ, READ + 5 * HOUR)).toBe(true);
    expect(scheduleHeld(read, READ, READ + 27 * HOUR)).toBe(true);
    expect(scheduleHeld(read, READ, READ + 31 * HOUR)).toBe(false);
  });

  test("never past 36 hours, however full", () => {
    const read = departures(7, READ + 60 * HOUR);
    expect(scheduleHeld(read, READ, READ + HELD_SEC - 1)).toBe(true);
    expect(scheduleHeld(read, READ, READ + HELD_SEC)).toBe(false);
  });

  test("a feed that stopped stops telling: hours are counted from the last read", () => {
    const read = departures(7, READ + 30 * HOUR);
    const now = READ + 24 * HOUR;
    expect(scheduleHeld(read, READ, now + 3 * HOUR)).toBe(true);
    expect(scheduleHeld(read, READ, now + 10 * HOUR)).toBe(false);
  });

  test("a holiday's thinner day is held to three quarters of a usual one", () => {
    expect(scheduleHeld(departures(7, READ + 40 * HOUR, 0.85), READ, READ + 20 * HOUR)).toBe(true);
    expect(scheduleHeld(departures(7, READ + 40 * HOUR, 0.5), READ, READ + 5 * HOUR)).toBe(false);
  });

  test("a new database, a quiet hour and an empty log say nothing", () => {
    expect(scheduleHeld(departures(2, READ + 30 * HOUR), READ, READ + 5 * HOUR)).toBe(false);
    const few = departures(7, READ + 30 * HOUR).filter((_, i) => i % 5 === 0);
    expect(scheduleHeld(few, READ, READ + 5 * HOUR)).toBe(false);
    expect(scheduleHeld([], 0, READ)).toBe(false);
  });
});
