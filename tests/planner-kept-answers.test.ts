/**
 * What the planner keeps between asks stays what it would work out, and stays
 * bounded.
 *
 * The search keeps each clock conversion under its inputs (pureMemo). A key
 * that leaves an input out answers one zone's question with another's, and
 * only on the plans that cross both; a map that is never dropped grows with
 * every distinct instant asked. The slow-plan log line is keyed by the
 * request's shape, and one field of that shape is a number the caller typed.
 */

import { heapStats } from "bun:jsc";
import { describe, expect, test } from "bun:test";
import { pureMemo, zoneDate } from "../src/scripts/starlink-predictor";
import { slowPlanShape } from "../src/server/app";
import { localDateISO } from "../src/utils/airport-tz";
import { createLogThrottle } from "../src/utils/log-throttle";

describe("kept clock conversions", () => {
  // Zones a day apart at one instant, and offsets that are not whole hours, so
  // two instants within one UTC hour fall on different local days.
  const zones = [
    "Pacific/Kiritimati",
    "Pacific/Honolulu",
    "America/Chicago",
    "Asia/Kolkata",
    "Asia/Kathmandu",
    "Australia/Lord_Howe",
    "America/St_Johns",
    "UTC",
  ];

  test("a kept local date is the computed one, per zone and to the instant", () => {
    const start = Date.UTC(2026, 10, 1) / 1000;
    const instants: number[] = [];
    for (let m = 0; m < 2 * 1440; m += 5) instants.push(start + m * 60);
    let asked = 0;
    // Twice: the second pass reads what the first kept.
    for (let pass = 0; pass < 2; pass++) {
      for (const sec of instants) {
        for (const zone of zones) {
          expect(zoneDate(sec, zone)).toBe(localDateISO(sec, zone));
          asked++;
        }
      }
    }
    expect(asked).toBe(2 * instants.length * zones.length);
    // The set really holds what a short key would confuse.
    const sec = instants[0];
    expect(new Set(zones.map((z) => localDateISO(sec, z))).size).toBeGreaterThan(1);
    const splitsAnHour = instants.some(
      (t, i) =>
        i > 0 &&
        Math.floor(t / 3600) === Math.floor(instants[i - 1] / 3600) &&
        zones.some((z) => localDateISO(t, z) !== localDateISO(instants[i - 1], z))
    );
    expect(splitsAnHour).toBe(true);
  });

  test("a kept answer is not computed again, under each of its three keys", () => {
    const kept = pureMemo<string, number, number, string>(100);
    let computes = 0;
    const ask = (a: string, b: number, c: number) =>
      kept(a, b, c, () => {
        computes++;
        return `${a}|${b}|${c}`;
      });
    for (let pass = 0; pass < 2; pass++) {
      for (const a of ["x", "y"]) {
        for (const b of [1, 2]) {
          for (const c of [0, 7]) expect(ask(a, b, c)).toBe(`${a}|${b}|${c}`);
        }
      }
    }
    expect(computes).toBe(8);
  });

  test("at its cap the map is dropped whole and starts again", () => {
    const cap = 5;
    const kept = pureMemo<string, number, 0, number>(cap);
    let computes = 0;
    const ask = (i: number) => kept("z", i, 0, () => ++computes);
    for (let i = 0; i < cap; i++) ask(i);
    expect(computes).toBe(cap);
    for (let i = 0; i < cap; i++) ask(i);
    expect(computes).toBe(cap);
    // One past the cap: everything kept goes.
    ask(cap);
    const afterDrop = computes;
    for (let i = 0; i < cap; i++) ask(i);
    expect(computes).toBeGreaterThan(afterDrop);
    // And it never holds more than the cap: distinct asks keep being computed.
    const before = computes;
    for (let round = 0; round < 3; round++) for (let i = 0; i < 4 * cap; i++) ask(1000 + i);
    expect(computes - before).toBeGreaterThanOrEqual(2 * 4 * cap);
  });
});

describe("the cap on kept clock conversions", () => {
  // The cap is what holds the kept maps to their memory: one of these maps
  // filled to it in the worst shape (a middle key per answer, as one zone's
  // instants are) holds about 5 MB, so three such maps and the small next-day
  // one stay near the 22 MB the planner's comment promises. A cap removed, or
  // raised back toward the 100,000 it once was, holds several times that.
  const BUDGET_MB = 7.5;

  test("one map asked far past its cap in the worst shape stays inside its share", () => {
    const heapMb = () => {
      Bun.gc(true);
      return heapStats().heapSize / 1e6;
    };
    const start = Date.UTC(2027, 0, 1) / 1000;
    const base = heapMb();
    let peak = 0;
    for (let i = 0; i < 40_000; i++) {
      zoneDate(start + i * 60, "America/Chicago");
      if (i % 2_500 === 2_499) peak = Math.max(peak, heapMb() - base);
    }
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(BUDGET_MB);
  });
});

describe("slow-plan log shape", () => {
  const key = (stops: number) => JSON.stringify(slowPlanShape(false, stops, 1234));

  test("max_stops is 0 to 3, or one fixed value for anything else", () => {
    for (const stops of [0, 1, 2, 3]) expect(slowPlanShape(true, stops, 0).max_stops).toBe(stops);
    const odd = [-1, -123456789, 4, 99, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0.5];
    const keys = new Set(odd.map(key));
    expect(keys.size).toBe(1);
    for (const stops of odd) expect(slowPlanShape(true, stops, 0).max_stops).toBeNull();
    expect(keys.has(key(2))).toBe(false);
  });

  test("no caller's number adds a throttle key", () => {
    const keys = new Set<string>();
    for (const dated of [true, false]) {
      for (let stops = -50; stops <= 50; stops++) {
        for (const miles of [null, Number.NaN, -3, 0, 249, 251, 5000.4, 12_451, 1e12]) {
          const shape = slowPlanShape(dated, stops, miles);
          keys.add(JSON.stringify(shape));
          if (shape.miles !== null) {
            expect(shape.miles % 500).toBe(0);
            expect(shape.miles).toBeGreaterThanOrEqual(0);
            expect(shape.miles).toBeLessThanOrEqual(12_500);
          }
        }
      }
    }
    // dated x five stop values x the distances above (null, 0, 500, 5000, 12500).
    expect(keys.size).toBe(2 * 5 * 5);
  });
});

describe("a log throttle with a bound", () => {
  test("holds no more keys than its bound, and still limits each", () => {
    const allow = createLogThrottle(1000, 3);
    for (const k of ["a", "b", "c"]) expect(allow(k, 0)).toBe(0);
    // Full, and no interval has passed: a new key gets no line.
    expect(allow("d", 10)).toBeNull();
    expect(allow("e", 20)).toBeNull();
    // The held keys are throttled as before.
    expect(allow("a", 30)).toBeNull();
    // Once the intervals pass, a new key takes a freed place.
    expect(allow("d", 1000)).toBe(0);
    expect(allow("a", 1000)).toBe(0);
    expect(allow("d", 1500)).toBeNull();
  });

  test("without a bound it behaves as it did", () => {
    const allow = createLogThrottle(1000);
    for (let i = 0; i < 50; i++) expect(allow(`k${i}`, 0)).toBe(0);
    expect(allow("k0", 500)).toBeNull();
    expect(allow("k0", 1000)).toBe(1);
  });
});
