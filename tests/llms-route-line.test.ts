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
      "lists every nonstop seen in the past week with its Starlink odds (from its own recent flights, or by aircraft type where it has too few)"
    );
    expect(line).toContain("and any Starlink plane assigned (");
    expect(line).not.toContain("assigned plane");
    expect(line).not.toContain("we can name");
  });

  test("on a site with no per-flight model says every row is priced by aircraft type", async () => {
    // Alaska prices every row by its type or its chart (legOdds): no flight's
    // own history is ever the source there.
    expect(AIRLINES.AS.flightHistoryModel).toBe(false);
    const line = routeLine(await llms(SITES.alaska.canonicalHost));
    expect(line).toContain("/route-planner/");
    expect(line).toContain("with its Starlink odds (by aircraft type), departure time");
    expect(line).not.toContain("own recent flights");
  });
});
