/**
 * Every search box reads what a traveller types (reports/search-box-inputs,
 * 12 Dec 2026): a route in its common spellings ("SFO EWR", "SFO-EWR", "sfo
 * to ewr", K/P ICAO codes) and a lone airport go to the page that already
 * answers them, from the home flight box, /fleet's find box, the address bar
 * and the hub's flight box; a route or airport read but flown nowhere here is
 * said plainly. No page is new: every hop ends on an address that served
 * before.
 *
 * Seeded on a fresh database, so every row is one the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { flightInputRules } from "../src/airlines/flight-number";
import { SITES, siteAirline } from "../src/airlines/registry";
import { permalinkFor, readNotAFlight } from "../src/client/flight-search";
import { splitTypedRoute } from "../src/client/route-planner";
import { createApp } from "../src/server/app";
import { typedAirport, typedAirportPair } from "../src/server/typed-dead-ends";
import { readAirportCode, readRoutePair, readTailShape } from "../src/utils/typed-route";
import { addFleet, addFlight, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string) =>
  app.dispatch(req(path, host, { headers: { "x-forwarded-for": "127.0.0.1" } }));

/** Follows our own hops to the page that answers, as a browser would. */
async function land(path: string, host: string): Promise<{ hops: string[]; res: Response }> {
  const hops: string[] = [];
  let url = new URL(path, `https://${host}`);
  for (let i = 0; i < 4; i++) {
    const res = await get(`${url.pathname}${url.search}`, url.host);
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return { hops, res };
    url = new URL(location, url);
    hops.push(`${res.status} ${url.host}${url.pathname}${url.search}`);
  }
  throw new Error(`more than four hops from ${path}`);
}

/** What the United or Alaska home flight box opens for `typed`, as its script builds it. */
const homeBox = (site: typeof SITES.united, typed: string, date = "") =>
  permalinkFor(flightInputRules(siteAirline(site)), typed, date);

const fleetFind = (typed: string) => `/fleet?${new URLSearchParams({ q: typed })}`;

const findLine = (html: string) =>
  readableText(html.match(/id="fleet-search-result"[^>]*>([\s\S]*?)<\/(?:p|div)>/)?.[1] ?? "");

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
  app = createApp(db);
});

describe("one reader of routes, airports and tails", () => {
  test("a route in the spellings people type, K/P codes too", () => {
    for (const typed of [
      "SFO EWR",
      "SFO-EWR",
      "sfo to ewr",
      "SFO TO EWR",
      "from sfo to ewr",
      "SFO/EWR",
      "SFO → EWR",
      "SFO->EWR",
      "SFO – EWR",
      "  sfo   ewr ",
    ]) {
      expect(readRoutePair(typed), typed).toEqual({ origin: "SFO", destination: "EWR" });
    }
    expect(readRoutePair("KSFO KEWR")).toEqual({ origin: "KSFO", destination: "KEWR" });
    expect(readRoutePair("PHNL-KLAX")).toEqual({ origin: "PHNL", destination: "KLAX" });
    // Run together only as two three-letter codes, and only where asked.
    expect(readRoutePair("SFOEWR")).toEqual({ origin: "SFO", destination: "EWR" });
    expect(readRoutePair("SFOEWR", false)).toBeNull();
    expect(readRoutePair("KSFOKEWR")).toBeNull();
    for (const typed of ["SFO SFO", "SFO", "SFO EWR LAX", "UA1 EWR", "SF EWR", "S F O"]) {
      expect(readRoutePair(typed), typed).toBeNull();
    }
  });

  test("an airport alone, and a tail's shape, apart from any flight number", () => {
    expect(readAirportCode(" sfo ")).toBe("SFO");
    expect(readAirportCode("KSFO")).toBe("KSFO");
    expect(readAirportCode("UA1")).toBeNull();
    expect(readAirportCode("SFOX")).toBeNull();
    for (const tail of ["N76526", "n130sy", "N 130SY", "N1UA", "A7-BEA", "EI-DEO", "G-VZIG"]) {
      expect(readTailShape(tail), tail).not.toBeNull();
    }
    for (const typed of ["UA1736", "AS118", "EI105", "UA-123", "N0123", "N1234567", "SFO"]) {
      expect(readTailShape(typed), typed).toBeNull();
    }
  });

  test("the server keeps only airports on record, K/P read as their IATA code", () => {
    expect(typedAirportPair("KLAX KSFO")).toEqual({ origin: "LAX", destination: "SFO" });
    expect(typedAirportPair("lax to sfo")).toEqual({ origin: "LAX", destination: "SFO" });
    expect(typedAirportPair("QQQ ZZZ")).toBeNull();
    expect(typedAirportPair("KSFO SFO")).toBeNull();
    expect(typedAirport("klax")).toBe("LAX");
    expect(typedAirport("QQQ")).toBeNull();
  });
});

