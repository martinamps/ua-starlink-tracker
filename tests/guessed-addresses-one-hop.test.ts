/**
 * Addresses people and assistants reach by shapes we never print, read from
 * 14 days of 404s and redirects (reports/guessed-addresses-2026-12-12):
 *
 * - /routes/{origin}-{destination} on an airline's site, the hub's address for
 *   a pair: one permanent hop to the airline's route page, /route-planner/O/D.
 * - A spelling of an address (lowercase, trailing slash) whose canonical
 *   spelling has no page: answered as that page is, in one hop (the planner's
 *   search for a pair it can search, else the 404), never a 301 first.
 * - A partner's plane on a site whose /fleet lists it as a row (Hawaiian's
 *   Airbus jets on Alaska's): the row, on the same host.
 *
 * The rule pinned: every guess ends where it plainly meant in one hop on the
 * host it came to, keeps that host's airline, and a guess with no page stays a
 * plain 404. Seeded on a fresh database, so every row is one the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string, method = "GET") =>
  app.dispatch(req(path, host, { method, headers: { "x-forwarded-for": "127.0.0.1" } }));

/** One hop, to `to`, and the address it names answers 200 itself. */
async function expectOneHop(path: string, host: string, to: string, status = 301) {
  const res = await get(path, host);
  expect(res.status, `${host}${path}`).toBe(status);
  const location = res.headers.get("location");
  expect(location, `${host}${path}`).toBe(to);
  const target = new URL(to);
  expect(target.host, `${host}${path} keeps its host`).toBe(host);
  const landed = await get(`${target.pathname}${target.search}`, target.host);
  expect(landed.status, `${to} after ${host}${path}`).toBe(200);
  return landed;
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
  addFlight(db, "N1UA", "UA2057", "SFO", soon + 6 * 3600, { arrivalAirport: "EWR" });
  addPlane(db, "N7AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N7AS", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N7AS", "AS307", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
  // Hawaiian: an A330 Alaska's /fleet lists as a partner row, and a 717 it
  // doesn't list at all.
  addPlane(db, "N380HA", "Starlink", { airline: "HA", aircraft: "A330-200" });
  addFleet(db, "N380HA", "confirmed", {
    airline: "HA",
    aircraftType: "A330-200",
    verifiedWifi: "Starlink",
  });
  addFleet(db, "N475HA", null, { airline: "HA", aircraftType: "717-200" });
  app = createApp(db);
});

describe("the hub's pair address on an airline's site", () => {
  test("a pair with data goes to the airline's route page, whatever the spelling", async () => {
    for (const path of ["/routes/LAX-SFO", "/routes/lax-sfo", "/routes/LAX-SFO/"]) {
      await expectOneHop(path, UA, `https://${UA}/route-planner/LAX/SFO`);
    }
    await expectOneHop("/routes/SEA-PDX", AS, `https://${AS}/route-planner/SEA/PDX`);
  });

  test("a day the route page shows rides the hop, and nothing else from the request", async () => {
    const day = isoDateDaysAgo(-3);
    await expectOneHop(
      `/routes/lax-sfo?date=${day}&utm_source=x`,
      UA,
      `https://${UA}/route-planner/LAX/SFO?date=${day}`
    );
    // A day the page wouldn't show, or no real day, is dropped, not passed on.
    for (const date of [isoDateDaysAgo(30), "2026-02-31", "tomorrow", "%0d%0aX"]) {
      const res = await get(`/routes/LAX-SFO?date=${date}`, UA);
      expect(res.status, date).toBe(301);
      expect(res.headers.get("location"), date).toBe(`https://${UA}/route-planner/LAX/SFO`);
    }
  });

  test("a pair with no route page here stays a 404, never the planner", async () => {
    for (const [path, host] of [
      // The reverse was never flown; both ends are served, but this family
      // only goes to a page that exists.
      ["/routes/SFO-LAX", UA],
      ["/routes/SEA-PDX", UA],
      ["/routes/LAX-SFO", AS],
      ["/routes/LAX-ZZZ", UA],
      ["/routes/LAX-LAX", UA],
      ["/routes/LAX-SFO-EWR", UA],
    ] as const) {
      await expectPlain404(path, host);
    }
  });

  test("the hub keeps its own pair page, and its other spellings 404 in one answer", async () => {
    await expectOneHop("/routes/lax-sfo", HUB, `https://${HUB}/routes/LAX-SFO`);
    await expectPlain404("/routes/jfk-bos", HUB);
  });
});

