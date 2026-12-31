/**
 * A no for one leg, in a link's preview. The line is cut at 158 characters,
 * and a date in the next year prints its year: on 31 December the odds of the
 * leg that may also fly lost their end ("about 40%…").
 */
import { expect, test } from "bun:test";
import { type CheckFlightBody, renderFlightAnswer } from "../src/client/flight-answer";
import { readBackDescription } from "../src/server/app";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const leg = (origin: string, destination: string) => ({
  origin,
  destination,
  scheduled: false,
  departure_time: null,
  tail_number: null,
  hasStarlink: null,
});

test("the preview of a no for one leg keeps the other leg's odds whole on 31 December", () => {
  const answer = renderFlightAnswer(
    {
      hasStarlink: false,
      flights: [],
      legs: [
        {
          ...leg("LAX", "MCO"),
          scheduled: true,
          departure_time: at("2027-01-01T15:00:00Z"),
          tail_number: "N1NO",
          hasStarlink: false,
        },
        { ...leg("MCO", "SFO"), probability: 0.4, n_observations: 20 },
      ],
      fallback: {
        segments: [
          {
            tail_number: "N1NO",
            origin: "LAX",
            destination: "MCO",
            departure_time: at("2027-01-01T15:00:00Z"),
            hasStarlink: false,
          },
        ],
      },
    } as CheckFlightBody,
    {
      flightNumber: "UA1621",
      date: "2027-01-01",
      daysOut: 1,
      nowSec: at("2026-12-31T12:00:00Z"),
      zoneFor: () => undefined,
    } as Parameters<typeof renderFlightAnswer>[1]
  );
  const line = readBackDescription(
    "Aircraft as of Dec 31, 22:58 UTC.",
    `${answer.headline}.`,
    answer.rest ?? null
  );
  expect(line).toContain("No Starlink on UA1621 LAX → MCO on Jan 1, 2027.");
  expect(line).toContain("MCO → SFO");
  expect(line).not.toContain("…");
});