describe("the home flight box", () => {
  test("a route in any spelling lands on its route page", async () => {
    for (const typed of ["lax to sfo", "KLAX KSFO", "LAX/SFO", "LAX - SFO", "from lax to sfo"]) {
      const { hops, res } = await land(homeBox(SITES.united, typed), UA);
      expect(res.status, typed).toBe(200);
      expect(hops.at(-1), typed).toBe(`301 ${UA}/route-planner/LAX/SFO`);
    }
  });

  test("a picked day rides along to the route page", async () => {
    const { hops } = await land(homeBox(SITES.united, "lax to sfo", "2026-12-20"), UA);
    expect(hops.at(-1)).toBe(`301 ${UA}/route-planner/LAX/SFO?date=2026-12-20`);
  });

  test("a route nobody flies nonstop, between airports the airline flies from, opens the planner's search", async () => {
    const { hops, res } = await land(homeBox(SITES.united, "sfo to lax"), UA);
    expect(hops.at(-1)).toBe(`302 ${UA}/route-planner?origin=SFO&destination=LAX`);
    expect(res.status).toBe(200);
  });

  test("an airport alone lands on its airport page", async () => {
    for (const typed of ["LAX", "lax", "KLAX"]) {
      const { hops, res } = await land(homeBox(SITES.united, typed), UA);
      expect(hops.at(-1), typed).toBe(`302 ${UA}/routes/LAX`);
      expect(res.status, typed).toBe(200);
    }
  });

  test("a route or airport read, with nothing here, says so plainly", async () => {
    const route = await land(homeBox(SITES.united, "LHR CDG"), UA);
    expect(route.res.status).toBe(404);
    const routeText = readableText(await route.res.text());
    expect(routeText).toContain("reads as a route, LHR to CDG");
    expect(routeText).toContain("no United flights on record between them");
    const airport = await land(homeBox(SITES.united, "EWR"), UA);
    expect(airport.res.status).toBe(404);
    expect(readableText(await airport.res.text())).toContain(
      "no United departures on record from EWR"
    );
  });

  test("flights and tails answer as before, and a word is not a route", async () => {
    expect((await land(homeBox(SITES.united, "UA2056"), UA)).res.status).toBe(200);
    expect((await land(homeBox(SITES.united, "N1UA"), UA)).hops).toEqual([`302 ${UA}/fleet/N1UA`]);
    for (const word of ["DENVER", "BOEING"]) {
      const { hops, res } = await land(homeBox(SITES.united, word), UA);
      expect(hops, word).toEqual([]);
      expect(res.status, word).toBe(404);
      expect(readableText(await res.text()), word).not.toContain("reads as a route");
    }
  });

  test("Alaska's box reads a route the same way", async () => {
    const { hops } = await land(homeBox(SITES.alaska, "sea to pdx"), AS);
    expect(hops.at(-1)).toBe(`301 ${AS}/route-planner/SEA/PDX`);
  });
});

