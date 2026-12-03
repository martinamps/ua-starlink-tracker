/**
 * Addresses nothing of ours links to, which page fetchers guess:
 * /aircraft/{tail}, /tail/{tail} and /plane/{tail} for a plane, and a hub API
 * asked on an airline's host.
 *
 * The rule pinned: a guess we can answer goes in one hop to the address that
 * already answers it, a guess we can't stays the 404 it was, and none of
 * these addresses is listed anywhere or becomes a metric tag. The hub API's
 * 404 keeps the body the contract golden pins; only a header says where the
 * API lives. Seeded on a fresh database, so every tail is one the test wrote.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const FAMILIES = ["aircraft", "tail", "plane"] as const;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string, method = "GET") =>
  app.dispatch(req(path, host, { method, headers: { "x-forwarded-for": "127.0.0.1" } }));

/** One hop, and the address it names answers 200 itself. */
async function expectOneHop(path: string, host: string, status: number, to: string) {
  const res = await get(path, host);
  expect(res.status, `${host}${path}`).toBe(status);
  expect(res.headers.get("location"), `${host}${path}`).toBe(to);
  const target = new URL(to);
  const landed = await get(target.pathname, target.host);
  expect(landed.status, `${to} after ${host}${path}`).toBe(200);
}

beforeAll(() => {
  db = makeFreshDb();
  addPlane(db, "N1UA", "Starlink");
  addFleet(db, "N1UA", "confirmed", { verifiedWifi: "Starlink" });
  addPlane(db, "N7AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N7AS", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
  });
  app = createApp(db);
});

describe("a guessed address for a plane", () => {
  test("United: each guessed family goes to the tail's page, whatever the spelling", async () => {
    for (const family of FAMILIES) {
      for (const path of [`/${family}/N1UA`, `/${family}/n1ua`, `/${family}/N1UA/`]) {
        await expectOneHop(path, UA, 301, `https://${UA}/fleet/N1UA`);
      }
    }
    expect((await get("/AIRCRAFT/N1UA", UA)).status).toBe(301);
  });

  test("a HEAD is answered like a GET, and no other method redirects", async () => {
    const head = await get("/aircraft/N1UA", UA, "HEAD");
    expect(head.status).toBe(301);
    expect(head.headers.get("location")).toBe(`https://${UA}/fleet/N1UA`);
    expect((await get("/aircraft/N1UA", UA, "POST")).status).toBe(404);
  });

  test("Alaska: no tail pages, so the tail goes straight to its row on the fleet page", async () => {
    for (const family of FAMILIES) {
      const res = await get(`/${family}/N7AS`, AS);
      expect(res.status, family).toBe(302);
      expect(res.headers.get("location"), family).toBe(`https://${AS}/fleet#t-N7AS`);
    }
    expect(await (await get("/fleet", AS)).text()).toContain('id="t-N7AS"');
  });

  test("the hub places a tail where its /fleet/ address does", async () => {
    await expectOneHop("/aircraft/N1UA", HUB, 301, `https://${UA}/fleet/N1UA`);
    const row = await get("/tail/N7AS", HUB);
    expect(row.status).toBe(302);
    expect(row.headers.get("location")).toBe(`https://${HUB}/fleet#t-N7AS`);
  });

  test("only a tail the host can place moves: every other guess stays a 404", async () => {
    expect((await get("/plane/N1UA", UA)).status).toBe(301);
    for (const family of FAMILIES) {
      for (const [path, host] of [
        [`/${family}/N9ZZZ`, UA],
        [`/${family}/N7AS`, UA],
        [`/${family}/N1UA`, AS],
        [`/${family}/N9ZZZ`, HUB],
        [`/${family}/`, UA],
        [`/${family}`, UA],
        [`/${family}/N1UA/history`, UA],
        [`/${family}/737-800`, UA],
        [`/${family}/UA123`, UA],
        [`/${family}/%3Cscript%3E`, UA],
      ] as const) {
        const res = await get(path, host);
        expect(res.status, `${host}${path}`).toBe(404);
        expect(res.headers.get("location"), `${host}${path}`).toBeNull();
      }
    }
  });

  // A flight's guessed address is answered too (guessed-page-addresses.test.ts),
  // and a tail under it stays a 404: one family, one kind of page.
  test("a tail's guessed address moves, and a tail under a flight's family does not", async () => {
    expect((await get("/tail/N1UA", UA)).status).toBe(301);
    expect((await get("/flight/N1UA", UA)).status).toBe(404);
  });

  test("the guessed families are answered, yet take no route tag and are listed nowhere", async () => {
    expect((await get("/aircraft/N1UA", UA)).status).toBe(301);
    expect(app.routeTags.filter((t) => /^\/(?:aircraft|tail|plane)\b/.test(t))).toEqual([]);
    for (const host of [UA, AS, HUB]) {
      for (const path of ["/sitemap.xml", "/llms.txt", "/feed.xml", "/", "/fleet"]) {
        const body = await (await get(path, host)).text();
        expect(body, `${host}${path}`).not.toMatch(/\/(?:aircraft|tail|plane)\/[A-Za-z0-9-]/);
      }
    }
  });
});

describe("a hub API asked on an airline's host", () => {
  // The flight checks below name one fixed day. From three days before it
  // until a day after, a check of a flight we hold no row for asks the lookup
  // vendor which plane flies it; only status and headers are held here, so
  // the vendor is a stand-in that knows nothing.
  beforeAll(() => setAssignmentFetcher(async () => []));
  afterAll(() => setAssignmentFetcher(null));

  const CALLS = [
    ["/api/check-any-flight", "?flight_number=AS100&date=2026-12-05"],
    ["/api/compare-route", "?origin=SFO&destination=HNL"],
  ] as const;

  test("keeps its 404 and body, and names the hub's address in a Link header", async () => {
    for (const host of [UA, AS]) {
      for (const [path, query] of CALLS) {
        const res = await get(path + query, host);
        expect(res.status, `${host}${path}`).toBe(404);
        expect(res.headers.get("location"), `${host}${path}`).toBeNull();
        expect(res.headers.get("link"), `${host}${path}`).toBe(
          `<https://${HUB}${path}>; rel="alternate"`
        );
        expect(await res.text(), `${host}${path}`).toBe('{"error":"Not found"}');
      }
    }
  });

  test("the header is the airline hosts' alone: not the hub's, not /api/check-flight's", async () => {
    expect((await get(CALLS[0][0] + CALLS[0][1], UA)).headers.get("link")).not.toBeNull();
    for (const [path, query] of CALLS) {
      const res = await get(path + query, HUB);
      expect(res.status, path).not.toBe(404);
      expect(res.headers.get("link"), path).toBeNull();
    }
    for (const host of [UA, AS]) {
      const res = await get("/api/check-flight?flight_number=1&date=2026-12-05", host);
      expect(res.headers.get("link"), host).toBeNull();
    }
  });
});
