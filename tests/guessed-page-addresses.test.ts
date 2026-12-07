/**
 * Addresses an assistant guesses for a person: /flight/{number} and
 * /flights/{number} for /check-flight/, /route/{pair} for /route-planner/,
 * /airport/{code} and /airports/{code} for /routes/.
 *
 * The rule pinned: a guess goes in one permanent hop to the page that already
 * answers it, only where that page serves, and every other guess stays the
 * 404 it was. None of these addresses is listed anywhere or becomes a metric
 * tag. Seeded on a fresh database, so every flight is one the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string, method = "GET") =>
  app.dispatch(req(path, host, { method, headers: { "x-forwarded-for": "127.0.0.1" } }));

/** One permanent hop, and the address it names answers 200 itself. */
async function expectOneHop(path: string, host: string, to: string) {
  const res = await get(path, host);
  expect(res.status, `${host}${path}`).toBe(301);
  expect(res.headers.get("location"), `${host}${path}`).toBe(to);
  const target = new URL(to);
  const landed = await get(target.pathname, target.host);
  expect(landed.status, `${to} after ${host}${path}`).toBe(200);
}

async function expectPlain404(path: string, host: string) {
  const res = await get(path, host);
  expect(res.status, `${host}${path}`).toBe(404);
  expect(res.headers.get("location"), `${host}${path}`).toBeNull();
}

