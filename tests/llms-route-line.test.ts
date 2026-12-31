/**
 * llms.txt's route and airport lines say what the pages say since #691: odds
 * priced by a flight's own history or by its aircraft type, and the Starlink
 * plane we see assigned, never "the assigned plane": the updater follows only
 * planes we list as Starlink, so a row with no plane may have one we don't
 * follow.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const llms = async (host: string) => (await app.dispatch(req("/llms.txt", host))).text();
const routeLine = (body: string) =>
  body.split("\n").find((l) => l.includes("flight should I book for Starlink?")) ?? "";

describe("llms.txt's route line", () => {
  test("on United names both ways a flight is priced and the Starlink plane, not any plane", async () => {
    const line = routeLine(await llms(SITES.united.canonicalHost));
    expect(line).toContain("/route-planner/");
    expect(line).toContain(
      "lists the nonstops we saw in the past week with their Starlink odds (from each flight's own recent history, or by aircraft type where it has too little)"
    );
    expect(line).toContain("and any Starlink plane assigned (");
    expect(line).not.toContain("assigned plane");
    expect(line).not.toContain("we can name");
  });

  test("on a site with no per-flight model says rows go by aircraft type and a leg's own departures", async () => {
    // Alaska prices a row by its type or its chart, with the leg's own
    // departures where they tell enough (legOdds, sightedLegShare).
    expect(AIRLINES.AS.flightHistoryModel).toBe(false);
    const line = routeLine(await llms(SITES.alaska.canonicalHost));
    expect(line).toContain("/route-planner/");
    expect(line).toContain(
      "with their Starlink odds (by aircraft type and, where we have seen enough, the flight's own recent departures), departure time"
    );
    expect(line).not.toContain("own recent history");
  });

  test("our own checks are named where they read the Wi-Fi, and nowhere else", async () => {
    const facts = async (host: string) =>
      (await llms(host)).split("\n").find((l) => l.includes("This tracker is independent")) ?? "";
    expect(await facts(SITES.united.canonicalHost)).toContain("our own checks of united.com");
    expect(await facts(SITES.alaska.canonicalHost)).toContain("community reports");
    expect(await facts(SITES.alaska.canonicalHost)).not.toContain("our own checks");
  });

  test("only a planner that plans connections is said to compare them", async () => {
    expect(await llms(SITES.united.canonicalHost)).toContain(
      "compares the nonstop with Starlink connections"
    );
    // Alaska's planner answers a pair with its nonstops and no itinerary.
    expect(await llms(SITES.alaska.canonicalHost)).not.toContain("Starlink connections");
  });
});
