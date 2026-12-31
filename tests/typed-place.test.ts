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
import {
  type CheckPages,
  type OtherNumbers,
  permalinkFor,
  readNotAFlight,
  readOtherNumber,
} from "../src/client/flight-search";
import { splitTypedRoute } from "../src/client/route-planner";
import { createApp, noJsPermalink } from "../src/server/app";
import { typedAirport, typedAirportPair } from "../src/server/typed-dead-ends";
import { browserAirportCodes } from "../src/utils/airport-on-record";
import { airportLocalDate } from "../src/utils/airport-tz";
import {
  airportReaderFrom,
  icaoAirport,
  readAirportCode,
  readRoutePair,
  readTailShape,
  withFlownAirports,
} from "../src/utils/typed-route";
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
  // Airports only the register places, which the hub's box learns from what
  // our airlines fly (the hub home keeps that list for 10 minutes).
  addFlight(db, "N7AS", "AS65", "SEA", soon, { arrivalAirport: "CDV", airline: "AS" });
  addFlight(db, "N7AS", "AS66", "CDV", soon + 3 * 3600, { arrivalAirport: "YAK", airline: "AS" });
  addFlight(db, "N1UA", "UA5501", "ORD", soon, { arrivalAirport: "MQT" });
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

  test("the hub's box sends a route to its route board, an airport to its airline's board, and says what an airport can't be", async () => {
    const res = await get(fleetFind("lax to sfo"), HUB);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://${HUB}/routes/LAX-SFO`);
    const unflown = await (await get(fleetFind("JFK BOS"), HUB)).text();
    expect(findLine(unflown)).toBe(
      "No airline we track has a flight on record between JFK and BOS."
    );
    // The hub has no airport boards; the airline flying from it does.
    const board = await get(fleetFind("sfo"), HUB);
    expect(board.status).toBe(302);
    expect(board.headers.get("location")).toBe(`https://${UA}/routes/SFO`);
    const airport = await (await get(fleetFind("JFK"), HUB)).text();
    expect(findLine(airport)).toBe(
      "JFK is an airport. Type a flight number, a tail or a route, like JFK-LAX."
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
  test("the find box hands a real day on to the route's list, and no other text", async () => {
    for (const [date, day] of [
      ["2027-01-15", "?date=2027-01-15"],
      ["2027-02-30", ""],
      ["<b>", ""],
    ]) {
      const res = await get(`/fleet?${new URLSearchParams({ q: "LAX-SFO", date })}`, HUB);
      expect(res.headers.get("location"), date).toBe(`https://${HUB}/routes/LAX-SFO${day}`);
    }
  });

  // The codes the hub's bundle carries (bundle.ts), read as its script reads them.
  const airport = airportReaderFrom(browserAirportCodes());

  test("a route goes to the route comparer on the page, or the hub's find box", () => {
    expect(readNotAFlight("LAX SFO", true, airport)).toEqual({
      kind: "compare",
      origin: "LAX",
      destination: "SFO",
    });
    expect(readNotAFlight("lax to sfo", false, airport)).toEqual({
      kind: "go",
      href: "/fleet?q=LAX-SFO",
    });
    // With the day in the form, which the find box hands on to the route's list.
    expect(readNotAFlight("lax to sfo", false, airport, undefined, "2027-01-15")).toEqual({
      kind: "go",
      href: "/fleet?q=LAX-SFO&date=2027-01-15",
    });
    // K/P codes reach the comparer as the airports they name.
    expect(readNotAFlight("KLAX KSFO", true, airport)).toEqual({
      kind: "compare",
      origin: "LAX",
      destination: "SFO",
    });
    expect(readNotAFlight("PHOG KLAX", false, airport)).toEqual({
      kind: "go",
      href: "/fleet?q=OGG-LAX",
    });
  });

  test("a tail goes to the find box, which finds its plane on whichever site tracks it", async () => {
    expect(readNotAFlight("N1UA", true, airport)).toEqual({ kind: "go", href: "/fleet?q=N1UA" });
    expect(readNotAFlight("a7-bea", true, airport)).toEqual({
      kind: "go",
      href: "/fleet?q=A7-BEA",
    });
    const res = await get("/fleet?q=N1UA", HUB);
    expect(res.headers.get("location")).toBe(`https://${UA}/fleet/N1UA`);
  });

  test("an airport alone is told what the box takes; flights still go to the API", () => {
    const said = readNotAFlight("sfo", true, airport, "UA1736");
    expect(said?.kind).toBe("say");
    const text = said?.kind === "say" ? readableText(said.html) : "";
    expect(text).toContain("“SFO” looks like an airport code, not a flight.");
    expect(text).toContain("like UA1736; to compare airlines on a route, use the route box below.");
    expect(readNotAFlight("KSFO", true, airport)?.kind).toBe("say");
    for (const flight of ["UA1736", "ua 1736", "EK776", "AS118", "EI105", "SK1"]) {
      expect(readNotAFlight(flight, true, airport), flight).toBeNull();
    }
  });

  test("only a known airport is called one: words, types and airlines go to the API", () => {
    for (const typed of ["MAX", "CRJ", "ATR", "KLM", "SAS", "the", "PATH", "PORT", "KATH"]) {
      expect(readNotAFlight(typed, true, airport), typed).toBeNull();
    }
    for (const typed of ["THE CAT", "PATH PORT", "MAX CRJ", "SFO PATH"]) {
      expect(readNotAFlight(typed, true, airport), typed).toBeNull();
    }
  });

  test("a flight coded N and a digit, typed apart, goes to the API, not the find box", () => {
    for (const typed of ["N8 123", "n4 1234", "N8-123"]) {
      expect(readNotAFlight(typed, true, airport), typed).toBeNull();
    }
    expect(readNotAFlight("N8123", true, airport)).toEqual({ kind: "go", href: "/fleet?q=N8123" });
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

/**
 * What #705 still read wrong, by its separate look (12 Dec 2026): four-letter
 * words read as airports, any three letters called an airport in the hub's
 * box, a flight coded N and a digit read as a tail, an airport's typed day
 * dropped, and regional airlines' codes and ship numbers going nowhere.
 */
describe("four letters are an airport only where they are its ICAO code", () => {
  test("K codes in the contiguous US, P codes from the Pacific list", () => {
    const anywhere = () => true;
    expect(icaoAirport("SFO", anywhere)).toBe("SFO");
    expect(icaoAirport("KSFO", anywhere)).toBe("SFO");
    expect(icaoAirport("KSFO", () => false)).toBeNull();
    for (const [code, iata] of [
      ["PHNL", "HNL"],
      ["PHOG", "OGG"],
      ["PHKO", "KOA"],
      ["PAFA", "FAI"],
      ["PAJN", "JNU"],
      ["PABE", "BET"],
      ["PANC", "ANC"],
      ["PGUM", "GUM"],
    ] as const) {
      expect(icaoAirport(code, anywhere), code).toBe(iata);
    }
    expect(icaoAirport("PACV", anywhere)).toBe("CDV");
    for (const word of ["PATH", "PLAN", "PORT", "POST", "PART", "POOL", "PAGE", "PARK"]) {
      expect(icaoAirport(word, anywhere), word).toBeNull();
    }
  });

  test("the server reads words as no airport, and real codes as theirs", () => {
    for (const word of ["PATH", "PLAN", "PORT", "POST", "PART", "KATH", "KING", "KISS"]) {
      expect(typedAirport(word), word).toBeNull();
    }
    expect(typedAirport("PHOG")).toBe("OGG");
    expect(typedAirport("PAJN")).toBe("JNU");
    expect(typedAirport("KORD")).toBe("ORD");
    expect(typedAirport("KANC")).toBeNull();
    expect(typedAirport("KHNL")).toBeNull();
    expect(typedAirportPair("PATH PORT")).toBeNull();
    expect(typedAirportPair("PHNL KLAX")).toEqual({ origin: "HNL", destination: "LAX" });
  });

  test("a word in each box is no airport, on every site", async () => {
    for (const site of [SITES.united, SITES.alaska]) {
      const host = site.canonicalHost;
      const { hops, res } = await land(homeBox(site, "path"), host);
      expect(hops, host).toEqual([]);
      expect(res.status, host).toBe(404);
      const text = readableText(await res.text());
      expect(text, host).toContain("isn't a flight number");
      expect(text, host).not.toContain("Athens");
      expect(text, host).not.toContain("departures on record from ATH");
      expect(findLine(await (await get(fleetFind("PATH"), host)).text()), host).toContain(
        "Nothing on this site matches"
      );
    }
    expect(findLine(await (await get(fleetFind("PATH"), HUB)).text())).toContain(
      "Nothing on this site matches"
    );
    // A real Pacific code is its airport: Kahului, not Holguín.
    expect(readableText(await (await get(fleetFind("PHOG"), UA)).text())).toContain(
      "We have no United departures on record from OGG."
    );
  });

  test("a code only the register holds is no airport in a box, alone or paired", async () => {
    for (const typed of ["THE", "THE CAT"]) {
      const { res } = await land(homeBox(SITES.united, typed), UA);
      expect(readableText(await res.text()), typed).toContain("isn't a flight number");
      expect(findLine(await (await get(fleetFind(typed), HUB)).text()), typed).toContain(
        "Nothing on this site matches"
      );
    }
  });
});

describe("a flight coded N and a digit", () => {
  test("typed apart from its number, it is a flight, not a tail", async () => {
    expect(readTailShape("N8 123")).toBeNull();
    expect(readTailShape("N4-1234")).toBeNull();
    expect(readTailShape("N8123")).toBe("N8123");
    expect(homeBox(SITES.united, "N8 123")).toBe("/check-flight/N8-123");
    expect(homeBox(SITES.united, "n4-1234")).toBe("/check-flight/N4-1234");
    const { hops, res } = await land(homeBox(SITES.united, "N8 123"), UA);
    expect(hops).toEqual([]);
    expect(res.status).toBe(404);
    const text = readableText(await res.text());
    expect(text).toContain("isn't a United flight number");
    expect(text).not.toContain("looks like an aircraft tail number");
  });

  test("run together it keeps the tail's reading, and a tracked tail its page", async () => {
    expect(homeBox(SITES.united, "N1UA")).toBe("/check-flight/N1UA");
    expect((await land(homeBox(SITES.united, "N1UA"), UA)).hops).toEqual([`302 ${UA}/fleet/N1UA`]);
  });
});

describe("an airport typed with a day", () => {
  const dayAt = (airport: string, offsetDays: number) =>
    airportLocalDate(airport, Math.floor(Date.now() / 1000) + offsetDays * 86_400) ?? "";

  test("yesterday, today or tomorrow there, the airport's page shows it", async () => {
    // Yesterday there is a box's own today, late in the evening further west.
    for (const offset of [-1, 0, 1]) {
      const date = dayAt("LAX", offset);
      const { hops } = await land(homeBox(SITES.united, "LAX", date), UA);
      expect(hops.at(-1), date).toBe(`302 ${UA}/routes/LAX`);
    }
  });

  test("another day keeps the notice, which says what the page shows and links it", async () => {
    for (const offset of [5, -3]) {
      const date = dayAt("LAX", offset);
      const { hops, res } = await land(homeBox(SITES.united, "lax", date), UA);
      expect(hops, date).toEqual([]);
      expect(res.status, date).toBe(404);
      const html = await res.text();
      const text = readableText(html);
      expect(text, date).toContain("reads as an airport code");
      expect(text, date).toContain("lists United departures for today and tomorrow");
      expect(text, date).toContain("To check a flight that day, enter its number");
      expect(html, date).toContain(`href="https://${UA}/routes/LAX"`);
    }
  });

  test("an airport with nothing here says so, whatever the day", async () => {
    const { res } = await land(homeBox(SITES.united, "EWR", dayAt("EWR", 5)), UA);
    expect(readableText(await res.text())).toContain("no United departures on record from EWR");
  });
});

describe("a regional airline's code and a ship number", () => {
  beforeAll(() => {
    const soon = Math.floor(Date.now() / 1000) + 8 * 3600;
    addFlight(db, "N2UA", "G74174", "DCA", soon, { arrivalAirport: "EWR" });
    addFlight(db, "N3UA", "SKW5366", "DEN", soon, { arrivalAirport: "MOT" });
    db.query("UPDATE united_fleet SET ship_number = '3237' WHERE tail_number = 'N1UA'").run();
  });

  test("GoJet's G7 number lands on United's flight where we hold it", async () => {
    for (const typed of ["G74174", "g7 4174", "GJS4174", "G7-4174"]) {
      const { hops, res } = await land(homeBox(SITES.united, typed), UA);
      expect(hops.at(-1), typed).toBe(`302 ${UA}/check-flight/UA4174`);
      expect(res.status, typed).toBe(200);
    }
    const dated = await land(homeBox(SITES.united, "G74174", "2026-12-20"), UA);
    expect(dated.hops.at(-1)).toBe(`302 ${UA}/check-flight/UA4174/2026-12-20`);
    // The fleet box sends it the same way.
    const { hops } = await land(fleetFind("G7 4174"), UA);
    expect(hops.at(-1)).toBe(`302 ${UA}/check-flight/UA4174`);
  });

  test("a SkyWest number lands only where United's own rows hold it", async () => {
    const { hops } = await land(homeBox(SITES.united, "SKW5366"), UA);
    expect(hops.at(-1)).toBe(`302 ${UA}/check-flight/UA5366`);
    // Held nowhere: SkyWest flies for Alaska too, so the number is offered as
    // what it is if it's United's, never sent there.
    const unheld = await land(homeBox(SITES.united, "SKW5999"), UA);
    expect(unheld.hops).toEqual([]);
    const html = await unheld.res.text();
    expect(readableText(html)).toContain("flies for United and for other airlines");
    expect(html).toContain('href="/check-flight/UA5999"');
  });

  test("a G7 number we don't hold offers United's number, as a link", async () => {
    const { hops, res } = await land(homeBox(SITES.united, "G7 9999"), UA);
    expect(hops).toEqual([]);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(readableText(html)).toContain(
      "uses the code of a regional airline that flies for United"
    );
    expect(html).toContain('href="/check-flight/UA9999"');
    const dated = await land(homeBox(SITES.united, "G7 9999", "2026-12-20"), UA);
    expect(await dated.res.text()).toContain('href="/check-flight/UA9999/2026-12-20"');
  });

  test("a regional code is no other site's flight", async () => {
    const { hops } = await land(homeBox(SITES.alaska, "G74174"), AS);
    expect(hops).toEqual([]);
  });

  test("a ship number, with its # or the word, lands on its plane", async () => {
    for (const typed of ["#3237", "ship 3237", "Ship #3237", "ship no. 3237"]) {
      const { hops } = await land(homeBox(SITES.united, typed), UA);
      expect(hops, typed).toEqual([`302 ${UA}/fleet/N1UA`]);
      const fleet = await get(fleetFind(typed), UA);
      expect(fleet.headers.get("location"), typed).toBe(`https://${UA}/fleet/N1UA`);
    }
    // Bare digits are still a flight number.
    const bare = await land(homeBox(SITES.united, "3237"), UA);
    expect(bare.hops).toEqual([]);
    expect(bare.res.status).toBe(200);
  });

  test("a ship number no plane carries says how to find the plane", async () => {
    const { res } = await land(homeBox(SITES.united, "ship 9999"), UA);
    expect(res.status).toBe(404);
    const text = readableText(await res.text());
    expect(text).toContain("reads as a ship number");
    expect(text).toContain("tail number, which starts with N");
    expect(findLine(await (await get(fleetFind("#9999"), UA)).text())).toContain(
      "No United plane we track carries ship number 9999."
    );
    // Alaska's fleet has no ship numbers: the # reads as before.
    expect(findLine(await (await get(fleetFind("#3237"), AS)).text())).toContain(
      "Nothing on this site matches"
    );
  });
});

/** The hub home's flight form as served: its data attributes, by name. */
async function hubBox(): Promise<Record<string, string>> {
  const html = await (await get("/", HUB)).text();
  const form = html.match(/<form[^>]*id="hub-check-flight"[^>]*>/)?.[0] ?? "";
  const unentity = (v: string) =>
    v
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&");
  return Object.fromEntries(
    [...form.matchAll(/data-([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [
      name,
      unentity(value),
    ])
  );
}

describe("with scripts off, the flight box's own submit", () => {
  const noJs = (typed: string, date = "") =>
    `/check-flight?${new URLSearchParams({ flight_number: typed, date })}`;

  test("a flight coded N and a digit, typed apart, reaches the flight, as the script does", async () => {
    for (const [site, host] of [
      [SITES.united, UA],
      [SITES.alaska, AS],
    ] as const) {
      for (const typed of ["N8 123", "n4-1234", "N8 . 123"]) {
        const { hops, res } = await land(noJs(typed), host);
        const segment = typed.toUpperCase().startsWith("N8") ? "N8-123" : "N4-1234";
        expect(hops, typed).toEqual([`302 ${host}/check-flight/${segment}`]);
        expect(`/check-flight/${segment}`, typed).toBe(homeBox(site, typed));
        expect(res.status, typed).toBe(404);
        const text = readableText(await res.text());
        expect(text, typed).toContain(`isn't ${site === SITES.united ? "a United" : "an Alaska"}`);
        expect(text, typed).not.toContain("looks like an aircraft tail number");
      }
    }
    const dated = await get(noJs("N8 123", "2026-12-20"), UA);
    expect(dated.headers.get("location")).toBe("/check-flight/N8-123/2026-12-20");
  });

  test("run together it is still read as a tail, and the rest as before", () => {
    const pinned = siteAirline(SITES.united);
    const at = (typed: string) =>
      noJsPermalink(pinned, new URLSearchParams({ flight_number: typed }));
    expect(at("N8123")).toBe("/check-flight/N8123");
    expect(at("ua 1736")).toBe("/check-flight/UA1736");
    expect(at("1736")).toBe("/check-flight/UA1736");
    expect(at("ord to lax")).toBe("/check-flight/ORD-LAX");
    expect(at("G7 4174")).toBe("/check-flight/G74174");
    expect(at("#3237")).toBe(`/check-flight/${encodeURIComponent("#3237")}`);
    expect(noJsPermalink(null, new URLSearchParams({ flight_number: "N8 123" }))).toBe(
      "/check-flight/N8-123"
    );
  });
});

describe("the hub's flight box, for a regional airline's number or a ship number", () => {
  let known: OtherNumbers;
  beforeAll(async () => {
    const box = await hubBox();
    known = {
      regional: JSON.parse(box["regional-codes"] ?? "{}"),
      ships: JSON.parse(box["ship-airlines"] ?? "[]"),
      pages: JSON.parse(box["check-pages"] ?? "{}") as CheckPages,
    };
  });

  test("GoJet's number goes to United's check page, which lands on United's flight", async () => {
    expect(known.regional.G7).toEqual(["United Airlines"]);
    expect(known.regional.GJS).toEqual(["United Airlines"]);
    for (const [typed, spelled] of [
      ["G7 4174", "G74174"],
      ["gjs4174", "GJS4174"],
      ["G7-4174", "G74174"],
    ]) {
      const read = readOtherNumber(typed, "2026-12-20", known);
      expect(read, typed).toEqual({
        kind: "go",
        href: `https://${UA}/check-flight/${spelled}/2026-12-20`,
      });
      const { hops } = await land(read?.kind === "go" ? read.href : "", UA);
      expect(hops.at(-1), typed).toBe(`302 ${UA}/check-flight/UA4174/2026-12-20`);
    }
    // A number we hold no row for gets United's page, which offers UA9999.
    const unheld = readOtherNumber("G7 9999", "", known);
    expect(unheld).toEqual({ kind: "go", href: `https://${UA}/check-flight/G79999` });
    const { res } = await land(unheld?.kind === "go" ? unheld.href : "", UA);
    expect(await res.text()).toContain('href="/check-flight/UA9999"');
  });

  test("a ship number goes to United's check page, which lands on its plane", async () => {
    expect(known.ships).toEqual(["United Airlines"]);
    for (const typed of ["#3237", "ship 3237", "Ship #3237", "ship no. 3237"]) {
      const read = readOtherNumber(typed, "2026-12-20", known);
      expect(read, typed).toEqual({
        kind: "go",
        href: `https://${UA}/check-flight/${encodeURIComponent("#3237")}`,
      });
      const { hops } = await land(read?.kind === "go" ? read.href : "", UA);
      expect(hops, typed).toEqual([`302 ${UA}/fleet/N1UA`]);
    }
    const none = readOtherNumber("ship 9999", "", known);
    const { res } = await land(none?.kind === "go" ? none.href : "", UA);
    expect(readableText(await res.text())).toContain("reads as a ship number");
  });

  test("Horizon's number goes to Alaska's check page", () => {
    expect(known.regional.QX).toEqual(["Alaska Airlines"]);
    expect(readOtherNumber("QX 2000", "2026-12-20", known)).toEqual({
      kind: "go",
      href: `https://${AS}/check-flight/QX2000/2026-12-20`,
    });
  });

  test("a code flown for several airlines asks for the booking's number", () => {
    const read = readOtherNumber("SKW5366", "2026-12-20", known);
    expect(read?.kind).toBe("say");
    const text = read?.kind === "say" ? readableText(read.html) : "";
    expect(text).toContain("“SKW5366” is a regional airline's own number");
    expect(text).toContain("United Airlines and Alaska Airlines");
    expect(text).toContain("Type the number on your booking");
  });

  test("an airline's own flights, bare digits and words still go to the flight API", () => {
    for (const typed of ["UA1736", "ua 1736", "AS118", "EK776", "3237", "QR1", "PATH", "N8 123"]) {
      expect(readOtherNumber(typed, "2026-12-20", known), typed).toBeNull();
    }
  });
});

describe("the hub's flight box, for an airport only the register places", () => {
  let airport: ReturnType<typeof airportReaderFrom>;
  beforeAll(async () => {
    const flown = (await hubBox())["flown-airports"] ?? "";
    airport = withFlownAirports(airportReaderFrom(browserAirportCodes()), flown.split(" "));
  });

  test("the box is sent the ones our airlines fly, and none the hand tables place", async () => {
    const flown = ((await hubBox())["flown-airports"] ?? "").split(" ");
    expect(flown).toEqual(expect.arrayContaining(["CDV", "MQT", "YAK"]));
    for (const code of ["SEA", "ORD", "LAX", "THE", "CAT"]) {
      expect(flown, code).not.toContain(code);
    }
  });

  test("a route to one of them goes to the comparer, which answers it", async () => {
    for (const [typed, origin, destination] of [
      ["SEA CDV", "SEA", "CDV"],
      ["cdv to yak", "CDV", "YAK"],
      ["PANC PACV", "ANC", "CDV"],
      ["ORD-MQT", "ORD", "MQT"],
    ]) {
      expect(readNotAFlight(typed, true, airport), typed).toEqual({
        kind: "compare",
        origin,
        destination,
      });
    }
    const body = await (await get("/api/compare-route?origin=SEA&destination=CDV", HUB)).json();
    expect(body.flights_page).toBe("/routes/SEA-CDV");
    expect(body.results.some((r: { kind: string }) => r.kind !== "no_data")).toBe(true);
    // Where the page has no comparer, the find box takes it to the route board.
    expect(readNotAFlight("SEA CDV", false, airport)).toEqual({
      kind: "go",
      href: "/fleet?q=SEA-CDV",
    });
    const res = await get("/fleet?q=SEA-CDV", HUB);
    expect(res.headers.get("location")).toBe(`https://${HUB}/routes/SEA-CDV`);
  });

  test("alone it is an airport; words and unflown register codes stay the API's", () => {
    expect(readNotAFlight("CDV", true, airport)?.kind).toBe("say");
    for (const typed of ["THE CAT", "SEA CAT", "KMQT KORD", "PATH CDV", "GST SEA"]) {
      expect(readNotAFlight(typed, true, airport), typed).toBeNull();
    }
  });
});
