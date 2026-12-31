// Alaska's chart has no line for its 737-700s, and we name none of them. A
// mainline number whose looked-up departures all flew 737-700s read the
// band's share, about one in seven on the live chart, though nothing on
// either list puts Starlink on a 737-700. Such a type now prices at none, and
// the answer says what each list holds, never that Alaska's chart counts it.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { logResolvedAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { carrierPrediction, isBandShare } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeSyntheticDb, mcpTool, readableText, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const HUB_HOST = "airlinestarlinktracker.com";
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Alaska's chart at a small scale, with no 737-700 line, as on Dec 1, 2026.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "2"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];
const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-2))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 17) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

function seedRoster(d: Database, type: string, n: number, prefix: string): void {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, 'mainline', 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now);
}

function name(d: Database, tail: string, aircraft = "Boeing 737 MAX 8"): void {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES (?, 'Starlink', ?, ?, 'Alaska Airlines', 'mainline', 'Starlink', 'AS')`
  ).run(aircraft, day(-60), tail);
}

/** A traveller's check of the flight: the lookup's write. */
const lookup = (d: Database, tail: string, fn: string, dep: number) =>
  logResolvedAssignments(
    d,
    ["AS"],
    fn,
    [
      {
        tail_number: tail,
        origin: "SEA",
        destination: "LAX",
        departure_time: dep,
        arrival_time: dep + 3 * 3600,
      },
    ],
    now
  );

/** Our own poll of a Starlink tail we follow, as a row the log keeps. */
function polled(d: Database, fn: string, tail: string, dep: number): void {
  d.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen, looked_up)
     VALUES ('AS', ?, ?, 'SEA', 'LAX', ?, 1, ?, ?, ?, ?, 0)`
  ).run(fn, utcDay(dep * 1000), tail, dep, dep + 3 * 3600, now, now);
}

async function fleet(d: Database, opts: { name700?: boolean } = {}): Promise<void> {
  seedRoster(d, "Boeing 737-800", 2, "50");
  seedRoster(d, "Boeing 737 MAX 8", 4, "80");
  seedRoster(d, "Boeing 737-990ER", 3, "40");
  seedRoster(d, "Boeing 737 MAX 9", 5, "90");
  seedRoster(d, "Boeing 737-790", 3, "70");
  name(d, "N800AS");
  name(d, "N801AS");
  if (opts.name700) name(d, "N700AS", "Boeing 737-790");
  await runAlaskaTrackerSync(d, async () => chartHtml());
}

let db: Database;

