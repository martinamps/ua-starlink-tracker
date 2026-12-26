/**
 * The planner links in the all-airlines comparison open a page that can do
 * what they offer.
 *
 * Seen live on 26 Dec 2026: "check route planner" beside Alaska on Washington
 * Dulles to Charlottesville opened alaskastarlinktracker.com/route-planner/IAD/CHO,
 * "Page not found". Alaska's planner lists a pair's nonstops and plans no
 * connection, so its rows carry no such link. United's open its planner's
 * search, which answers any pair.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { renderResult } from "../src/client/route-compare";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const now = unixNow();
let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeFreshDb();
  for (const [airline, tail, status] of [
    ["UA", "N111UA", "confirmed"],
    ["UA", "N221UA", "negative"],
    ["UA", "N222UA", "negative"],
    ["AS", "N801AK", "confirmed"],
    ["AS", "N802AK", "negative"],
    ["AS", "N803AK", "negative"],
  ] as const) {
    if (status === "confirmed") addPlane(db, tail, "Starlink", { airline });
    addFleet(db, tail, status, { airline, fleet: "mainline", verifiedAt: now });
  }
  const flies = (airline: string, tail: string, fn: string, o: string, d: string) =>
    addFlight(db, tail, fn, o, now + DAY_SEC, { arrivalAirport: d, airline });
  // United alone flies IAD-CHO. Alaska leaves from IAD, never from CHO.
  flies("UA", "N111UA", "UA1401", "IAD", "CHO");
  flies("UA", "N111UA", "UA1402", "CHO", "IAD");
  flies("AS", "N801AK", "AS401", "IAD", "SEA");
  flies("AS", "N801AK", "AS402", "SEA", "IAD");
  // Alaska alone flies SEA-ORD; United leaves from ORD, never from SEA.
  flies("AS", "N801AK", "AS404", "SEA", "ORD");
  flies("UA", "N111UA", "UA1403", "ORD", "IAD");
  app = createApp(db);
});
afterAll(() => db.close());

/** Each airline's row in the comparison, as the box draws it. */
async function compared(o: string, d: string) {
  const body = await jsonOf(app, `/api/compare-route?origin=${o}&destination=${d}`, HUB);
  return new Map<string, { base: string | null; words: string; link: string | null }>(
    body.results.map((r: Parameters<typeof renderResult>[0] & { airline: string }) => {
      const row = renderResult(r, o, d);
      const link = /href="([^"]+)"/.exec(row)?.[1].replaceAll("&amp;", "&") ?? null;
      return [r.airline, { base: r.routePlannerBase, words: readableText(row), link }];
    })
  );
}
const open = (link: string) => {
  const url = new URL(link);
  return bodyOf(app, url.pathname + url.search, url.host);
};

const PAIRS = ["IAD-CHO", "CHO-IAD", "IAD-SEA", "SEA-IAD", "SEA-ORD", "ORD-SEA"].map((pair) =>
  pair.split("-")
);

describe("planner links in the comparison", () => {
  test("Alaska's rows carry none: its planner plans no connection", async () => {
    for (const [o, d] of PAIRS) {
      const alaska = (await compared(o, d)).get("AS");
      expect([alaska?.base, alaska?.link], `${o}-${d}`).toEqual([null, null]);
    }
    expect((await compared("IAD", "CHO")).get("AS")?.words).toContain("No route data yet");
    // The page the link used to open.
    expect((await bodyOf(app, "/route-planner/IAD/CHO", AS)).status).toBe(404);
    // Both ends are Alaska's here, by way of Seattle, and the plan is empty.
    const plan = await jsonOf(app, "/api/plan-route?origin=IAD&destination=ORD", AS);
    expect(plan.itineraries).toEqual([]);
  });

  test("United's open its search", async () => {
    let followed = 0;
    for (const [o, d] of PAIRS) {
      for (const [airline, { link }] of await compared(o, d)) {
        if (!link) continue;
        followed++;
        expect(link).toBe(`https://${UA}/route-planner?origin=${o}&destination=${d}`);
        expect((await open(link)).status, `${airline} ${o}-${d}`).toBe(200);
      }
    }
    // Alaska's four pairs. United's own have a range, and a range has no link.
    expect(followed).toBe(4);
    expect((await bodyOf(app, "/route-planner/IAD/SEA", UA)).status).toBe(404);
  });

  test('"try a connection" opens the search, though the pair has a page', async () => {
    const own = makeFreshDb();
    try {
      for (const [tail, fleet, status] of [
        ["N111UA", "mainline", "confirmed"],
        ["N221UA", "mainline", "negative"],
        ["N222UA", "mainline", "negative"],
        ["N111EX", "express", "confirmed"],
      ]) {
        if (status === "confirmed") addPlane(own, tail, "Starlink");
        addFleet(own, tail, status, { verifiedAt: now });
        own.query("UPDATE united_fleet SET fleet = ? WHERE tail_number = ?").run(fleet, tail);
      }
      addFlight(own, "N111UA", "UA1500", "SFO", now + DAY_SEC, { arrivalAirport: "EWR" });
      const site = createApp(own);
      const body = await jsonOf(site, "/api/compare-route?origin=SFO&destination=EWR", HUB);
      const united = body.results.find((r: { airline: string }) => r.airline === "UA");
      expect(united.page).toBe(`https://${UA}/route-planner/SFO/EWR`);
      const row = renderResult(united, "SFO", "EWR");
      expect(readableText(row)).toContain("try a connection");
      // The page plans no connection; the search lists them.
      expect(row).toContain(`href="https://${UA}/route-planner?origin=SFO&amp;destination=EWR"`);
    } finally {
      own.close();
    }
  });

  test("the assistant's comparison says the same of the airline", async () => {
    const { text } = await mcpTool(app, HUB, "predict_route_starlink", {
      origin: "IAD",
      destination: "CHO",
    });
    expect(text).toContain("**Alaska Airlines**: no route data yet");
  });
});
