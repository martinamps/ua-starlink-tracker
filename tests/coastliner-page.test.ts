/**
 * United's Coastliner by name: /fleet/a321neo answers "does the Coastliner
 * have Starlink" in a section of its own, from United's 17 Dec 2026 release,
 * with the planes the fleet sheet lists as Coastliners (subfleet 21C) and
 * what each answers; "coastliner" in the find box, or as a /fleet address,
 * lands on that section.
 *
 * Synthetic data: the Coastliners as our checks read them on 18 Dec, beside
 * regular A321neos. The section is read on a December clock and on 8 Jan
 * 2027, after the switch that stops pre-service reads counting (1 Jan).
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { announcedSubfleets } from "../src/airlines/announced-subfleets";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { addFleet, makeFreshDb, readableText, req, sectionOf, utc } from "./helpers";

const UA = "unitedstarlinktracker.com";
const AS = "alaskastarlinktracker.com";
const HUB = SITES.airline.canonicalHost;
const HTML = { headers: { Accept: "text/html" } };
const HEADING = "Does the United Coastliner have Starlink?";
const [COASTLINER] = announcedSubfleets("UA", "A321");
const COASTLINERS = ["N74751", "N74753", "N74755", "N74756", "N94750"];

function list(db: Database, tail: string, subfleet: string, aircraft = "Airbus A321-252NX"): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, airline, sheet_gid, sheet_subfleet)
     VALUES (?, 'Starlink', '2026-12-03', ?, 'United Airlines', 'mainline', 'UA', '948315825', ?)`
  ).run(aircraft, tail, subfleet);
}

function seed(db: Database): void {
  for (const tail of ["N74751", "N74753", "N74755", "N74756"]) {
    addFleet(db, tail, "negative", {
      aircraftType: "Airbus A321-252NX",
      verifiedWifi: "Viasat",
      verifiedAt: utc("2026-12-14T12:00:00Z"),
    });
    list(db, tail, "21C");
  }
  addFleet(db, "N94750", "confirmed", {
    aircraftType: "Airbus A321-252NX",
    verifiedWifi: "Starlink",
    verifiedAt: utc("2026-12-16T12:00:00Z"),
  });
  list(db, "N94750", "21C");
  // Regular A321neos, one the sheet lists with Starlink (21N).
  for (const tail of ["N14501", "N14502", "N14503"]) {
    addFleet(db, tail, "confirmed", {
      aircraftType: "Airbus A321-271NX",
      verifiedWifi: "Starlink",
      verifiedAt: utc("2026-12-10T12:00:00Z"),
    });
  }
  list(db, "N14501", "21N", "Airbus A321-271NX");
  // A 737 row the sheet marks 21C by mistake is no Coastliner here.
  addFleet(db, "N37599", "confirmed", {
    aircraftType: "Boeing 737-9 MAX",
    verifiedWifi: "Starlink",
    verifiedAt: utc("2026-12-10T12:00:00Z"),
  });
  list(db, "N37599", "21C", "Boeing 737-9 MAX");
}

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setSystemTime(new Date("2026-12-20T15:00:00Z"));
  db = makeFreshDb();
  seed(db);
  app = createApp(db);
});

afterAll(() => setSystemTime());

const page = async () => {
  const r = await app.dispatch(req("/fleet/a321neo", UA, HTML));
  expect(r.status).toBe(200);
  return r.text();
};

describe("the Coastliner section on /fleet/a321neo (20 Dec 2026)", () => {
  test("answers by name, from United's release, with an anchor", async () => {
    const html = await page();
    expect(html).toContain('id="coastliner"');
    const section = sectionOf(readableText(html), HEADING);
    expect(section).toContain("Yes, per United.");
    expect(section).toContain("Dec 17, 2026");
    expect(section).toContain("Newark/New York and Los Angeles or San Francisco");
    expect(section).toContain("January 7, 2027");
    expect(sectionOf(html, HEADING)).toContain(COASTLINER.source.url);
  });

  test("names the planes the sheet lists as Coastliners, each with its answer", async () => {
    const html = await page();
    const section = sectionOf(html, HEADING);
    expect(readableText(section)).toContain(
      "The fleet sheet lists 5 of our A321neos as Coastliners."
    );
    for (const tail of COASTLINERS) expect(section).toContain(`>${tail}</a>`);
    expect(section).toContain("Viasat");
    // A regular A321neo, and a 21C row of another type, are not in it.
    expect(section).not.toContain("N14501");
    expect(section).not.toContain("N37599");
  });

  test("says its Viasat reads predate the service, and what changes when", async () => {
    const text = readableText(sectionOf(await page(), HEADING));
    expect(text).toContain(
      "Our checks of these planes so far were made before Coastliner service."
    );
    expect(text).toContain("From Jan 1, 2027");
  });

  test("states the release once: it leaves the facts list", async () => {
    const html = await page();
    expect(html.split(COASTLINER.source.url).length - 1).toBe(1);
  });

  test("names routes, not flights, and points at the flight check", async () => {
    const text = readableText(sectionOf(await page(), HEADING));
    expect(text).toContain("United's release names no flight numbers.");
    expect(text).toContain("Check your flight");
  });
});

describe("the Coastliner by name in the find box and the address bar", () => {
  test("every spelling lands on the section", async () => {
    for (const q of ["coastliner", "Coastliner", " COASTLINER ", "coast liner"]) {
      const r = await app.dispatch(req(`/fleet?q=${encodeURIComponent(q)}`, UA));
      expect(r.status, q).toBe(302);
      expect(r.headers.get("location"), q).toBe(`https://${UA}/fleet/a321neo#coastliner`);
    }
  });

  test("the type's other names still land on the page's top", async () => {
    const r = await app.dispatch(req("/fleet?q=a321", UA));
    expect(r.headers.get("location")).toBe(`https://${UA}/fleet/a321neo`);
    const alias = await app.dispatch(req("/fleet/A321", UA));
    expect(alias.headers.get("location")).toBe(`https://${UA}/fleet/a321neo`);
  });

  test("/fleet/coastliner redirects to the section", async () => {
    const r = await app.dispatch(req("/fleet/coastliner", UA));
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe(`https://${UA}/fleet/a321neo#coastliner`);
  });

  test("the multi-airline site's box hands it to United's, which lands on the section", async () => {
    for (const q of ["coastliner", "united coastliner", "United Coastliner"]) {
      const hub = await app.dispatch(req(`/fleet?q=${encodeURIComponent(q)}`, HUB));
      expect(hub.status, q).toBe(302);
      const hop = new URL(hub.headers.get("location") ?? "");
      expect(hop.host, q).toBe(UA);
      const r = await app.dispatch(req(`${hop.pathname}${hop.search}`, UA));
      expect(r.headers.get("location"), q).toBe(`https://${UA}/fleet/a321neo#coastliner`);
    }
  });

  test("Alaska's find box sends no one to a Coastliner", async () => {
    const r = await app.dispatch(req("/fleet?q=coastliner", AS));
    expect(r.headers.get("location") ?? "").not.toContain("coastliner");
  });
});

describe("after the service start (8 Jan 2027)", () => {
  beforeAll(() => setSystemTime(new Date("2027-01-08T15:00:00Z")));
  afterAll(() => setSystemTime(new Date("2026-12-20T15:00:00Z")));

  test("the note says pre-service reads no longer count, not that service is ahead", async () => {
    const text = readableText(sectionOf(await page(), HEADING));
    expect(text).toContain(
      "A reading of another Wi-Fi provider from our checks before Jan 1, 2027 no longer counts against a Coastliner."
    );
    expect(text).not.toContain("so far were made before Coastliner service");
  });

  test("the release's passed day is said, as on any dated fact", async () => {
    const text = readableText(sectionOf(await page(), HEADING));
    expect(text).toContain("Dec 17, 2026");
    expect(text).toContain(
      "We hold no statement from United that the Coastliner's full schedule began."
    );
  });
});
