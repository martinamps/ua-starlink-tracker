/**
 * Two connections with near-equal odds and as many stops: the one that takes
 * less time door to door ranks first. More Starlink hours used to decide, which
 * is the longer trip: Fargo to Orlando for 30 Dec 2026 led with 11.4 hours by
 * Denver over 7.1 by Chicago, both at 76.5%.
 */

import { describe, expect, test } from "bun:test";
import { type Itinerary, compareItineraries } from "../src/scripts/starlink-predictor";

const trip = (via: string, ratio: number, starlinkHours: number, elapsed: number | null) =>
  ({
    via: [via],
    legs: [
      { route: `FAR-${via}`, flight_number: via },
      { route: `${via}-MCO`, flight_number: via },
    ],
    coverage: "full",
    coverage_ratio: ratio,
    expected_starlink_hours: starlinkHours,
    total_flight_hours: starlinkHours / ratio,
    elapsed_hours: elapsed,
  }) as unknown as Itinerary;
const order = (...trips: Itinerary[]) => trips.sort(compareItineraries).map((t) => t.via[0]);

const den = trip("DEN", 0.8607355, 5.1357, 11.3833);
const ord = trip("ORD", 0.8682921, 4.5296, 7.05);

describe("near-equal odds", () => {
  test("the shorter trip leads, whichever came first", () => {
    expect(order(den, ord)).toEqual(["ORD", "DEN"]);
    expect(order(ord, den)).toEqual(["ORD", "DEN"]);
  });

  test("a trip whose times we don't hold comes after one whose we do", () => {
    expect(order(trip("IAH", 0.868, 5, null), ord)).toEqual(["ORD", "IAH"]);
  });

  test("clearly better odds lead over an hour or two more, not over five", () => {
    expect(order(ord, trip("IAH", 0.97, 5, 9))).toEqual(["IAH", "ORD"]);
    expect(order(ord, trip("IAH", 0.95, 5, 12))).toEqual(["ORD", "IAH"]);
  });

  test("twelve points of Starlink aren't worth nearly four hours more", () => {
    // San Diego to Austin, planned from the schedules of late December 2026.
    expect(order(trip("SFO", 1, 6.4, 8.9), trip("DEN", 0.88, 4, 5.2))).toEqual(["DEN", "SFO"]);
  });

  test("two trips a hair apart in odds, four hours apart in length: the shorter leads", () => {
    // Bozeman to Madison, 24 Dec 2026: 9.3 hours at 96% stood above 5.4 at 95%.
    expect(order(trip("ORD", 0.9612, 5.9, 9.3), trip("DEN", 0.9468, 3.6, 5.4))).toEqual([
      "DEN",
      "ORD",
    ]);
  });

  test("equal times fall back to the Starlink hours", () => {
    expect(order(ord, trip("IAH", 0.867, 5, 7.05))).toEqual(["IAH", "ORD"]);
  });
});
