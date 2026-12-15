/**
 * The shop-exit rule replayed on the 8 Dec 2026 new-tail data file
 * (tests/fixtures/shop-exit-replay.ts says what the fixture holds): when each
 * plane would have been counted, against when it was.
 *
 * Fixed history, not a snapshot, so the figures are pinned: a change to the
 * rule that moves them has to say so here.
 */

import { describe, expect, test } from "bun:test";
import { normalizeAircraftType } from "../src/airlines/aircraft-families";
import { SHOP_EXIT_LINES } from "../src/database/sql/equipped";
import { median, replayPlane, replayPlanes, utc } from "./fixtures/shop-exit-replay";

const HOUR = 3600;
const results = replayPlanes().map(replayPlane);
const byTail = new Map(results.map((r) => [r.plane.tail, r]));
const hours = (from: number | null, to: number | null) =>
  from === null || to === null ? null : (to - from) / HOUR;

describe("the shop-exit rule on the data file's planes", () => {
  test("the fixture is the file's planes outside its outage batch, with our own times only", () => {
    expect(results.length).toBe(54);
    expect(Object.keys(results[0].plane)).toEqual([
      "tail",
      "type",
      "listed_utc",
      "counted_utc",
      "united_at_exit",
      "exit_route",
      "exit_flight",
      "exit_seen_utc",
      "exit_departs_utc",
      "note",
    ]);
  });

  test("it counts early only planes seen leaving a measured line, all of them at the listing", () => {
    const early = results.filter((r) => r.exitCountAt !== null);
    const pairs = new Set(SHOP_EXIT_LINES.map((l) => `${l.station} ${l.family}`));
    for (const r of early) {
      const station = r.plane.exit_route.split("-")[0];
      expect(pairs.has(`${station} ${normalizeAircraftType(r.plane.type)}`), r.plane.tail).toBe(
        true
      );
      // Never before the sheet lists it, and at once when both are known.
      expect(r.exitCountAt as number).toBeGreaterThanOrEqual(r.listedAt as number);
      expect(r.exitCountAt).toBe(Math.max(r.listedAt as number, utc(r.plane.exit_seen_utc)));
    }
    expect(early.map((r) => r.plane.tail).sort()).toEqual(
      [
        "N11206",
        "N14228",
        "N17301",
        "N17306",
        "N17309",
        "N17402",
        "N17425",
        "N17429",
        "N17430",
        "N17596",
        "N27205",
        "N37534",
        "N37536",
        "N37541",
        "N37542",
        "N47343",
        "N57409",
        "N76529",
        "N76532",
        "N76533",
        "N77426",
        "N77579",
        "N77584",
      ].sort()
    );
  });

  test("Wichita's 737-900s wait for United: N31412 as it was, and N32404 never counted", () => {
    expect(byTail.get("N31412")?.exitCountAt).toBeNull();
    expect(
      hours(byTail.get("N31412")?.listedAt ?? null, byTail.get("N31412")?.newCountAt ?? null)
    ).toBe(106);
    expect(byTail.get("N32404")?.newCountAt).toBeNull();
  });

  test("a plane the sheet does not list, or a ferry from another field, is never counted on it", () => {
    for (const tail of ["N581GJ", "N37449", "N57286"])
      expect(byTail.get(tail)?.newCountAt).toBeNull();
    for (const tail of [
      "N14527",
      "N76528",
      "N17529",
      "N78009",
      "N14530",
      "N673UA",
      "N758EV",
      "N27258",
    ]) {
      expect(byTail.get(tail)?.exitCountAt, tail).toBeNull();
    }
  });

  test("listing to count: median 27.0 hours before, about 2 minutes after; 22.7 hours to none since 29 Nov", () => {
    const counted = results.filter((r) => r.listedAt !== null && r.countedAt !== null);
    expect(counted.length).toBe(46);
    const before = counted.map((r) => hours(r.listedAt, r.countedAt) as number);
    const after = counted.map((r) => hours(r.listedAt, r.newCountAt) as number);
    expect(median(before)).toBeCloseTo(27.0, 1);
    expect(median(after)).toBeLessThan(0.1);
    const since = counted.filter((r) => (r.listedAt as number) >= utc("2026-11-29 00:00"));
    expect(since.length).toBe(18);
    expect(median(since.map((r) => hours(r.listedAt, r.countedAt) as number))).toBeCloseTo(22.7, 1);
    expect(median(since.map((r) => hours(r.listedAt, r.newCountAt) as number))).toBe(0);
    // 18 planes counted sooner, 824.7 plane-hours in all against the recorded counts.
    const sooner = counted.filter((r) => (r.newCountAt as number) < (r.countedAt as number));
    expect(sooner.length).toBe(18);
    const saved = sooner.reduce(
      (s, r) => s + (r.countedAt as number) - (r.newCountAt as number),
      0
    );
    expect(saved / HOUR).toBeCloseTo(824.7, 1);
  });

  test("the five days run past the count our reads made, for every plane listed under today's rules", () => {
    // From 26 Nov a single Starlink read counts a listed plane; before then a
    // count could trail the first read by up to two days.
    const today = results.filter(
      (r) =>
        r.exitEndsAt !== null &&
        r.countedAt !== null &&
        (r.listedAt as number) >= utc("2026-11-26 00:00")
    );
    expect(today.length).toBe(15);
    for (const r of today)
      expect(r.exitEndsAt as number, r.plane.tail).toBeGreaterThan(r.countedAt as number);
    // N17306 holds only because the clock starts at the departure: its ferry was
    // still scheduled 1.6 days after first seen, and it read Starlink 121 hours
    // after the listing.
    const n17306 = byTail.get("N17306");
    expect(n17306?.exitEndsAt).toBeGreaterThan(n17306?.countedAt as number);
    expect(utc(n17306?.plane.exit_seen_utc as string) + 5 * 24 * HOUR).toBeLessThan(
      n17306?.countedAt as number
    );
  });
});