beforeAll(() => {
  db = makeFreshDb();
  const soon = Math.floor(Date.now() / 1000) + 6 * 3600;
  addPlane(db, "N1UA", "Starlink");
  addFleet(db, "N1UA", "confirmed", { verifiedWifi: "Starlink" });
  addFlight(db, "N1UA", "UA2056", "LAX", soon, { arrivalAirport: "SFO" });
  addPlane(db, "N7AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N7AS", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N7AS", "AS307", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
  app = createApp(db);
});

describe("a guessed address for a flight", () => {
  test("an airline's site sends its own flight to the flight's page, whatever the spelling", async () => {
    for (const path of [
      "/flight/UA2056",
      "/flights/UA2056",
      "/flight/ua2056",
      "/flights/UA2056/",
    ]) {
      await expectOneHop(path, UA, `https://${UA}/check-flight/UA2056`);
    }
    await expectOneHop("/flight/AS307", AS, `https://${AS}/check-flight/AS307`);
    // A flight this site's check takes has a page whether or not rows are held.
    await expectOneHop("/flight/UA9", UA, `https://${UA}/check-flight/UA9`);
  });

  test("a real day rides along, and anything else in its place is no flight's address", async () => {
    const res = await get("/flight/UA2056/2026-12-05", UA);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(`https://${UA}/check-flight/UA2056/2026-12-05`);
    await expectPlain404("/flight/UA2056/2026-02-31", UA);
    await expectPlain404("/flight/UA2056/history", UA);
    await expectPlain404("/flight/UA2056/2026-12-05/more", UA);
  });

  test("the hub sends a flight straight to its airline's own site, in one hop", async () => {
    await expectOneHop("/flight/UA2056", HUB, `https://${UA}/check-flight/UA2056`);
    await expectOneHop("/flights/AS307", HUB, `https://${AS}/check-flight/AS307`);
  });

  test("a flight this host's check does not take stays a 404", async () => {
    for (const [path, host] of [
      ["/flight/AS307", UA],
      ["/flight/UA2056", AS],
      ["/flight/DL5", UA],
      ["/flight/DL5", HUB],
      ["/flight/QR1", HUB],
      ["/flight/UA0", UA],
      ["/flight/N1UA", UA],
      ["/flight/LAX", UA],
      ["/flight/", UA],
      ["/flights", UA],
      ["/flight/%3Cscript%3E", UA],
      ["/flight/%E0%A4%A", UA],
    ] as const) {
      await expectPlain404(path, host);
    }
  });
});

describe("a guessed address for a route or an airport", () => {
  test("a pair with data goes to its route page, by a dash or a slash", async () => {
    for (const path of ["/route/LAX-SFO", "/route/LAX/SFO", "/route/lax-sfo", "/route/LAX-SFO/"]) {
      await expectOneHop(path, UA, `https://${UA}/route-planner/LAX/SFO`);
    }
    await expectOneHop("/route/SEA-PDX", AS, `https://${AS}/route-planner/SEA/PDX`);
  });

  test("the hub sends a pair to its own page for the two airports", async () => {
    await expectOneHop("/route/LAX-SFO", HUB, `https://${HUB}/routes/LAX-SFO`);
    await expectOneHop("/route/SEA/PDX", HUB, `https://${HUB}/routes/SEA-PDX`);
  });

  test("an airport with a board goes to it", async () => {
    for (const path of ["/airports/LAX", "/airport/LAX", "/airports/lax", "/airports/LAX/"]) {
      await expectOneHop(path, UA, `https://${UA}/routes/LAX`);
    }
    await expectOneHop("/airports/SEA", AS, `https://${AS}/routes/SEA`);
  });

  test("a pair or an airport with no page here stays a 404", async () => {
    for (const [path, host] of [
      ["/route/SFO-LAX", UA],
      ["/route/SEA-PDX", UA],
      ["/route/LAX-LAX", UA],
      ["/route/ZZZ-LAX", UA],
      ["/route/LAX", UA],
      ["/route/LAX/SFO/extra", UA],
      ["/route/JFK-BOS", HUB],
      ["/airports/SFO", UA],
      ["/airports/SEA", UA],
      ["/airports/ZZZ", UA],
      ["/airports/LAX", HUB],
      // An airport Alaska has no departure from.
      ["/airports/DEN", AS],
      ["/airports/LAX/SFO", UA],
      ["/airports", UA],
    ] as const) {
      await expectPlain404(path, host);
    }
  });
});

describe("the guessed families as a whole", () => {
  test("a HEAD is answered like a GET, and no other method redirects", async () => {
    const head = await get("/flight/UA2056", UA, "HEAD");
    expect(head.status).toBe(301);
    expect(head.headers.get("location")).toBe(`https://${UA}/check-flight/UA2056`);
    expect((await get("/flight/UA2056", UA, "POST")).status).toBe(404);
    expect((await get("/route/LAX-SFO", UA, "POST")).status).toBe(404);
  });

  test("they take no route tag and are listed nowhere", async () => {
    expect((await get("/flight/UA2056", UA)).status).toBe(301);
    expect(app.routeTags.filter((t) => /^\/(?:flights?|route|airports?)$/.test(t))).toEqual([]);
    for (const host of [UA, AS, HUB]) {
      for (const path of ["/sitemap.xml", "/llms.txt", "/feed.xml", "/", "/fleet"]) {
        const body = await (await get(path, host)).text();
        expect(body, `${host}${path}`).not.toMatch(
          /(?:href="|tracker\.com)\/(?:flights?|route|airports?)\/[A-Za-z0-9-]/
        );
      }
    }
  });
});

describe("the notes on metrics", () => {
  test("name each guessed address, its tag and its status, and the count's own address", async () => {
    const doc = await Bun.file(new URL("../docs/OBSERVABILITY.md", import.meta.url)).text();
    for (const address of [
      "/flight/{number}",
      "/flights/{number}",
      "/route/{origin}-{destination}",
      "/route/{origin}/{destination}",
      "/airport/{code}",
      "/airports/{code}",
    ]) {
      expect(doc, address).toContain(`\`${address}`);
    }
    expect(doc).toContain("http.request{route:unmatched,status_code:301}");
    expect(doc).toContain("`POST /static/seen/tap`");
  });

  test("what they say of the tag is what a request gets", async () => {
    const tags = app.routeTags;
    for (const family of ["/flight", "/flights", "/route", "/airport", "/airports"]) {
      expect(tags, family).not.toContain(family);
    }
    expect(tags).toContain("unmatched");
    expect(tags).toContain("/static");
  });
});
