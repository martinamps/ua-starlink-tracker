import { expect, test } from "bun:test";
import { flightDateOver } from "../src/api/flown-record";

// UA test number known from Newark (midnight 05:00Z) and Honolulu (10:00Z).
const routes = {
  getFlightRoutePairs: () => ["EWR", "HNL"].map((departure_airport) => ({ departure_airport })),
};
const over = (iso: string, leg?: { origin?: string }) =>
  flightDateOver(
    routes as never,
    ["UA1"],
    { date: "2026-12-26", daysOut: -1, now: Date.parse(iso) / 1000 },
    leg,
    []
  );

test("a leg's date ends at the leg's own airport", () => {
  expect(over("2026-12-27T07:00:00Z", { origin: "EWR" })).toBe(true);
  expect(over("2026-12-27T07:00:00Z", { origin: "HNL" })).toBe(false);
  expect(over("2026-12-27T10:01:00Z", { origin: "HNL" })).toBe(true);
});

test("a number's date ends where it ends last", () => {
  expect(over("2026-12-27T07:00:00Z")).toBe(false);
  expect(over("2026-12-27T10:01:00Z")).toBe(true);
});

test("a leg beyond the page's four routes, and tonight's new airport, both hold the date open", () => {
  // The island hopper: Honolulu's day is the last of six to end.
  const hopper = ["TKK", "PNI", "MAJ", "KWA", "KSA", "HNL"];
  const reader = {
    getFlightRoutePairs: (_: string[], max = 4) =>
      hopper.slice(0, max).map((departure_airport) => ({ departure_airport })),
  };
  const at = (iso: string) => ({ date: "2026-12-31", daysOut: 0, now: Date.parse(iso) / 1000 });
  const early = at("2026-12-31T16:00:00Z");
  expect(flightDateOver(reader as never, ["UA154"], early, undefined, [])).toBe(false);
  // Known from Newark alone, and leaving San Francisco at 10:30 PM (06:30Z).
  const newark = { getFlightRoutePairs: () => [{ departure_airport: "EWR" }] };
  const tonight = { date: "2026-12-29", daysOut: -1, now: Date.parse("2026-12-30T05:30Z") / 1000 };
  const rows = [{ departure_airport: "KSFO" }];
  expect(flightDateOver(newark as never, ["UA1"], tonight, undefined, rows)).toBe(false);
});
