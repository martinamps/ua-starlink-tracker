// A flight page whose answer draws on nothing of the flight's own (its band's
// share, or no history) for a whole week leaves the sitemap and reads
// noindex, follow; it comes back on the read that finds something of its own.
// The wait keeps a number near the two-typed-departures line from going in
// and out of search as planes rotate through the assignment log's 7 days.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { answersNothingOwn, flightEvidence } from "../src/components/check-flight/evidence";
import type { FlightFacts } from "../src/components/check-flight/types";
import { departureLocalDate } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { THIN_PAGE_WAIT_DAYS, recordFlightAnswers } from "../src/database/flight-answers";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { carrierPrediction, isBandShare } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeFreshDb, makeSyntheticDb, req } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const UA_HOST = SITES.united.canonicalHost;
const NOINDEX = '<meta name="robots" content="noindex, follow"';
const day = (offset: number) => utcDay(Date.now() + offset * 86400_000);
const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-9 MAX", "2", "3"],
];
const chartHtml = () =>
  `<p>This chart was last updated on ${newsroom(day(-2))}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 17) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;
const SEA_LAX: [string, string] = ["SEA", "LAX"];

function seedRoster(d: Database, type: string, n: number, prefix: string, fleet: string): void {
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  for (let i = 0; i < n; i++) q.run(`N${prefix}${i}AS`, type, now, now, fleet);
}

function log(d: Database, fn: string, tail: string, dep: number, pair = SEA_LAX): void {
  d.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('AS', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + 3 * 3600,
    now,
    now
  );
}

/** Seen often enough that the sitemap lists the number. */
function routeSeen(d: Database, fn: string, [o, dst] = SEA_LAX): void {
  d.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 10800, ?, ?, 3)`
  ).run(fn, o, dst, at(-3), at(-1));
}

function checked(d: Database, fn: string, tail: string, starlink: boolean, when: number): void {
  d.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', ?, 1, 'UA')`
  ).run(tail, when, starlink ? 1 : 0, starlink ? "Starlink" : "Panasonic", fn);
}

function seed(d: Database): void {
  seedRoster(d, "Embraer E175LR", 3, "60", "horizon");
  seedRoster(d, "Boeing 737 MAX 8", 4, "80", "mainline");
  seedRoster(d, "Boeing 737 MAX 9", 5, "90", "mainline");
  // AS500: one typed departure, still ahead: nothing held to date, so the
  // band's share stands. (One already flown on none of ours would be its own
  // answer: the band among the aircraft we don't name, and says so.)
  log(d, "AS500", "N903AS", at(4, 21));
  // AS700: two typed departures, so the aircraft that fly it answer.
  log(d, "AS700", "N802AS", at(-2, 16));
  log(d, "AS700", "N803AS", at(-1, 16));
  for (const fn of ["AS500", "AS700"]) routeSeen(d, fn);
  // AS850: Hawaiian's Airbus jets, every one with Starlink.
  routeSeen(d, "AS850", ["SEA", "HNL"]);
  // UA8100: seen on United routes, nothing known of it.
  routeSeen(d, "UA8100", ["AUS", "EWR"]);
  // UA1: its own Wi-Fi checks.
  routeSeen(d, "UA1", ["SFO", "EWR"]);
  checked(d, "UA1", "N37501", true, at(-2));
  checked(d, "UA1", "N37502", false, at(-1));
}

function facts(over: Partial<FlightFacts> = {}): FlightFacts {
  return {
    flightNumber: "AS1416",
    airlineName: "Alaska",
    observedTotal: 0,
    observedStarlink: 0,
    prediction: null,
    typeRule: null,
    aircraftTypes: [],
    lastStarlink: null,
    routes: [],
    upcoming: [],
    siblings: [],
    ...over,
  };
}

