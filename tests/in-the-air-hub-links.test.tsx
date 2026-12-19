// The hub's /check-flight/{flight} redirects a flight of an airline with its
// own site to that site (other airlines' flights get the hub's own answer
// page, out of search). Its "in the air now" board used to write that
// relative address for every leg, so a crawler met a redirect per plane. The
// board now links each leg straight to the page on its airline's own site,
// and an airline's own /fleet keeps its relative links, byte for byte.

import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  AIR_DATA_ID,
  type AirData,
  airPlanesSvg,
  airRowHtml,
  expandAir,
} from "../src/client/air-board";
import { airData } from "../src/components/fleet/in-the-air";
import { createApp } from "../src/server/app";
import type { FleetPulse } from "../src/types";
import { addFleet, addPlane, makeSyntheticDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const NOW = 1_800_000_000;

type Leg = FleetPulse["legs"][number];
const leg = (airline: string, flightNumber: string, tail: string, linkable = true): Leg => ({
  tail,
  airline,
  flightNumber,
  linkable,
  origin: "SEA",
  destination: "DEN",
  departure: NOW - 1800,
  arrival: NOW + 1800,
  aircraftType: "ERJ-175",
});

const pulse = (legs: Leg[]): FleetPulse =>
  ({
    now: legs.length,
    sparkline: [legs.length],
    through: NOW,
    peak: legs.length,
    trough: legs.length,
    asOf: NOW,
    until: NOW + 3600,
    legs,
  }) as FleetPulse;

const LEGS = [
  leg("UA", "UA5212", "N127SY"),
  leg("AS", "AS2304", "N6005QX"),
  leg("UA", "UA1500", "N101SY"),
  leg("HA", "HA50", "N380HA"),
  leg("UA", "SKW9999", "N102SY", false),
];

describe("the hub's board links each flight on its airline's own site", () => {
  const data = airData(pulse(LEGS), SITES.airline, true);
  const rows = Object.fromEntries(
    expandAir(data).map((l) => [l.flight, airRowHtml(l, data.zones, NOW)])
  );

  test("a United or Alaska leg is linked straight to that airline's flight page", () => {
    expect([...(data.sites ?? [])].sort()).toEqual([`https://${AS}`, `https://${UA}`]);
    expect(rows.UA5212).toContain(`<a href="https://${UA}/check-flight/UA5212"`);
    expect(rows.UA1500).toContain(`<a href="https://${UA}/check-flight/UA1500"`);
    expect(rows.AS2304).toContain(`<a href="https://${AS}/check-flight/AS2304"`);
    for (const html of Object.values(rows)) expect(html).not.toContain('href="/check-flight/U');
  });

  test("the map's planes carry the same address as the board's rows", () => {
    const withCurve = expandAir(data).filter((l) => l.curve);
    expect(withCurve.length).toBeGreaterThan(0);
    const svg = airPlanesSvg(withCurve.slice(0, 1), NOW);
    const first = withCurve[0];
    expect(svg).toContain(`href="${first.flightSite}/check-flight/${first.flight}"`);
  });

  test("a leg whose airline has no flight pages anywhere is plain text, on the board and the map", () => {
    expect(rows.HA50).toContain("HA50");
    expect(rows.HA50).not.toContain("check-flight");
    expect(rows.SKW9999).not.toContain("check-flight");
    const ha = expandAir(data).filter((l) => l.flight === "HA50");
    expect(ha[0].flightPage).toBe(false);
    expect(airPlanesSvg(ha, NOW)).not.toContain("<a ");
  });

  test("the data block names a site once, however many legs it has", () => {
    const flags = data.legs.map((l) => l[1]).sort();
    const ua = (data.sites ?? []).indexOf(`https://${UA}`) + 2;
    const as = (data.sites ?? []).indexOf(`https://${AS}`) + 2;
    expect(flags).toEqual([0, 0, ua, ua, as].sort());
    expect(JSON.stringify(data).split(UA).length - 1).toBe(1);
  });
});

describe("an airline's own board is unchanged", () => {
  test("United's and Alaska's legs stay relative, and the block names no site", () => {
    for (const [site, own] of [
      [SITES.united, "UA"],
      [SITES.alaska, "AS"],
    ] as const) {
      const data: AirData = airData(pulse(LEGS.filter((l) => l.airline === own)), site, false);
      expect(data.sites, own).toBeUndefined();
      expect(Object.keys(data), own).toEqual([
        "asOf",
        "until",
        "legs",
        "zones",
        "dots",
        "aircraftTypes",
      ]);
      for (const l of expandAir(data)) {
        expect(l.flightSite, l.flight).toBeUndefined();
        const html = airRowHtml(l, data.zones, NOW);
        if (l.flightPage) expect(html).toContain(`<a href="/check-flight/${l.flight}"`);
        expect(html).not.toContain("https://");
      }
    }
  });
});

describe("served pages", () => {
  function seeded() {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    const fly = (tail: string, fn: string, airline: string) => {
      addPlane(db, tail, "Starlink", { airline, aircraft: "ERJ-175" });
      addFleet(db, tail, "confirmed", {
        airline,
        aircraftType: "ERJ-175",
        verifiedWifi: "Starlink",
      });
      db.query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
           departure_time, arrival_time, last_updated, airline) VALUES (?, ?, 'SEA', 'DEN', ?, ?, ?, ?)`
      ).run(tail, fn, now - 1800, now + 1800, now, airline);
    };
    fly("N127SY", "UA5212", "UA");
    fly("N6005QX", "AS2304", "AS");
    fly("N380HA", "HA50", "HA");
    return db;
  }
  const get = (app: ReturnType<typeof createApp>, path: string, host: string) =>
    app.dispatch(req(path, host, { headers: { "x-forwarded-for": "127.0.0.1" } }));
  const block = (html: string): AirData =>
    JSON.parse(
      html.match(
        new RegExp(`<script type="application/json" id="${AIR_DATA_ID}">([\\s\\S]*?)</script>`)
      )?.[1] ?? "null"
    );

  test("every flight link on the hub's /fleet board answers 200 where it points, with no hop", async () => {
    const app = createApp(seeded());
    const html = await (await get(app, "/fleet", HUB)).text();
    const board = html.match(/<ul class="js-air-top">([\s\S]*?)<\/ul>/)?.[1] ?? "";
    const links = [...board.matchAll(/href="([^"]*\/check-flight\/[^"]+)"/g)].map((m) => m[1]);
    expect(links.sort()).toEqual([
      `https://${AS}/check-flight/AS2304`,
      `https://${UA}/check-flight/UA5212`,
    ]);
    for (const link of links) {
      const to = new URL(link);
      expect((await get(app, to.pathname, to.host)).status, link).toBe(200);
    }
    expect(block(html).sites?.length).toBe(2);
    // Hawaiian has no site of its own: its leg is on the board, unlinked. The
    // hub's own answer page for it serves, out of search.
    expect(board).toContain("HA50");
    expect((await get(app, "/check-flight/HA50", HUB)).status).toBe(200);
    expect(block(html).legs.find((l) => l[0] === "HA50")?.[1]).toBe(0);
    // No relative flight address is left anywhere in the board or its data.
    expect(board).not.toContain('href="/check-flight/');
    expect(block(html).legs.map((l) => l[1])).not.toContain(1);
    // The hub's own address for a flight still answers as it did.
    const hop = await get(app, "/check-flight/UA5212", HUB);
    expect(hop.status).toBe(302);
    expect(hop.headers.get("location")).toBe(`https://${UA}/check-flight/UA5212`);
  });

  test("United's and Alaska's own /fleet boards keep relative links", async () => {
    const app = createApp(seeded());
    for (const [host, fn] of [
      [UA, "UA5212"],
      [AS, "AS2304"],
    ] as const) {
      const html = await (await get(app, "/fleet", host)).text();
      const board = html.match(/<ul class="js-air-top">([\s\S]*?)<\/ul>/)?.[1] ?? "";
      expect(board, host).toContain(`href="/check-flight/${fn}"`);
      expect(board, host).not.toContain("https://");
      expect(block(html).sites, host).toBeUndefined();
    }
  });
});
