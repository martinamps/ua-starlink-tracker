// Alaska's tail pages, /fleet/{tail} on alaskastarlinktracker.com. Alaska's
// site shows which aircraft flies a flight and never its Wi-Fi, so no line may
// say a check of ours read Starlink, or that one will: an E175 has Starlink by
// the type Alaska counts as complete, a named mainline jet is on our list, and
// a plane of a type Alaska's chart counts without naming tails gets "can't
// tell", the chart's own sentence, and no place in search.

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { buildAirportBoard } from "../src/api/airport-board";
import { siteShowsAircraftNotWifi } from "../src/api/check-flight-core";
import { buildTailPage } from "../src/api/tail-page";
import { utcDay } from "../src/database/chart-bounds";
import { logVerification, refreshFleetMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFlight, makeSyntheticDb, req } from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
// A dated flight page answers by the departure airport's own day, which from
// 00:00 to 05:00 UTC is still the UTC day before for a Seattle departure.
const SEA_DEPARTS = now + 3 * HOUR;
const SEA_DATE = airportLocalDate("SEA", SEA_DEPARTS);
const HNL_DEPARTS = now + 9 * HOUR;
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// E175 complete (settles per tail); MAX 9 two connected that nobody names.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-9 MAX", "2", "3"],
];

const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-30))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

/** Words a page may not use where the airline's site shows no Wi-Fi. */
const READ_CLAIM =
  /read Starlink|reads Starlink|showed Starlink|not yet verified|Settled reading|Not checked yet|has not confirmed it yet/i;

function seedRoster(db: Database, type: string, tails: string[], fleet: string, airline = "AS") {
  const q = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', ?)`
  );
  for (const t of tails) q.run(t, type, now, now, fleet, airline);
}