describe("what a flight page's answer is drawn from", () => {
  const band = { probability: 36 / 244, label: "Mainline (737/787)" };

  test("a band share, whoever counted it, is the band's and answers nothing own", () => {
    for (const fleetWide of [
      { per: "Alaska", asOf: "2026-12-01" },
      { per: null, asOf: null },
    ] as const) {
      const f = facts({ typeRule: { ...band, fleetWide } });
      expect(flightEvidence(f)).toBe("band");
      expect(answersNothingOwn(f)).toBe(true);
    }
  });

  test("a fixed band's yes or no settles the number, and stays", () => {
    for (const probability of [1, 0]) {
      const f = facts({
        flightNumber: "AS850",
        typeRule: { probability, label: "Hawaiian-operated", fleetWide: { per: null, asOf: null } },
      });
      expect(flightEvidence(f)).toBe("settled");
      expect(answersNothingOwn(f)).toBe(false);
    }
  });

  test("no history at all is none", () => {
    const f = facts({ flightNumber: "UA8100", airlineName: "United" });
    expect(flightEvidence(f)).toBe("none");
    expect(answersNothingOwn(f)).toBe(true);
    // A cold prior counts no departures of the number's own.
    const cold = facts({
      flightNumber: "UA8100",
      prediction: { probability: 0.3, n_observations: 0, confidence: "low" },
    });
    expect(flightEvidence(cold)).toBe("none");
  });

  test("the aircraft logged on it, its model, its checks or a named plane are its own", () => {
    const own = [
      facts({ typeRule: { ...band, aircraft: "The 737 MAX 8 is on both departures." } }),
      facts({ prediction: { probability: 0.4, n_observations: 12, confidence: "medium" } }),
      facts({ observedTotal: 3, observedStarlink: 1 }),
      facts({
        typeRule: { ...band, fleetWide: { per: "Alaska", asOf: "2026-12-01" } },
        nextAssigned: {
          hasStarlink: false,
          verified: true,
          tail: "N903AS",
          aircraft: "Boeing 737 MAX 9",
          wifi: "non-Starlink",
          origin: "SEA",
          destination: "LAX",
          departure: now + 3600,
          departureZone: "America/Los_Angeles",
          seenAt: now,
        },
      }),
    ];
    for (const f of own) {
      expect(flightEvidence(f)).toBe("own");
      expect(answersNothingOwn(f)).toBe(false);
    }
  });
});

describe("the wait before a page leaves search", () => {
  const db = makeFreshDb();
  afterAll(() => db.close());
  const thinSince = (fn: string) =>
    (
      db
        .query(
          "SELECT thin_since FROM flight_page_answers WHERE airline = 'AS' AND flight_number = ?"
        )
        .get(fn) as { thin_since: number | null } | null
    )?.thin_since;
  const t0 = 1_800_000_000;

  test("the first thin read starts it, later ones keep its start, any own read clears it", () => {
    recordFlightAnswers(db, "AS", [{ flight_number: "AS500", answer: "a", thin: true }], t0);
    expect(thinSince("AS500")).toBe(t0);
    recordFlightAnswers(db, "AS", [{ flight_number: "AS500", answer: "a", thin: true }], t0 + 3600);
    recordFlightAnswers(db, "AS", [{ flight_number: "AS500", answer: "b", thin: true }], t0 + 7200);
    expect(thinSince("AS500")).toBe(t0);
    recordFlightAnswers(
      db,
      "AS",
      [{ flight_number: "AS500", answer: "b", thin: false }],
      t0 + 9000
    );
    expect(thinSince("AS500")).toBeNull();
    recordFlightAnswers(db, "AS", [{ flight_number: "AS500", answer: "c", thin: true }], t0 + 9999);
    expect(thinSince("AS500")).toBe(t0 + 9999);
  });

  test("a page whose answer has its own evidence starts none", () => {
    recordFlightAnswers(db, "AS", [{ flight_number: "AS700", answer: "a", thin: false }], t0);
    expect(thinSince("AS700")).toBeNull();
  });

  test("the wait is one assignment-log window", () => {
    expect(THIN_PAGE_WAIT_DAYS).toBe(7);
  });
});