describe("a spelling whose page doesn't exist", () => {
  test("a lowercase pair the planner can search goes straight to the search", async () => {
    for (const path of ["/route-planner/sfo/lax", "/route-planner/sfo/lax/"]) {
      await expectOneHop(path, UA, `https://${UA}/route-planner?origin=SFO&destination=LAX`, 302);
    }
  });

  test("a lowercase pair with a page still takes its one 301", async () => {
    await expectOneHop("/route-planner/lax/sfo", UA, `https://${UA}/route-planner/LAX/SFO`);
    await expectOneHop("/route-planner/sea/pdx", AS, `https://${AS}/route-planner/SEA/PDX`);
  });

  test("a lowercase pair nobody here serves is the 404 at once", async () => {
    await expectPlain404("/route-planner/lhr/cdg", UA);
    await expectPlain404("/route-planner/lax/sfo", AS);
  });

  test("a lowercase airport with no board is the 404 at once", async () => {
    await expectOneHop("/routes/lax", UA, `https://${UA}/routes/LAX`);
    for (const [path, host] of [
      ["/routes/zzz", UA],
      ["/routes/ewr", UA],
      ["/routes/den", AS],
    ] as const) {
      await expectPlain404(path, host);
    }
  });

  test("another carrier's lowercase flight is the notice's 404 at once", async () => {
    for (const [path, host] of [
      ["/check-flight/as307", UA],
      ["/check-flight/ek776", UA],
      ["/check-flight/ua2056/2026-12-05", AS],
      ["/check-flight/ha50", AS],
    ] as const) {
      const res = await get(path, host);
      expect(res.status, `${host}${path}`).toBe(404);
      expect(res.headers.get("location"), `${host}${path}`).toBeNull();
    }
    // The site's own flight keeps its one 301.
    await expectOneHop("/check-flight/ua2056", UA, `https://${UA}/check-flight/UA2056`);
    await expectOneHop("/check-flight/as307/", AS, `https://${AS}/check-flight/AS307`);
  });
});

describe("a partner's plane", () => {
  test("Alaska's site sends a Hawaiian jet it lists to its row, on Alaska's host", async () => {
    for (const path of [
      "/fleet/N380HA",
      "/fleet/n380ha",
      "/aircraft/N380HA",
      "/check-flight/N380HA",
    ]) {
      const res = await get(path, AS);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("location"), path).toBe(`https://${AS}/fleet#t-N380HA`);
    }
    const fleet = await (await get("/fleet", AS)).text();
    expect(fleet).toContain('id="t-N380HA"');
  });

  test("a partner's plane the page doesn't list, or on another airline's site, stays a 404", async () => {
    await expectPlain404("/fleet/N475HA", AS);
    await expectPlain404("/fleet/N380HA", UA);
    await expectPlain404("/aircraft/N380HA", UA);
    // The site's own plane still has its own page.
    expect((await get("/fleet/N7AS", AS)).status).toBe(200);
  });
});

describe("the answers as a whole", () => {
  test("a HEAD is answered like a GET", async () => {
    const head = await get("/routes/LAX-SFO", UA, "HEAD");
    expect(head.status).toBe(301);
    expect(head.headers.get("location")).toBe(`https://${UA}/route-planner/LAX/SFO`);
    const search = await get("/route-planner/sfo/lax", UA, "HEAD");
    expect(search.status).toBe(302);
  });

  test("they ride the families' own route tags, and no new one", async () => {
    const tags = app.routeTags;
    for (const family of ["/routes", "/route-planner", "/check-flight", "/fleet"]) {
      expect(tags, family).toContain(family);
    }
    expect(
      tags.filter((t) => /^\/(?:route|flights?|airports?|aircraft|tail|plane)$/.test(t))
    ).toEqual([]);
  });

  test("no page lists a guessed spelling", async () => {
    for (const host of [UA, AS, HUB]) {
      for (const path of ["/sitemap.xml", "/llms.txt", "/", "/fleet", "/routes"]) {
        const res = await get(path, host);
        if (res.status !== 200) continue;
        const body = await res.text();
        expect(body, `${host}${path}`).not.toMatch(/\/route-planner\/[a-z]{3}\/[a-z]{3}\b/);
        if (host !== HUB) {
          expect(body, `${host}${path}`).not.toMatch(
            /(?:href="|tracker\.com)\/routes\/[A-Z]{3}-[A-Z]{3}/
          );
        }
      }
    }
  });
});