beforeAll(async () => {
  db = makeSyntheticDb();
  await fleet(db);
  // AS710: three lookups, a 737-700 each time.
  for (const [i, off] of [-9, -5, -2].entries()) lookup(db, `N70${i}AS`, "AS710", at(off));
  // AS720: two 737-700s and two MAX 9s.
  lookup(db, "N700AS", "AS720", at(-6, 18));
  lookup(db, "N701AS", "AS720", at(-4, 18));
  lookup(db, "N900AS", "AS720", at(-3, 18));
  lookup(db, "N901AS", "AS720", at(-1, 18));
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('AS710', 'SEA', 'LAX', 10800, ?, ?, 3)`
  ).run(at(-9), at(-2));
});

afterAll(() => db.close());

const reader = (d = db) => createReaderFactory(d)("AS");
const share = (d: Database, fn: string, ctx = {}) => {
  const a = carrierPrediction(AIRLINES.AS, reader(d), fn, ctx);
  if (a.kind !== "penetration") throw new Error(`no share: ${a.kind}`);
  return a;
};

// Alaska counts 2 of its 5 MAX 9s connected, and we name none of them.
const MAX9_UNNAMED = 2 / 5;

describe("a number flown only on a type the chart leaves out, and we name none of", () => {
  test("reads none, not the band's share", () => {
    const answer = share(db, "AS710");
    expect(isBandShare(answer)).toBe(false);
    expect(answer.pen.pct).toBe(0);
    expect(answer.aircraft?.basis).toBe("logged");
  });

  test("says what each list holds, and never that Alaska's chart counts the type", () => {
    const said = share(db, "AS710").aircraft?.sentence ?? "";
    expect(said).toContain("The 737-700 is on all 3 departures since");
    expect(said).toContain(
      `Alaska's own chart (${formatFactDate(day(-2))}) has no line for the 737-700, and we hold none of Alaska's 3 Boeing 737-700s as having Starlink`
    );
    expect(said).not.toMatch(/counts none of its \d+ Boeing 737-700s/);
  });

  test("quotes no airline count: the zero is ours, not Alaska's", () => {
    expect(share(db, "AS710").aircraft?.count ?? null).toBeNull();
  });

  test("the route board's row reads the same none as the page", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "LAX", { nowSec: now });
    const row = board.flights.find((f) => f.flight_number === "AS710");
    expect(row?.probability).toBe(0);
  });

  test("the flight API and the MCP answer agree with the page", async () => {
    const app = createApp(db);
    const api = await app.dispatch(
      req(`/api/check-any-flight?flight_number=AS710&date=${day(20)}`, HUB_HOST)
    );
    const body = (await api.json()) as Record<string, unknown>;
    expect(body.probability).toBe(0);
    expect(body).not.toHaveProperty("airline_count");

    const page = await app.dispatch(
      req("/check-flight/AS710", AS_HOST, { headers: { Accept: "text/html" } })
    );
    const text = readableText(await page.text()).replace(/<[^>]+>/g, "");
    expect(text).toContain("has no line for the 737-700");
    expect(text).not.toMatch(/counts none of its \d+ Boeing 737-700s/);

    const mcp = await mcpTool(app, AS_HOST, "check_flight", {
      flight_number: "AS710",
      date: day(20),
    });
    expect(mcp.text).toContain("has no line for the 737-700");
  });
});

describe("a mix of types prices only the left-out type at none", () => {
  test("each departure at its type's share: 737-700s none, MAX 9s their own", () => {
    const answer = share(db, "AS720");
    expect(answer.pen.pct).toBeCloseTo((0 + 0 + MAX9_UNNAMED + MAX9_UNNAMED) / 4, 6);
    const said = answer.aircraft?.sentence ?? "";
    expect(said).toContain("has no line for the 737-700");
    expect(said).toContain("counts 2 of its 5 Boeing 737 MAX 9s as connected");
  });

  test("the route board agrees", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "LAX", { nowSec: now });
    expect(board.flights.find((f) => f.flight_number === "AS720")?.probability).toBeCloseTo(
      share(db, "AS720").pen.pct,
      6
    );
  });
});

describe("a 737-700 scheduled on the asked date", () => {
  test("reads none in the same words, and quotes no airline count", () => {
    const answer = share(db, "AS730", {
      scheduled: [{ tail: "N702AS", aircraftType: "Boeing 737-790", equipped: false }],
    });
    expect(answer.pen.pct).toBe(0);
    expect(answer.aircraft?.basis).toBe("scheduled");
    expect(answer.aircraft?.sentence).toContain("has no line for the 737-700");
    expect(answer.aircraft?.count ?? null).toBeNull();
  });
});

describe("none holds only while we name no aircraft of the type", () => {
  test("a 737-700 we name keeps the band's pricing, since that one can fly it", async () => {
    const d = makeSyntheticDb();
    await fleet(d, { name700: true });
    for (const [i, off] of [-9, -5, -2].entries()) lookup(d, `N70${i + 1}AS`, "AS710", at(off));
    const answer = share(d, "AS710");
    expect(answer.pen.pct).toBeGreaterThan(0);
    expect(answer.aircraft?.sentence ?? "").not.toContain("has no line for the 737-700");
    d.close();
  });
});

describe("a Starlink departure seen never lowers a 737-700 number's odds", () => {
  test("from none, each one raises them", async () => {
    const walk = makeSyntheticDb();
    await fleet(walk);
    lookup(walk, "N700AS", "AS740", at(-9, 12));
    lookup(walk, "N701AS", "AS740", at(-8, 12));
    lookup(walk, "N702AS", "AS740", at(-7, 12));
    const odds = () => share(walk, "AS740").pen.pct;
    const seen = [odds()];
    for (const off of [-6, -5, -4, -3, -2]) {
      polled(walk, "AS740", "N800AS", at(off, 12));
      seen.push(odds());
    }
    expect(seen[0]).toBe(0);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
    walk.close();
  });

  test("a 737-700 lookup turned into a Starlink one raises them too", async () => {
    const offs = [-9, -8, -7, -6];
    const seen: number[] = [];
    for (let k = 0; k <= offs.length; k++) {
      const d = makeSyntheticDb();
      await fleet(d);
      offs.forEach((off, i) => lookup(d, i < k ? "N800AS" : `N70${i % 3}AS`, "AS750", at(off, 12)));
      seen.push(share(d, "AS750").pen.pct);
      d.close();
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
  });
});