describe("flight pages that answer nothing of their own, on Alaska's and United's sites", () => {
  let db: Database;
  beforeAll(async () => {
    db = makeSyntheticDb();
    seed(db);
    await runAlaskaTrackerSync(db, async () => chartHtml());
  });
  afterAll(() => db.close());

  const get = (path: string, host: string) =>
    createApp(db).dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  const page = async (path: string, host: string) => {
    const res = await get(path, host);
    expect(res.status).toBe(200);
    return res.text();
  };
  const listed = async (host: string) => {
    const xml = await (await get("/sitemap.xml", host)).text();
    return new Set(
      [...xml.matchAll(/<loc>https:\/\/[^/]+\/check-flight\/([^<]+)<\/loc>/g)].map((m) => m[1])
    );
  };
  const age = (days: number) =>
    db.run(
      `UPDATE flight_page_answers SET thin_since = thin_since - ${days * DAY_SEC}
       WHERE thin_since IS NOT NULL`
    );
  const thinSince = (airline: string, fn: string) =>
    (
      db
        .query("SELECT thin_since FROM flight_page_answers WHERE airline = ? AND flight_number = ?")
        .get(airline, fn) as { thin_since: number | null } | null
    )?.thin_since;

  test("an Alaska 737/787 number with no departure held to date answers by its band", () => {
    const reader = createReaderFactory(db)("AS");
    expect(isBandShare(carrierPrediction(AIRLINES.AS, reader, "AS500"))).toBe(true);
    expect(isBandShare(carrierPrediction(AIRLINES.AS, reader, "AS700"))).toBe(false);
  });

  test("before a whole week on the band line every page stays listed and indexed", async () => {
    await createApp(db).recordFlightAnswers();
    expect(thinSince("AS", "AS500")).not.toBeNull();
    expect(thinSince("UA", "UA8100")).not.toBeNull();
    for (const [airline, fn] of [
      ["AS", "AS700"],
      ["AS", "AS850"],
      ["UA", "UA1"],
    ]) {
      expect(thinSince(airline, fn)).toBeNull();
    }
    age(THIN_PAGE_WAIT_DAYS - 1);
    expect([...(await listed(AS_HOST))].sort()).toEqual(["AS500", "AS700", "AS850"]);
    expect(await listed(UA_HOST)).toEqual(new Set(["UA1", "UA8100"]));
    expect(await page("/check-flight/AS500", AS_HOST)).not.toContain(NOINDEX);
  });

  test("after it, the band and no-history pages go noindex, follow and leave the sitemap", async () => {
    age(2);
    // The hourly pass keeps each wait's start.
    await createApp(db).recordFlightAnswers();
    expect([...(await listed(AS_HOST))].sort()).toEqual(["AS700", "AS850"]);
    expect(await listed(UA_HOST)).toEqual(new Set(["UA1"]));
    for (const [path, host] of [
      ["/check-flight/AS500", AS_HOST],
      ["/check-flight/UA8100", UA_HOST],
    ]) {
      const html = await page(path, host);
      expect(html).toContain(NOINDEX);
      expect(html).not.toContain('"FAQPage"');
      // Still served and answering: only search is told to pass it over.
      expect(html).toContain("<h1");
    }
  });

  test("a fixed band's yes, a number's own aircraft and United's checked flights stay indexed", async () => {
    for (const [path, host] of [
      ["/check-flight/AS850", AS_HOST],
      ["/check-flight/AS700", AS_HOST],
      ["/check-flight/UA1", UA_HOST],
    ]) {
      const html = await page(path, host);
      expect(html).toContain('<meta name="robots" content="index, follow"');
    }
  });

  test("a dated page of a thin flight keeps its own rule", async () => {
    const html = await page(`/check-flight/AS500/${day(-1)}`, AS_HOST);
    expect(html).not.toContain(NOINDEX);
  });

  test("a page that gains its own evidence indexes at once, and is listed after the next pass", async () => {
    log(db, "AS500", "N904AS", at(-2, 21));
    expect(
      isBandShare(carrierPrediction(AIRLINES.AS, createReaderFactory(db)("AS"), "AS500"))
    ).toBe(false);
    expect(await page("/check-flight/AS500", AS_HOST)).not.toContain(NOINDEX);
    await createApp(db).recordFlightAnswers();
    expect(thinSince("AS", "AS500")).toBeNull();
    expect(await listed(AS_HOST)).toContain("AS500");
  });

  test("no stored start, as from before the column, keeps a thin page listed and indexed", async () => {
    db.run("UPDATE flight_page_answers SET thin_since = NULL WHERE flight_number = 'UA8100'");
    expect(await listed(UA_HOST)).toContain("UA8100");
    expect(await page("/check-flight/UA8100", UA_HOST)).not.toContain(NOINDEX);
  });
});
