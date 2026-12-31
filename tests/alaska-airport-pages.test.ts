// Alaska's airport pages, /routes/{airport} on alaskastarlinktracker.com. The
// board lists departures on the planes we name (a type the chart marks
// complete settles tail by tail), and while Alaska's chart counts planes of a
// type we can't name, the page says so: its count is a floor, its "none"
// speaks only for the planes we name, and the note names the type.

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { AIRPORT_INDEX_MIN_DEPARTURES, buildAirportBoard } from "../src/api/airport-board";
import { STARLINK_FLOWN_SQL, starlinkFlownQuery } from "../src/database/airports";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { addFlight, makeSyntheticDb, req } from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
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

function seedRoster(db: Database, type: string, tails: string[], fleet: string): void {
  const q = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (const t of tails) q.run(t, type, now, now, fleet);
}

function name(db: Database, tail: string, type: string): void {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', NULL, 'AS')`
  ).run(type, day(-60), tail);
}

/** A departure `tail` flew `daysAgo` days back: logged with its pair, and archived. */
function addFlown(
  db: Database,
  tail: string,
  fn: string,
  origin: string,
  destination: string,
  daysAgo: number,
  hour: number,
  airline = "AS"
) {
  const departure_time = now - daysAgo * DAY + hour * HOUR;
  logFlightAssignments(
    db,
    airline,
    tail,
    [
      {
        flight_number: fn,
        departure_airport: origin,
        arrival_airport: destination,
        departure_time,
        arrival_time: departure_time + HOUR,
      },
    ],
    now
  );
  db.query(
    "INSERT INTO departure_log (tail_number, airport, departed_at, airline) VALUES (?, ?, ?, ?)"
  ).run(tail, origin, departure_time, airline);
}

async function seeded(): Promise<Database> {
  const db = makeSyntheticDb();
  seedRoster(db, "Embraer E175LR", ["N661QX", "N662QX", "N663QX"], "horizon");
  seedRoster(db, "Boeing 737 MAX 8", ["N801AK", "N802AK", "N803AK"], "mainline");
  seedRoster(db, "Boeing 737 MAX 9", ["N901AK", "N902AK", "N903AK"], "mainline");
  await runAlaskaTrackerSync(db, async () => chartHtml());
  name(db, "N801AK", "Boeing 737 MAX 8");
  name(db, "N802AK", "Boeing 737 MAX 8");
  refreshFleetMeta(db, "AS");

  // SEA: E175 and a named MAX 8 in the window; an unnamed MAX 9 too.
  addFlight(db, "N661QX", "AS2238", "SEA", now + 3 * HOUR, {
    arrivalAirport: "PDX",
    airline: "AS",
  });
  addFlight(db, "N801AK", "AS488", "SEA", now + 5 * HOUR, { arrivalAirport: "LAX", airline: "AS" });
  addFlight(db, "N901AK", "AS315", "SEA", now + 4 * HOUR, { arrivalAirport: "PDX", airline: "AS" });
  // Three Starlink departures a day for five days: past the index floor.
  for (let d = 0; d < 5; d++) {
    addFlown(db, "N661QX", "AS2238", "SEA", "PDX", d, -6);
    addFlown(db, "N662QX", "AS2248", "SEA", "PDX", d, -4);
    addFlown(db, "N801AK", "AS488", "SEA", "LAX", d, -2);
  }
  // HNL: a Hawaiian A330 flying legs sold as AS, stored as production stores
  // them, under HA. Three a day flown for five days, one still to come; and an
  // HA-numbered leg on the same plane, which isn't Alaska's.
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES ('Airbus A330-243','Starlink','2024-09-24','N383HA','Hawaiian Airlines','mainline','Starlink','HA')`
  ).run();
  for (let d = 0; d < 5; d++) {
    for (const [fn, h] of [
      ["AS810", -7],
      ["AS812", -5],
      ["AS814", -3],
    ] as const) {
      addFlown(db, "N383HA", fn, "HNL", "LAX", d, h, "HA");
    }
    addFlown(db, "N383HA", "HA22", "HNL", "OGG", d, -1, "HA");
  }
  addFlight(db, "N383HA", "AS810", "HNL", now + 3 * HOUR, { arrivalAirport: "LAX", airline: "HA" });
  // GEG: only an unnamed MAX 9 leaves here.
  addFlight(db, "N902AK", "AS2111", "GEG", now + 2 * HOUR, {
    arrivalAirport: "SEA",
    airline: "AS",
  });
  db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('AS:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  return db;
}

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await seeded();
  app = createApp(db);
});

const get = (path: string, host = AS) =>
  app.dispatch(
    req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
  );
const strip = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const robots = (doc: string) => doc.match(/<meta name="robots" content="([^"]*)"/)?.[1];
const sitemapAirports = async (host = AS) =>
  [
    ...(await (await app.dispatch(req("/sitemap.xml", host))).text()).matchAll(
      /<loc>[^<]*\/routes\/([A-Z]{3})<\/loc>/g
    ),
  ].map((m) => m[1]);

describe("Alaska /routes/{airport}", () => {
  test("lists departures on the planes we name, and not an unnamed type's", async () => {
    const res = await get("/routes/SEA");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(robots(html)).toBe("index, follow");
    expect(html).toContain('href="/check-flight/AS2238"');
    expect(html).toContain('href="/check-flight/AS488"');
    expect(html).not.toContain('href="/check-flight/AS315"');
  });

  test("the count is a floor while the chart counts a type we can't name", async () => {
    const reader = createReaderFactory(db)("AS");
    const board = buildAirportBoard(AIRLINES.AS, reader, "SEA");
    expect(board.departures.length).toBeGreaterThan(0);
    expect(board.unnamed?.types).toEqual(["737 MAX 9"]);
    const text = strip(await (await get("/routes/SEA")).text());
    expect(text).toMatch(/At least \d+ Alaska departures from [^.]*SEA\) in the next 48 hours/);
  });

  test("the note names the type, Alaska's figures and what it means here", async () => {
    const text = strip(await (await get("/routes/SEA")).text());
    expect(text).toContain("Why a flight may be missing");
    expect(text).toMatch(
      /Alaska counts \d+ of its \d+ Boeing 737 MAX 9s with Starlink \(its chart of [A-Z][a-z]{2} \d{1,2}, \d{4}\)\. It doesn't say which aircraft, so we list none by tail yet\./
    );
    expect(text).toContain(
      "so an Alaska 737 MAX 9 flight from SEA that isn't on this page may still have Starlink."
    );
  });

  test("the note sends nobody to the route pages' odds as if they were per type", async () => {
    const html = await (await get("/routes/SEA")).text();
    const note = html.slice(html.indexOf("Why a flight may be missing"));
    expect(note.slice(0, note.indexOf("</section>"))).not.toContain("odds");
  });

  test("an airport with no named plane leaving says none of ours, not none at all", async () => {
    const res = await get("/routes/GEG");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(robots(html)).toBe("noindex, follow");
    const text = strip(html);
    // The route pages' hedge (#691): a known Starlink plane, not a plane we can name.
    expect(text).toContain("No known Starlink plane is assigned to an Alaska departure from");
    expect(text).toMatch(/, and none we know of flew from here in the last \d+ days\./);
    expect(text).not.toContain("No Starlink plane is assigned");
    expect(text).not.toContain("we can name as having");
    expect(text).toContain("Why a flight may be missing");
  });

  test("an airport Alaska has no departure from 404s, and the hub's family is its own", async () => {
    expect((await get("/routes/DEN")).status).toBe(404);
    expect((await get("/routes/DEN", HUB)).status).toBe(404);
  });

  test("the sitemap lists the airports whose page indexes, and only those", async () => {
    const airports = await sitemapAirports();
    expect(airports).toContain("SEA");
    expect(airports).not.toContain("GEG");
  });

  test("llms.txt names the example page without promising every Starlink departure", async () => {
    const body = await (await app.dispatch(req("/llms.txt", AS))).text();
    expect(body).toContain(`https://${AS}/routes/SEA`);
    expect(body).toContain("with a known Starlink plane assigned");
    expect(body).not.toContain("we can name as having");
    const route = body.split("\n").find((l) => l.includes("should I book for Starlink?"));
    expect(route).toContain("any known Starlink plane assigned (");
  });
});