describe("the fleet page's find box", () => {
  test("a route or an airport goes to its page in one hop", async () => {
    for (const [typed, to] of [
      ["SFO EWR", "/route-planner/SFO/EWR"],
      ["lax to sfo", "/route-planner/LAX/SFO"],
      ["KLAX-KSFO", "/route-planner/LAX/SFO"],
      ["sfo to lax", "/route-planner?origin=SFO&destination=LAX"],
      ["LAX", "/routes/LAX"],
    ] as const) {
      const res = await get(fleetFind(typed), UA);
      expect(res.status, typed).toBe(302);
      expect(res.headers.get("location"), typed).toBe(`https://${UA}${to}`);
    }
  });

  test("one read with nothing here says what it was read as", async () => {
    const route = await (await get(fleetFind("lhr to cdg"), UA)).text();
    expect(findLine(route)).toBe("We have no United flights on record between LHR and CDG.");
    const airport = await (await get(fleetFind("EWR"), UA)).text();
    expect(findLine(airport)).toBe("We have no United departures on record from EWR.");
    // Both count as a search that found nothing.
    expect(route).toMatch(/id="fleet-search-result"[^>]*data-miss=""/);
  });

  test("tails, types and flights win over a code, and anything else is still nothing", async () => {
    expect((await get(fleetFind("N1UA"), UA)).headers.get("location")).toBe(
      `https://${UA}/fleet/N1UA`
    );
    const nothing = await (await get(fleetFind("DENVER"), UA)).text();
    expect(findLine(nothing)).toContain(
      "no tail, aircraft type, flight number, route or airport we know"
    );
  });

  test("the box's label names routes", async () => {
    const page = await (await get("/fleet", UA)).text();
    expect(page).toContain("Find an aircraft, a type, a flight or a route");
  });

  test("the hub's box sends a route to its route board, and says what an airport can't be", async () => {
    const res = await get(fleetFind("lax to sfo"), HUB);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${HUB}/routes/LAX-SFO`);
    const unflown = await (await get(fleetFind("JFK BOS"), HUB)).text();
    expect(findLine(unflown)).toBe(
      "No airline we track has a flight on record between JFK and BOS."
    );
    const airport = await (await get(fleetFind("SFO"), HUB)).text();
    expect(findLine(airport)).toBe(
      "SFO is an airport. Type a flight number, a tail or a route, like SFO-JFK."
    );
  });
});

describe("the hub's address-bar search", () => {
  test("a route goes to the hub's route board", async () => {
    const res = await get(`/check-flight?${new URLSearchParams({ q: "lax to sfo" })}`, HUB);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${HUB}/routes/LAX-SFO`);
  });
});

describe("the hub's flight box, before it asks the flight API", () => {
  test("a route goes to the route comparer on the page, or the hub's find box", () => {
    expect(readNotAFlight("LAX SFO", true)).toEqual({
      kind: "compare",
      origin: "LAX",
      destination: "SFO",
    });
    expect(readNotAFlight("lax to sfo", false)).toEqual({
      kind: "go",
      href: "/fleet?q=LAX-SFO",
    });
    // The comparer takes three letters only; the find box reads K/P.
    expect(readNotAFlight("KLAX KSFO", true)).toEqual({
      kind: "go",
      href: "/fleet?q=KLAX-KSFO",
    });
  });

  test("a tail goes to the find box, which finds its plane on whichever site tracks it", async () => {
    expect(readNotAFlight("N1UA", true)).toEqual({ kind: "go", href: "/fleet?q=N1UA" });
    expect(readNotAFlight("a7-bea", true)).toEqual({ kind: "go", href: "/fleet?q=A7-BEA" });
    const res = await get("/fleet?q=N1UA", HUB);
    expect(res.headers.get("location")).toBe(`https://${UA}/fleet/N1UA`);
  });

  test("an airport alone is told what the box takes; flights still go to the API", () => {
    const said = readNotAFlight("sfo", true, "UA1736");
    expect(said?.kind).toBe("say");
    const text = said?.kind === "say" ? readableText(said.html) : "";
    expect(text).toContain("“SFO” looks like an airport code, not a flight.");
    expect(text).toContain("like UA1736; to compare airlines on a route, use the route box below.");
    for (const flight of ["UA1736", "ua 1736", "EK776", "AS118", "EI105", "SK1"]) {
      expect(readNotAFlight(flight, true), flight).toBeNull();
    }
  });
});

describe("the route planner's boxes", () => {
  const boxes = (origin: string, destination: string) => {
    const o = { value: origin } as HTMLInputElement;
    const d = { value: destination } as HTMLInputElement;
    return [o, d] as const;
  };

  test("a route typed whole into one box fills both", () => {
    for (const [o, d] of [
      ["SFO EWR", ""],
      ["sfo to ewr", ""],
      ["", "SFO-EWR"],
    ]) {
      const [origin, destination] = boxes(o, d);
      splitTypedRoute(origin, destination);
      expect([origin.value, destination.value], `${o}|${d}`).toEqual(["SFO", "EWR"]);
    }
    const [origin, destination] = boxes("KSFO KEWR", " ");
    splitTypedRoute(origin, destination);
    expect([origin.value, destination.value]).toEqual(["KSFO", "KEWR"]);
  });

  test("a box the visitor filled is never overwritten, and a city name is no route", () => {
    for (const [o, d] of [
      ["SFO EWR", "LAX"],
      ["NEWARK", ""],
      ["New York", ""],
      ["SFO", "EWR"],
    ]) {
      const [origin, destination] = boxes(o, d);
      splitTypedRoute(origin, destination);
      expect([origin.value, destination.value], `${o}|${d}`).toEqual([o, d]);
    }
  });
});
