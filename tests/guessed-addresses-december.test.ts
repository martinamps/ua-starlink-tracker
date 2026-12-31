/**
 * Guessed addresses that still answered a bare 404 to people and assistants
 * in 1-14 Dec 2026 (traces, browser and assistant classes, bursts removed):
 * /check and /check/{flight}, a page's address with a sentence's full stop
 * after it (/check-flight.), and the hub's /route-planner, which it has no
 * page for. Each now goes in one hop to the page that answers it.
 *
 * The rule pinned beside them: nothing that answers today moves, no other
 * method redirects, and the APIs, /mcp, feeds and calendar files are
 * untouched. Seeded on a fresh database, so every row is one the test wrote.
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

/** One hop, and the address it names answers 200 itself, on the same host. */
async function expectOneHop(path: string, host: string, to: string, status: 301 | 302 = 301) {
  const res = await get(path, host);
  expect(res.status, `${host}${path}`).toBe(status);
  expect(res.headers.get("location"), `${host}${path}`).toBe(to);
  const target = new URL(to);
  const landed = await get(`${target.pathname}${target.search}`, target.host);
  expect(landed.status, `${to} after ${host}${path}`).toBe(200);
  return landed;
}

async function expectPlain404(path: string, host: string, method = "GET") {
  const res = await get(path, host, method);
  expect(res.status, `${method} ${host}${path}`).toBe(404);
  expect(res.headers.get("location"), `${host}${path}`).toBeNull();
}

beforeAll(() => {
  db = makeFreshDb();
  const soon = Math.floor(Date.now() / 1000) + 6 * 3600;
  addPlane(db, "N1UA", "Starlink");
  addFleet(db, "N1UA", "confirmed", { verifiedWifi: "Starlink" });
  addFlight(db, "N1UA", "UA433", "LAX", soon, { arrivalAirport: "SFO" });
  addPlane(db, "N7AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N7AS", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N7AS", "AS307", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
  app = createApp(db);
});

describe("/check, guessed for the flight check", () => {
  test("with a flight, an airline's site sends it to the flight's page", async () => {
    for (const path of ["/check/UA433", "/check/ua433", "/CHECK/UA433", "/check/UA433/"]) {
      await expectOneHop(path, UA, `https://${UA}/check-flight/UA433`);
    }
    await expectOneHop("/check/AS307", AS, `https://${AS}/check-flight/AS307`);
    const dated = await get("/check/UA433/2026-12-20", UA);
    expect(dated.status).toBe(301);
    expect(dated.headers.get("location")).toBe(`https://${UA}/check-flight/UA433/2026-12-20`);
  });

  test("the hub sends a flight to its airline's own site", async () => {
    await expectOneHop("/check/UA433", HUB, `https://${UA}/check-flight/UA433`);
  });

  test("alone, it goes to the flight box, keeping a typed search", async () => {
    await expectOneHop("/check", UA, `https://${UA}/check-flight`);
    await expectOneHop("/check/", AS, `https://${AS}/check-flight`);
    const typed = await get("/check?q=UA433", UA);
    expect(typed.headers.get("location")).toBe(`https://${UA}/check-flight?q=UA433`);
    const hub = await expectOneHop("/check", HUB, `https://${HUB}/#check`);
    expect(await hub.text()).toContain('id="check"');
    await expectOneHop("/check?q=", HUB, `https://${HUB}/#check`);
  });

  test("on the hub, a typed flight goes straight to its page, as its address-bar search does", async () => {
    for (const path of ["/check?q=UA433", "/check/?q=ua433", "/CHECK?q=%20UA433%20"]) {
      await expectOneHop(path, HUB, `https://${UA}/check-flight/UA433`, 302);
    }
    await expectOneHop("/check?q=AS307", HUB, `https://${AS}/check-flight/AS307`, 302);
    const head = await get("/check?q=UA433", HUB, "HEAD");
    expect(head.status).toBe(302);
    expect(head.headers.get("location")).toBe(`https://${UA}/check-flight/UA433`);
  });

  test("on the hub, anything else lands in the home page's box, holding what was typed", async () => {
    const home = await expectOneHop(
      "/check?q=hello",
      HUB,
      `https://${HUB}/?flight_number=hello#check`,
      302
    );
    expect(await home.text()).toMatch(/<input[^>]*value="hello"/);
    const flight = await get("/check?q=DL5", HUB);
    expect(flight.status).toBe(302);
    expect(new URL(flight.headers.get("location") ?? "").searchParams.get("flight_number")).toBe(
      "DL5"
    );
  });

  test("another airline's flight, or no flight, stays the 404", async () => {
    for (const [path, host] of [
      ["/check/AS307", UA],
      ["/check/DL5", UA],
      ["/check/DL5", HUB],
      ["/check/UA433/history", UA],
      ["/check/UA433/2026-02-31", UA],
      ["/checks", UA],
      ["/checkout", UA],
      ["/check-in", UA],
    ] as const) {
      await expectPlain404(path, host);
    }
  });
});

describe("a page's address with punctuation after it", () => {
  test("goes to the page, on each site that serves it", async () => {
    await expectOneHop("/check-flight.", UA, `https://${UA}/check-flight`);
    await expectOneHop("/check-flight.", AS, `https://${AS}/check-flight`);
    for (const path of ["/fleet,", "/fleet).", "/fleet%22", "/fleet%60", "/fleet%E2%80%9D"]) {
      await expectOneHop(path, UA, `https://${UA}/fleet`);
    }
    await expectOneHop("/methodology!", UA, `https://${UA}/methodology`);
    await expectOneHop("/airlines.", HUB, `https://${HUB}/airlines`);
  });

  test("only a page this site serves: anything else stays the 404", async () => {
    for (const [path, host] of [
      // The hub has no flight box at /check-flight.
      ["/check-flight.", HUB],
      ["/data/starlink-tails.csv.", UA],
      ["/no-such-page.", UA],
      ["/check-flight%E0", UA],
      ["/check-flight-.", UA],
    ] as const) {
      await expectPlain404(path, host);
    }
  });
});

describe("the hub's /route-planner, which it has no page for", () => {
  test("alone, it goes to the home page's route comparison", async () => {
    for (const path of ["/route-planner", "/route-planner/"]) {
      const home = await expectOneHop(path, HUB, `https://${HUB}/#hub-compare-route`);
      expect(await home.text()).toContain('id="hub-compare-route"');
    }
  });

  test("two airports typed in the query go to the hub's route search", async () => {
    const r = await get("/route-planner?origin=SEA&destination=IAD", HUB);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`https://${HUB}/routes/?from=SEA&to=IAD`);
    const landed = await get("/routes/?from=SEA&to=IAD", HUB);
    expect(landed.status).toBe(200);
  });

  test("a flown pair in the path goes to its pair page; anything else is the 404", async () => {
    for (const path of ["/route-planner/LAX/SFO", "/route-planner/LAX-SFO"]) {
      await expectOneHop(path, HUB, `https://${HUB}/routes/LAX-SFO`);
    }
    for (const path of ["/route-planner/SEA/IAD", "/route-planner/LAX", "/route-planner/a/b/c"]) {
      await expectPlain404(path, HUB);
    }
  });

  test("an airline's own planner answers as it did", async () => {
    expect((await get("/route-planner", UA)).status).toBe(200);
    expect((await get("/route-planner/LAX/SFO", UA)).status).toBe(200);
    expect((await get("/route-planner", AS)).status).toBe(200);
  });
});