describe("legs a partner flies under Alaska's numbers", () => {
  // The board lists them (slotScope with partners), so what flew counts them too.
  test("are counted as flown, in the six days, today's gone and the index floor", () => {
    const reader = createReaderFactory(db)("AS");
    const board = buildAirportBoard(AIRLINES.AS, reader, "HNL");
    expect(board.departures.map((d) => d.flight_number)).toEqual(["AS810"]);
    // Fifteen AS-numbered legs; the HA-numbered ones aren't Alaska's.
    expect(board.history.starlink).toBe(15);
    expect(board.history.starlink).toBeGreaterThanOrEqual(AIRPORT_INDEX_MIN_DEPARTURES);
    expect(board.indexable).toBe(true);
    // "Gone today" reads this over the airport's local day.
    expect(reader.getStarlinkDeparturesLeft("HNL").length).toBe(3);
  });

  test("put the airport in the sitemap, and its page says they flew", async () => {
    expect(await sitemapAirports()).toContain("HNL");
    const text = strip(await (await get("/routes/HNL")).text());
    expect(text).toContain("15 in the last 6 days");
    expect(text).not.toContain("none we know of flew");
  });

  test("leave United's flown reader as it was, and scan no table", () => {
    expect(starlinkFlownQuery("UA")).toEqual({ sql: STARLINK_FLOWN_SQL, params: ["UA"] });
    const q = starlinkFlownQuery("AS");
    const plan = (
      db.query(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params, 0, now) as { detail: string }[]
    ).map((r) => r.detail);
    expect(plan.filter((d) => /\bSCAN\b/.test(d))).toEqual([]);
  });
});

describe("once the named planes meet the chart", () => {
  test("the note goes and the count is plain again", async () => {
    const met = await seeded();
    name(met, "N901AK", "Boeing 737 MAX 9");
    name(met, "N902AK", "Boeing 737 MAX 9");
    const board = buildAirportBoard(AIRLINES.AS, createReaderFactory(met)("AS"), "SEA");
    expect(board.unnamed).toBeNull();
    const res = await createApp(met).dispatch(
      req("/routes/SEA", AS, { headers: { Accept: "text/html" } })
    );
    const text = strip(await res.text());
    expect(text).not.toContain("Why a flight may be missing");
    expect(text).not.toContain("At least");
    expect(text).toMatch(
      /\d+ Alaska departures from [^.]*SEA\) in the next 48 hours are on Starlink planes/
    );
  });
});
