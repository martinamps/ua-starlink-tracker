// Alaska sells AS800-999 on Hawaiian's A330s and A321neos. Alaska's site has
// a page for each of its own planes, none for Hawaiian's: its /fleet lists
// them as rows. The flight page's "flew" line named a Hawaiian plane with a
// link to /fleet/{tail}, a 404 that crawlers and assistants then requested
// (from 9 Dec 2026). A partner's plane links its /fleet row instead.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { tailOrRowHref } from "../src/components/tail-link";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { starlinkFlown } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;
const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(utcDay(Date.now() - 2 * 86400_000))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody><tr><td>Boeing 737-8 MAX</td><td>2</td><td>2</td></tr></tbody></table>`;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 18) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

function plane(d: Database, tail: string, type: string, airline: string, operator: string) {
  d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, 'mainline', 'confirmed', ?)`
  ).run(tail, type, now, now, airline);
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, ?, 'mainline', 'Starlink', ?)`
  ).run(type, utcDay(Date.now() - 60 * 86400_000), tail, operator, airline);
}

const flew = (d: Database, airline: string, tail: string, fn: string, dep: number, to: string) =>
  logFlightAssignments(
    d,
    airline,
    tail,
    [
      {
        flight_number: fn,
        departure_airport: "SEA",
        arrival_airport: to,
        departure_time: dep,
        arrival_time: dep + 6 * 3600,
      },
    ],
    now,
    now,
    "poll"
  );

let db: Database;

beforeAll(async () => {
  db = makeSyntheticDb();
  plane(db, "N380HA", "Airbus A330-243", "HA", "Hawaiian Airlines");
  plane(db, "N800AS", "Boeing 737 MAX 8", "AS", "Alaska Airlines");
  for (const off of [-3, -2, -1]) flew(db, "HA", "N380HA", "AS810", at(off), "HNL");
  for (const off of [-3, -2, -1]) flew(db, "AS", "N800AS", "AS610", at(off, 16), "LAX");
  const route = db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'SEA', ?, 21600, ?, ?, 3)`
  );
  route.run("AS810", "HNL", at(-3), at(-1));
  route.run("AS610", "LAX", at(-3), at(-1));
  await runAlaskaTrackerSync(db, async () => chartHtml());
});

afterAll(() => db.close());

const page = async (fn: string) => {
  const res = await createApp(db).dispatch(
    req(`/check-flight/${fn}`, AS_HOST, { headers: { Accept: "text/html" } })
  );
  expect(res.status).toBe(200);
  const html = await res.text();
  return html.match(/<p id="starlink-flown">[\s\S]*?<\/p>/)?.[0] ?? "";
};

describe("a partner's plane links its row on Alaska's /fleet, never a page Alaska lacks", () => {
  test("the flown fact carries whose plane it is", () => {
    const reader = createReaderFactory(db)("AS");
    expect(starlinkFlown(AIRLINES.AS, reader, "AS810")?.airline).toBe("HA");
    expect(starlinkFlown(AIRLINES.AS, reader, "AS610")?.airline).toBe("AS");
  });

  test("a Hawaiian A330 on an AS number: its /fleet row", async () => {
    const line = await page("AS810");
    expect(line).toContain("N380HA");
    expect(line).toContain('href="/fleet#t-N380HA"');
    expect(line).not.toContain('href="/fleet/N380HA"');
  });

  test("Alaska's own plane keeps its own page", async () => {
    const line = await page("AS610");
    expect(line).toContain('href="/fleet/N800AS"');
  });

  test("the row only where the site's airline flies the partner's planes", () => {
    expect(tailOrRowHref(SITES.alaska, "N380HA", "HA")).toBe("/fleet#t-N380HA");
    expect(tailOrRowHref(SITES.alaska, "N800AS", "AS")).toBe("/fleet/N800AS");
    expect(tailOrRowHref(SITES.alaska, "A7-BEA", "QR")).toBeNull();
    expect(tailOrRowHref(SITES.united, "N380HA", "HA")).toBeNull();
    expect(tailOrRowHref(SITES.airline, "N380HA", "HA")).toBeNull();
  });
});
