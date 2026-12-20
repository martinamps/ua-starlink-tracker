/**
 * The hub's /fleet find box (16 Dec 2026): on 12-15 Dec it came back empty
 * for 22 of 29 searches, against 2 of 41 on United's and 2 of 24 on
 * Alaska's. Its list holds only the airlines tracked plane by plane, while
 * people type what the hub covers. Each kind that missed reaches the page
 * that already answers it:
 *
 *   an airline by name or code ("Emirates", "qatar airways", "UA")  → its fleet list or hub page
 *   an airline with a type ("united 787", "Emirates A380")         → the same, the type asked there
 *   any airline's flight ("EK 215", "QR1")                          → its own site, else the hub's answer page
 *   a regional's own number ("G7 4174") or a ship ("#4041")        → the airline site that reads it
 *   a plane the hub covers by type alone (Qatar's A7-BHA)           → that airline's hub page
 *   an airport ("SFO")                                              → each airline site's board
 *
 * and what the hub truly doesn't hold says so: a type no plane on its list
 * is, a number with no airline code, a word. United's and Alaska's boxes are
 * held to their old answers. Seeded on a fresh database, so every row is one
 * the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { type FleetSearchDeps, resolveFleetQuery } from "../src/server/fleet-search";
import { addFleet, addFlight, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string) =>
  app.dispatch(req(path, host, { headers: { "x-forwarded-for": "127.0.0.1" } }));
const fleetFind = (typed: string) => `/fleet?${new URLSearchParams({ q: typed })}`;
const find = (typed: string, host = HUB) => get(fleetFind(typed), host);
const goes = async (typed: string, host = HUB) => {
  const res = await find(typed, host);
  return res.status === 302 ? res.headers.get("location") : `${res.status}`;
};
/** The answer under the box, as read, and whether the page counts it a miss. */
const answer = async (typed: string, host = HUB) => {
  const html = await (await find(typed, host)).text();
  const el = html.match(/<(p|div) id="fleet-search-result"([^>]*)>([\s\S]*?)<\/\1>/);
  return {
    text: readableText((el?.[3] ?? "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim(),
    missed: el?.[2].includes("data-miss") ?? false,
    html: el?.[0] ?? "",
  };
};

beforeAll(() => {
  db = makeFreshDb();
  const soon = Math.floor(Date.now() / 1000) + 6 * 3600;
  addPlane(db, "N1UA", "Starlink");
  addFleet(db, "N1UA", "confirmed", { verifiedWifi: "Starlink" });
  addFleet(db, "N841UA", null);
  db.query("UPDATE united_fleet SET ship_number = '4041' WHERE tail_number = 'N841UA'").run();
  addFlight(db, "N1UA", "UA2057", "SFO", soon, { arrivalAirport: "EWR" });
  addFlight(db, "N1UA", "UA4174", "ORD", soon, { arrivalAirport: "MQT" });
  addPlane(db, "N7AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N7AS", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: "Starlink",
  });
  addFlight(db, "N7AS", "AS307", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
  addFlight(db, "N1UA", "UA2058", "SEA", soon, { arrivalAirport: "SFO" });
  addFleet(db, "A7-BHA", "confirmed", { airline: "QR", aircraftType: "Boeing 777-300ER" });
  app = createApp(db);
});

describe("the hub's box: what used to miss", () => {
  test("an airline by name or code, any case or spacing, goes to its fleet list or its page", async () => {
    for (const typed of ["United", "united airlines", "  UNITED   Airlines ", "UA", "ua", "UAL"]) {
      expect(await goes(typed), typed).toBe(`https://${UA}/fleet`);
    }
    for (const typed of ["Alaska", "alaska airlines", "AS"]) {
      expect(await goes(typed), typed).toBe(`https://${AS}/fleet`);
    }
    for (const [typed, slug] of [
      ["Emirates", "emirates"],
      ["EK", "emirates"],
      ["qatar airways", "qatar"],
      ["QR", "qatar"],
      ["Hawaiian", "hawaiian"],
      ["Delta Airlines", "delta"],
      ["emirates starlink", "emirates"],
      ["Emirates wifi", "emirates"],
    ]) {
      expect(await goes(typed), typed).toBe(`https://${HUB}/airlines/${slug}`);
    }
  });

  test("an airline before a type goes to the airline, the type asked on its own list", async () => {
    expect(await goes("united 787")).toBe(`https://${UA}/fleet?q=787`);
    expect(await goes("Alaska 737 MAX 9")).toBe(`https://${AS}/fleet?q=737+MAX+9`);
    expect(await goes("Emirates A380")).toBe(`https://${HUB}/airlines/emirates`);
    expect(await goes("qatar airways a350-1000")).toBe(`https://${HUB}/airlines/qatar`);
  });

  test("United's Coastliner, by name or after United's, is asked on United's list", async () => {
    // tests/coastliner-page.test.ts follows the hop onto the section.
    for (const [typed, asked] of [
      ["coastliner", "coastliner"],
      [" Coastliner ", "Coastliner"],
      ["coast liner", "coast+liner"],
      ["united coastliner", "coastliner"],
      ["UA Coastliner", "Coastliner"],
    ]) {
      expect(await goes(typed), typed).toBe(`https://${UA}/fleet?q=${asked}`);
    }
    // Alaska has none: its own box says so, as for "alaska a380".
    expect(await goes("alaska coastliner")).toBe(`https://${AS}/fleet?q=coastliner`);
    expect((await answer("coastliner", AS)).missed).toBe(true);
  });

  test("every airline the box sends to answers there", async () => {
    for (const typed of ["United", "Alaska", "Emirates", "qatar", "Hawaiian", "British Airways"]) {
      const to = new URL((await goes(typed)) ?? "");
      const page = await get(`${to.pathname}${to.search}`, to.host);
      expect(page.status, typed).toBe(200);
    }
  });

  test("any airline's flight goes to its own site, else to the hub's own answer page", async () => {
    expect(await goes("UA2057")).toBe(`https://${UA}/check-flight/UA2057`);
    expect(await goes("as 307")).toBe(`https://${AS}/check-flight/AS307`);
    for (const [typed, fn] of [
      ["EK215", "EK215"],
      ["ek 215", "EK215"],
      ["DL100", "DL100"],
      ["QR1", "QR1"],
      ["QTR1", "QR1"],
      ["HA50", "HA50"],
    ]) {
      expect(await goes(typed), typed).toBe(`https://${HUB}/check-flight/${fn}`);
    }
  });

  test("each flight the box sends to the hub lands on its question, in one hop", async () => {
    for (const fn of ["EK215", "DL100", "QR1", "HA50", "SKW5212"]) {
      const res = await get(`/check-flight/${fn}`, HUB);
      expect(res.status, fn).toBe(200);
      expect(res.headers.get("location"), fn).toBeNull();
      expect(readableText(await res.text()), fn).toContain(`Does ${fn} have Starlink?`);
    }
  });

  test("a regional's own number and a ship number go where the hub's flight box sends them", async () => {
    expect(await goes("G7 4174")).toBe(`https://${UA}/check-flight/G74174`);
    expect(await goes("GJS4174")).toBe(`https://${UA}/check-flight/G74174`);
    // SkyWest flies for both: the hub's answer page says whose number to type.
    expect(await goes("SKW5212")).toBe(`https://${HUB}/check-flight/SKW5212`);
    expect(await goes("#4041")).toBe(`https://${UA}/fleet/N841UA`);
    expect(await goes("ship 4041")).toBe(`https://${UA}/fleet/N841UA`);
    const none = await answer("#9999");
    expect(none.missed).toBe(true);
    expect(none.text).toContain("carries ship number 9999");
  });

  test("a plane the hub covers by type alone goes to its airline's page", async () => {
    for (const typed of ["A7-BHA", "a7bha", "A7 BHA"]) {
      expect(await goes(typed), typed).toBe(`https://${HUB}/airlines/qatar`);
    }
  });

  test("an airport goes to each airline site's departures board", async () => {
    expect(await goes("SFO")).toBe(`https://${UA}/routes/SFO`);
    expect(await goes("ksfo")).toBe(`https://${UA}/routes/SFO`);
    const both = await answer("SEA");
    expect(both.missed).toBe(false);
    expect(both.text).toContain("Departures from SEA");
    expect(both.html).toContain(`href="https://${UA}/routes/SEA"`);
    expect(both.html).toContain(`href="https://${AS}/routes/SEA"`);
  });
});

describe("the hub's box: what it truly doesn't hold", () => {
  test("a type no plane on its list is, named, with where other airlines are", async () => {
    for (const typed of ["A380", "a350", "E190"]) {
      const a = await answer(typed);
      expect(a.missed, typed).toBe(true);
      expect(a.text, typed).toMatch(/^No (A380|A350|E190) is on this list\. This list holds /);
      expect(a.html, typed).toContain('href="/airlines"');
    }
  });

  test("a word, a registration or a route nobody flies is a miss that says so", async () => {
    for (const typed of ["zzzz", "starlink", "G-XWBA", "THE CAT"]) {
      const a = await answer(typed);
      expect(a.missed, typed).toBe(true);
      expect(a.text, typed).toContain("airport or airline we know");
      expect(a.html, typed).toContain('href="/airlines"');
    }
    const route = await answer("DOH LHR");
    expect(route.missed).toBe(true);
    expect(route.text).toBe("No airline we track has a flight on record between DOH and LHR.");
    const airport = await answer("JFK");
    expect(airport.text).toBe(
      "JFK is an airport. Type a flight number, a tail or a route, like JFK-LAX."
    );
  });

  test("digits alone ask for the airline's code", async () => {
    const a = await answer("4041");
    expect(a.missed).toBe(true);
    expect(a.text).toContain("could be a flight of any airline");
    expect(a.text).toContain("UA4041");
  });

  test("hostile input stays escaped, and every hop stays on our hosts", async () => {
    const ours = new Set(Object.values(SITES).flatMap((s) => s.hosts));
    for (const typed of [
      "<script>alert(1)</script>",
      "//evil.example",
      "https://evil.example",
      "emirates <img src=x>",
      "x".repeat(200),
    ]) {
      const res = await find(typed);
      const loc = res.headers.get("location");
      if (loc) expect(ours.has(new URL(loc).host), typed).toBe(true);
      const html = await res.text();
      expect(html).not.toContain("<script>alert(1)");
      expect(html).not.toContain("<img src=x");
    }
  });
});

describe("United's and Alaska's boxes keep their answers", () => {
  test("an airline's name is no search there, and other airlines' flights go to the site's own check", async () => {
    for (const host of [UA, AS]) {
      for (const typed of ["Emirates", "Qatar", "United", "Alaska"]) {
        const a = await answer(typed, host);
        expect(a.missed, `${host} ${typed}`).toBe(true);
        expect(a.text, `${host} ${typed}`).toContain(
          "no tail, aircraft type, flight number, route or airport we know"
        );
        expect(a.html).not.toContain('href="/airlines"');
      }
      expect(await goes("EK215", host)).toBe(`https://${host}/check-flight/EK215`);
      expect(await goes("QR1", host)).toBe(`https://${host}/check-flight/QR1`);
    }
    expect(await goes("A380", UA)).toBe("200");
    expect((await answer("A380", UA)).text).toContain("Nothing on this site matches");
  });
});

describe("resolveFleetQuery: the hub's extra reads", () => {
  const hub = (over: Partial<FleetSearchDeps> = {}): FleetSearchDeps => ({
    pinned: null,
    types: [],
    tailUrl: () => null,
    tails: [],
    listedTailHref: (t) => `/fleet#t-${t}`,
    airline: (typed, rest) =>
      /^emirates$/i.test(typed) ? `/airlines/emirates${rest ? `?q=${rest}` : ""}` : null,
    flightHref: (fn) => `/?flight_number=${fn}`,
    ...over,
  });

  test("a flight, a tail or a type wins over an airline of the same letters", () => {
    expect(resolveFleetQuery("EK 215", hub())).toEqual({
      kind: "go",
      href: "/?flight_number=EK215",
    });
    expect(
      resolveFleetQuery(
        "EK",
        hub({ airline: (t) => (t === "EK" ? "/airlines/emirates" : null), tailUrl: () => "/tail" })
      )
    ).toEqual({ kind: "go", href: "/tail" });
    const bars = [{ label: "787", family: "B787", names: ["787"] }];
    expect(resolveFleetQuery("787", hub({ listed: bars, airline: () => "/x" }))).toMatchObject({
      reason: "listed_only",
    });
  });

  test("an airline needs the whole text, or its name before a type", () => {
    expect(resolveFleetQuery("Emirates A380", hub())).toEqual({
      kind: "go",
      href: "/airlines/emirates?q=A380",
    });
    expect(resolveFleetQuery("Emirates lounge", hub()).kind).toBe("none");
    expect(resolveFleetQuery("fly emirates", hub()).kind).toBe("none");
  });

  test("a place with no board beats no airline; an airline beats a place with none", () => {
    const place = (kind: "none" | "boards") => () =>
      kind === "none"
        ? ({ kind: "none", place: "airport", codes: ["EMI"] } as const)
        : ({ kind: "boards", airport: "EMI", boards: [{ label: "x", href: "/b" }] } as const);
    expect(resolveFleetQuery("emirates", hub({ place: place("none") }))).toEqual({
      kind: "go",
      href: "/airlines/emirates",
    });
    expect(resolveFleetQuery("emirates", hub({ place: place("boards") }))).toEqual({
      kind: "go",
      href: "/b",
    });
  });

  test("a site's box ignores the hub's reads it isn't given", () => {
    const site = hub({ pinned: AIRLINES.UA, operatedHref: () => "/never" });
    expect(resolveFleetQuery("G7 4174", site)).toMatchObject({ kind: "go" });
    expect(resolveFleetQuery("G7 4174", site)).not.toEqual({ kind: "go", href: "/never" });
    expect(resolveFleetQuery("A380", hub({ pinned: AIRLINES.UA }))).toMatchObject({
      reason: "no_match",
    });
  });
});