describe("what must not move", () => {
  test("pages and files that answer today answer the same, with no redirect", async () => {
    for (const [path, host] of [
      ["/check-flight", UA],
      ["/check-flight/UA433", UA],
      ["/fleet", UA],
      ["/route-planner", AS],
      ["/", HUB],
      ["/airlines", HUB],
      ["/mcp", UA],
      ["/feed.xml", UA],
      ["/llms.txt", UA],
      ["/robots.txt", HUB],
      ["/sitemap.xml", AS],
      ["/data/starlink-tails.csv", UA],
    ] as const) {
      const r = await get(path, host);
      expect(r.status, `${host}${path}`).toBe(200);
      expect(r.headers.get("location"), `${host}${path}`).toBeNull();
    }
  });

  test("no other method redirects", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      await expectPlain404("/check", UA, method);
      await expectPlain404("/check?q=UA433", HUB, method);
      await expectPlain404("/check/UA433", UA, method);
      await expectPlain404("/check-flight.", UA, method);
    }
    const head = await get("/check/UA433", UA, "HEAD");
    expect(head.status).toBe(301);
  });

  test("API paths and calendar files keep their own answers", async () => {
    for (const path of ["/api/check-flight.", "/api/check-any-flight.", "/api/check", "/cal/."]) {
      const r = await get(path, UA);
      expect(r.status, path).not.toBe(301);
      expect(r.headers.get("location"), path).toBeNull();
    }
  });

  test("they take no route tag and are listed nowhere", () => {
    expect(app.routeTags.filter((t) => /^\/check$/.test(t))).toEqual([]);
  });

  test("no page prints a /check address", async () => {
    for (const host of [UA, AS, HUB]) {
      for (const path of ["/sitemap.xml", "/llms.txt", "/", "/check-flight"]) {
        const body = await (await get(path, host)).text();
        expect(body, `${host}${path}`).not.toMatch(/(?:href="|tracker\.com)\/check(?:\/|")/);
      }
    }
  });
});

describe("the notes on metrics", () => {
  test("name each new address and where it goes", async () => {
    const doc = await Bun.file(new URL("../docs/OBSERVABILITY.md", import.meta.url)).text();
    for (const text of [
      "`/check/{number}",
      "`/check`",
      "`/check-flight.`",
      "`/#hub-compare-route`",
    ]) {
      expect(doc, text).toContain(text);
    }
  });
});
