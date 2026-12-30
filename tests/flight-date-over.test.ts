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
    () => []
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