/** A mainline jet the retired community import named. */
function nameFromList(db: Database, tail: string, type: string) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', 'flyertalk_as', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, day(-60), tail);
}

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = makeSyntheticDb();
  seedRoster(db, "Embraer E175LR", ["N661QX", "N662QX", "N663QX"], "horizon");
  seedRoster(db, "Boeing 737 MAX 8", ["N801AK", "N802AK", "N803AK"], "mainline");
  seedRoster(db, "Boeing 737 MAX 9", ["N901AK", "N902AK", "N903AK"], "mainline");
  // Hawaiian's A321neos are in Alaska's programme, so Alaska's /fleet lists them.
  seedRoster(db, "Airbus A321neo", ["N202HA", "N205HA"], "mainline", "HA");
  for (const t of ["N202HA", "N205HA"]) {
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('Airbus A321neo', 'Starlink', 'ha_seed', '2024-09-24', ?, 'Hawaiian Airlines', 'mainline', 'Starlink', 'HA')`
    ).run(t);
  }
  await runAlaskaTrackerSync(db, async () => chartHtml());
  nameFromList(db, "N801AK", "Boeing 737 MAX 8");
  nameFromList(db, "N802AK", "Boeing 737 MAX 8");
  // Found on its own rather than on the forum's list, whose dates open no first flight.
  db.query("UPDATE starlink_planes SET sheet_gid = 'discovery' WHERE TailNumber = 'N802AK'").run();
  // What the Alaska verifier writes for an E175 it saw on a flight: the
  // aircraft matched, and the type's rule as the Wi-Fi.
  logVerification(db, {
    tail_number: "N661QX",
    source: "alaska",
    checked_at: now - 2 * HOUR,
    has_starlink: true,
    wifi_provider: "Starlink",
    aircraft_type: "Embraer E175LR",
    flight_number: "AS2238",
    error: null,
    tail_confirmed: 1,
    airline: "AS",
  });
  db.query(
    "UPDATE united_fleet SET verified_wifi = 'Starlink', verified_at = ? WHERE tail_number = 'N661QX'"
  ).run(now - 2 * HOUR);
  refreshFleetMeta(db, "AS");
  addFlight(db, "N661QX", "AS2238", "SEA", SEA_DEPARTS, {
    arrivalAirport: "PDX",
    airline: "AS",
  });
  addFlight(db, "N801AK", "AS488", "SEA", now + 5 * HOUR, { arrivalAirport: "LAX", airline: "AS" });
  // An Alaska number on Hawaiian metal.
  addFlight(db, "N202HA", "AS811", "SEA", SEA_DEPARTS, { arrivalAirport: "HNL", airline: "HA" });
  // An Alaska number with a leg on each: AS811 is stored only as Hawaiian's, so
  // the Alaska site draws it no "Next departures" list; this one has Alaska's
  // own leg, so the list is drawn and the Hawaiian leg is a row in it.
  addFlight(db, "N662QX", "AS813", "PDX", now + 4 * HOUR, { arrivalAirport: "SEA", airline: "AS" });
  addFlight(db, "N205HA", "AS813", "SEA", HNL_DEPARTS, { arrivalAirport: "HNL", airline: "HA" });
  for (const tail of ["N661QX", "N802AK"]) {
    db.query(
      `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
       VALUES (?1, 'AS', 'ASA100', 'SEA', 'SFO', ?2, ?2)`
    ).run(tail, now - 20 * 24 * HOUR);
  }
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('AS:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  app = createApp(db);
});

const get = (path: string, host = AS) => app.dispatch(req(path, host));
const page = async (path: string) => {
  const res = await get(path);
  expect(res.status, path).toBe(200);
  return res.text();
};
const robots = (html: string) => html.match(/<meta name="robots" content="([^"]+)"/)?.[1] ?? null;
const model = (tail: string) =>
  buildTailPage(AIRLINES.AS, createReaderFactory(db)("AS"), tail, { nowSec: now });

describe("an Alaska plane's page", () => {
  test("is on for Alaska, as on United", () => {
    expect(SITES.alaska.features.tailPages).toBe(true);
    expect(SITES.united.features.tailPages).toBe(true);
  });

  test("an E175 has Starlink by the type Alaska counts complete, and no line says we read it", async () => {
    const m = model("N661QX");
    expect(m?.kind).toBe("verified");
    expect(m?.verdict).toBe("Yes");
    expect(m?.answer).toBe("N661QX has Starlink.");
    expect(m?.note).toContain("Alaska counts every Alaska");
    const html = await page("/fleet/N661QX");
    expect(html).not.toMatch(READ_CLAIM);
    expect(html).toContain("Last seen on alaskaair.com");
    expect(html).toContain("AS2238");
    expect(html).toContain("First seen flying Starlink");
    expect(robots(html)).not.toBe("noindex, follow");
  });

  test("a settled E175 the verifier hasn't seen yet answers the same way", () => {
    const m = model("N662QX");
    expect(m?.kind).toBe("listed");
    expect(m?.verdict).toBe("Yes");
    expect(`${m?.answer} ${m?.note}`).not.toMatch(READ_CLAIM);
  });

  test("a mainline jet a list names is on our list, and Alaska's site can't confirm it", async () => {
    const m = model("N801AK");
    expect(m?.verdict).toBe("Likely yes");
    expect(m?.answer).toBe("N801AK is on our list of Starlink aircraft.");
    expect(m?.note).toContain("A community list named it with Starlink.");
    expect(m?.note).toContain(siteShowsAircraftNotWifi(AIRLINES.AS));
    expect(m?.evidence.map((f) => f.value).join(" ")).toContain("from a community list");
    const html = await page("/fleet/N801AK");
    expect(html).not.toMatch(READ_CLAIM);
    expect(robots(html)).not.toBe("noindex, follow");
  });

  test("a listed jet's first flight is one since the listing, not one seen flying Starlink", () => {
    const m = model("N802AK");
    expect(m?.verdict).toBe("Likely yes");
    const labels = m?.evidence.map((f) => f.label);
    expect(labels).toContain("First flight we saw since listing");
    expect(labels).not.toContain("First seen flying Starlink");
  });

  test("a plane of a type the chart counts without names can't be told, and stays out of search", async () => {
    const m = model("N901AK");
    expect(m?.kind).toBe("unchecked");
    expect(m?.verdict).toBe("Can't tell yet");
    expect(m?.answer).toBe("We can't tell whether N901AK has Starlink yet.");
    expect(m?.note).toContain("It doesn't say which aircraft");
    expect(m?.note).toContain("737 MAX 9");
    const html = await page("/fleet/N901AK");
    expect(html).not.toMatch(READ_CLAIM);
    expect(html).not.toMatch(/does not have Starlink/);
    expect(robots(html)).toBe("noindex, follow");
  });

  test("a plane of a type the chart names in full is only 'not on our list'", () => {
    const m = model("N803AK");
    // The chart counts 2 MAX 8s and we name 2: nothing unnamed to point at.
    expect(m?.verdict).toBe("Not on our list");
    expect(m?.note).toContain(siteShowsAircraftNotWifi(AIRLINES.AS));
  });

  test("a Hawaiian-registered plane has no page on Alaska's site", async () => {
    // The Alaska site's reader is scoped to AS; Hawaiian's tails stay Hawaiian's.
    expect(createReaderFactory(db)("AS").resolveTail("N202HA")).toBeNull();
    const res = await get("/fleet/N202HA");
    expect(res.status).not.toBe(200);
  });

  test("a Hawaiian plane the Alaska site lists is never linked to a page it doesn't have", async () => {
    const ownLinks = (html: string) =>
      [...html.matchAll(/href="\/fleet\/(N[A-Z0-9]+)"/g)].map((m) => m[1]);
    // Each place a flight page names a plane, read alone: a link in one
    // can't stand in for a link missing from the other.
    const aircraftRows = (html: string) =>
      [...html.matchAll(/>Aircraft<\/dt>\s*<dd[^>]*>(.*?)<\/dd>/g)].map((m) => m[1]);
    const nextDepartures = (html: string, fn: string) =>
      html.split(`>Next ${fn} departures</h2>`)[1]?.split("</section>")[0] ?? "";
    const fleet = await page("/fleet");
    expect(fleet).toContain('id="t-N202HA"');
    expect(ownLinks(fleet)).toContain("N661QX");
    expect(ownLinks(fleet).filter((t) => t.endsWith("HA"))).toEqual([]);
    const search = await get("/fleet?q=N202HA");
    expect(search.status).toBe(302);
    expect(search.headers.get("location")).toBe(`https://${AS}/fleet#t-N202HA`);
    const answer = await page(`/check-flight/AS811/${SEA_DATE}`);
    expect(answer).toContain("N202HA");
    expect(ownLinks(answer)).not.toContain("N202HA");
    expect(aircraftRows(answer).join(" ")).toContain("N202HA");
    const own = await page(`/check-flight/AS2238/${SEA_DATE}`);
    expect(aircraftRows(own).map(ownLinks)).toEqual([["N661QX"]]);
    expect(ownLinks(nextDepartures(own, "AS2238"))).toEqual(["N661QX"]);
    const hnlDay = `/check-flight/AS813/${airportLocalDate("SEA", HNL_DEPARTS)}`;
    for (const path of ["/check-flight/AS813", hnlDay]) {
      const mixed = await page(path);
      const list = nextDepartures(mixed, "AS813");
      expect(list, path).toContain("N205HA");
      expect(ownLinks(list), path).toEqual(["N662QX"]);
      expect(ownLinks(mixed), path).not.toContain("N205HA");
    }
    expect(aircraftRows(await page(hnlDay)).join(" ")).toContain("N205HA");
    // The airport board, once Alaska's airport pages are on, marks the partner's plane.
    const board = buildAirportBoard(AIRLINES.AS, createReaderFactory(db)("AS"), "SEA", now);
    const partner = Object.fromEntries(board.departures.map((d) => [d.tail_number, !!d.partner]));
    expect(partner).toMatchObject({ N202HA: true, N661QX: false });
  });

  test("the sitemap lists the planes with Starlink and none that can't be told", async () => {
    const xml = await (await get("/sitemap.xml")).text();
    for (const tail of ["N661QX", "N662QX", "N663QX", "N801AK", "N802AK"]) {
      expect(xml, tail).toContain(`https://${AS}/fleet/${tail}</loc>`);
    }
    for (const tail of ["N803AK", "N901AK", "N902AK", "N903AK", "N202HA"]) {
      expect(xml, tail).not.toContain(`/fleet/${tail}<`);
    }
  });

  test("a spelling 301s to the one address, and the hub hands the tail to Alaska's page", async () => {
    const res = await get("/fleet/n801ak");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(`https://${AS}/fleet/N801AK`);
    const hub = await get("/fleet/N801AK", HUB);
    expect(hub.status).toBe(302);
    expect(hub.headers.get("location")).toBe(`https://${AS}/fleet/N801AK`);
  });

  test("a type's name still wins: /fleet/e175 is the type page", async () => {
    const html = await page("/fleet/e175");
    expect(html).toContain("E175");
    const max9 = await page("/fleet/737-max-9");
    expect(max9).not.toMatch(/>Yes</);
  });

  test("llms.txt names an Alaska plane page, worded for what the site shows", async () => {
    const txt = await (await get("/llms.txt")).text();
    const line = txt.split("\n").find((l) => l.includes("Does plane"));
    expect(line).toMatch(new RegExp(`https://${AS}/fleet/N\\w+ `));
    expect(line).not.toMatch(/last check of it read/);
  });
});
