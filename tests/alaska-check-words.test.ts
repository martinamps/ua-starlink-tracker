/**
 * alaskaair.com shows which aircraft flies a flight and never its Wi-Fi, so on
 * Alaska's and Hawaiian's pages nothing may be counted as, or said to rest on,
 * a Wi-Fi check. United's check does read the Wi-Fi, and keeps those words.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import {
  aircraftOnlySite,
  starlinkBasis,
  wholeStarlinkTypes,
} from "../src/airlines/starlink-basis";
import { buildAirportBoard } from "../src/api/airport-board";
import { type DayLeg, otherLegsClauses } from "../src/client/flight-answer";
import { sightingsAnswer, sightingsShort } from "../src/components/check-flight/sightings";
import { utcDay } from "../src/database/chart-bounds";
import { replaceFleetProgress } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeSyntheticDb } from "./helpers";

const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);
const DATE = new Date((NOW + DAY) * 1000).toISOString().slice(0, 10);
const DEP = Math.floor(Date.parse(`${DATE}T20:00:00Z`) / 1000);
const HOST = {
  AS: "alaskastarlinktracker.com",
  HA: "hawaiianstarlinktracker.com",
  UA: "unitedstarlinktracker.com",
  HUB: "airlinestarlinktracker.com",
};

let db: Database;
let app: ReturnType<typeof createApp>;

function route(fn: string, origin: string, destination: string): void {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 10800, ?, ?, 5)`
  ).run(fn, origin, destination, NOW - 9 * DAY, NOW - DAY);
}

/** A reading as each airline's verifier logs it. */
function read(airline: "AS" | "HA" | "UA", fn: string, tail: string, type: string, wifi: string) {
  return (daysAgo: number) =>
    db
      .query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        tail,
        airline === "UA" ? "united" : "alaska",
        NOW - daysAgo * DAY,
        wifi === "Starlink" ? 1 : 0,
        wifi,
        type,
        fn,
        airline
      );
}

const plane = (airline: string, tail: string, aircraftType: string, verified = false) => {
  addFleet(db, tail, verified ? "confirmed" : "unknown", {
    airline,
    aircraftType,
    verifiedWifi: verified ? "Starlink" : null,
    verifiedAt: NOW - 3 * DAY,
  });
  addPlane(db, tail, verified && airline === "UA" ? "Starlink" : null, {
    airline,
    aircraft: aircraftType,
  });
};

beforeAll(() => {
  db = makeSyntheticDb();
  plane("AS", "N640QX", "Embraer E175LR", true);
  plane("AS", "N800AS", "Boeing 737 MAX 8");
  // Listed with the list's own "Starlink" stored on it, as the live MAX 8s are.
  addFleet(db, "N801AS", "unknown", { airline: "AS", aircraftType: "Boeing 737 MAX 8" });
  addPlane(db, "N801AS", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 8" });
  plane("HA", "N380HA", "Airbus A330-243", true);
  plane("UA", "N3001", "Boeing 737-900", true);
  addFleet(db, "N900AS", "unknown", { airline: "AS", aircraftType: "Boeing 737 MAX 9" });
  addFleet(db, "N480HA", "negative", {
    airline: "HA",
    aircraftType: "Boeing 717-22A",
    verifiedWifi: "None",
  });

  // Named on a departure: by its type, by our list, and beside one unlisted.
  for (const [fn, tail, from, to, airline, dep] of [
    ["AS2106", "N640QX", "RDM", "SAN", "AS", DEP],
    ["AS330", "N800AS", "SEA", "SFO", "AS", DEP],
    ["AS331", "N801AS", "SEA", "SFO", "AS", DEP],
    ["AS2300", "N640QX", "SEA", "BOI", "AS", DEP],
    ["AS2300", "N900AS", "BOI", "LAX", "AS", DEP + 4 * 3600],
    ["HA50", "N380HA", "SEA", "HNL", "HA", DEP],
    ["HA201", "N480HA", "HNL", "OGG", "HA", DEP],
    ["UA1001", "N3001", "SFO", "DEN", "UA", DEP],
  ] as const) {
    addFlight(db, tail, fn, from, dep, { airline, arrivalAirport: to, lastUpdated: NOW });
    route(fn, from, to);
  }
  // Known only from what we read of earlier days.
  for (const [fn, from, to] of [
    ["AS9001", "SEA", "PDX"],
    ["HA51", "SEA", "HNL"],
    ["HA60", "HNL", "LAX"],
    ["UA1003", "SFO", "DEN"],
  ])
    route(fn, from, to);
  for (const d of [3, 6]) read("AS", "AS9001", "N640QX", "E75L", "Starlink")(d);
  for (const d of [3, 6, 9]) read("AS", "AS2106", "N640QX", "E75L", "Starlink")(d);
  for (const d of [3, 6, 9]) read("HA", "HA51", "N380HA", "A332", "Starlink")(d);
  for (const d of [3, 6, 9]) read("HA", "HA201", "N480HA", "717", "None")(d);
  read("HA", "HA60", "N380HA", "A332", "Starlink")(4);
  read("HA", "HA60", "N480HA", "717", "None")(8);
  read("UA", "UA1003", "N3001", "Boeing 737-900", "Starlink")(3);
  read("UA", "UA1003", "N3002", "Boeing 737-900", "Viasat")(6);
  app = createApp(db);
});
afterAll(() => db.close());

const decode = (s: string) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** A page as it reads, with its descriptions and structured data; what only a
 * screen reader hears is in the text too. */
async function textOf(host: string, path: string): Promise<string> {
  const { status, text } = await bodyOf(app, path, host);
  expect(status, path).toBe(200);
  const metas = [...text.matchAll(/<meta [^>]*content="([^"]*)"/g)].map((m) => m[1]);
  const ld = [...text.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
  const body = text.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, "");
  return decode([body, ...metas, ...ld.map((m) => m[1])].join("\n")).replace(/\s+/g, " ");
}

/** Words that only an airline whose Wi-Fi we read may use. */
const CLAIMS_A_CHECK =
  /Wi-Fi checks|aircraft checks|aircraft we checked|not (yet )?verified|not verified yet|, verified\)|haven['’]t checked|Not checked yet|confirmed on (that plane|flights|a flight)|Checked but not settled/i;

const FLIGHTS = {
  [HOST.AS]: ["AS2106", "AS330", "AS331", "AS2300", "AS9001"],
  [HOST.HA]: ["HA50", "HA51", "HA201", "HA60"],
  [HOST.HUB]: ["HA50"],
};

describe("no page counts a Wi-Fi check where the airline's site shows no Wi-Fi", () => {
  for (const [host, numbers] of Object.entries(FLIGHTS)) {
    for (const fn of numbers) {
      test(`${host}: ${fn}, on no date and on its date`, async () => {
        for (const path of [`/check-flight/${fn}`, `/check-flight/${fn}/${DATE}`]) {
          expect(await textOf(host, path), path).not.toMatch(CLAIMS_A_CHECK);
        }
      });
    }
  }

  test("Alaska's fleet, type, tail and route pages", async () => {
    for (const path of [
      "/fleet",
      "/fleet/e175",
      "/fleet/N640QX",
      "/route-planner/RDM/SAN",
      "/route-planner/SEA/SFO",
    ]) {
      expect(await textOf(HOST.AS, path), path).not.toMatch(CLAIMS_A_CHECK);
    }
  });

  test("Hawaiian's fleet page", async () => {
    expect(await textOf(HOST.HA, "/fleet")).not.toMatch(CLAIMS_A_CHECK);
  });
});

describe("they say what was read instead", () => {
  test("a yes says whether the type or our list stands behind it", async () => {
    const byType = await textOf(HOST.AS, "/check-flight/AS2106");
    expect(byType).toContain("an E175 (every Alaska E175 has Starlink Wi-Fi)");
    const byList = await textOf(HOST.AS, "/check-flight/AS330");
    expect(byList).toContain("a 737 MAX 8 on our list of Starlink aircraft");
    const hawaiian = await textOf(HOST.HA, "/check-flight/HA50");
    expect(hawaiian).toContain("(every Hawaiian A330 has Starlink Wi-Fi)");
  });

  test("the dated card does too, and names the plane no list has", async () => {
    expect(await textOf(HOST.AS, `/check-flight/AS2106/${DATE}`)).toContain(
      "(N640QX, every Alaska E175 has it)"
    );
    expect(await textOf(HOST.AS, `/check-flight/AS330/${DATE}`)).toContain(
      "(N800AS, listed, not confirmed)"
    );
    expect(await textOf(HOST.AS, `/check-flight/AS2300/${DATE}`)).toContain(
      "N900AS, which isn't on our list of Starlink aircraft"
    );
  });

  test("a word stored by the list never makes a plane verified", async () => {
    expect(await textOf(HOST.AS, `/check-flight/AS331/${DATE}`)).toContain(
      "(N801AS, listed, not confirmed)"
    );
    const board = await bodyOf(app, "/api/route-flights?origin=SEA&destination=SFO", HOST.AS);
    expect(board.text).toContain("N801AS");
    expect(board.text).not.toContain('"verified"');
    const airport = buildAirportBoard(AIRLINES.AS, createReaderFactory(db)("AS"), "SEA");
    const named = airport.departures.find((d) => d.tail_number === "N801AS");
    expect(named?.starlink).toBe("listed");
  });

  test("the history counts sightings of a type, and says the site shows no Wi-Fi", async () => {
    const text = await textOf(HOST.AS, "/check-flight/AS2106");
    expect(text).toMatch(/Since [^:]+, seen 3 times on an aircraft with Starlink \(last N640QX, /);
    expect(text).toContain("We go by the aircraft's type: alaskaair.com doesn't show its Wi-Fi.");
    expect(await textOf(HOST.HA, "/check-flight/HA60")).toContain(
      "once on an aircraft with Starlink and once on one without it"
    );
  });

  test("Alaska's type page names planes, and confirms none", async () => {
    const text = await textOf(HOST.AS, "/fleet/e175");
    expect(text).toMatch(/by tail/);
    expect(text).not.toMatch(/we['’]ve confirmed/i);
  });

  test("the feed says a plane joined our list, not that Starlink was observed", async () => {
    const { status, text } = await bodyOf(app, "/feed.xml", HOST.AS);
    expect(status).toBe(200);
    expect(text).toContain("list of Starlink aircraft");
    expect(text).not.toMatch(/observed|checks settled/);
  });
});

describe("United keeps its words", () => {
  test("its checks are counted, and its plane is verified", async () => {
    expect(await textOf(HOST.UA, "/check-flight/UA1003")).toMatch(
      /Starlink found in 1 of 2 Wi-Fi checks/
    );
    expect(await textOf(HOST.UA, `/check-flight/UA1001/${DATE}`)).toContain("(N3001, verified)");
    expect(aircraftOnlySite(AIRLINES.UA)).toBeNull();
    expect(starlinkBasis(AIRLINES.UA, "Embraer E175", [])).toBeNull();
    expect(wholeStarlinkTypes(AIRLINES.UA, [])).toBeNull();
  });

  test("another leg's clause is the assistants' text too: unchanged unless asked", () => {
    const leg: DayLeg = {
      origin: "BOI",
      destination: "LAX",
      departure_time: DEP,
      tail: "N900AS",
      starlink: null,
      dated: true,
    };
    expect(otherLegsClauses([leg], NOW)).toContain("N900AS, which we haven't checked");
  });
});

describe("the basis follows each airline's own rule", () => {
  test("a whole type for Alaska and its partner Hawaiian, the list for the rest", () => {
    const whole = wholeStarlinkTypes(AIRLINES.AS, []) ?? {};
    expect(Object.keys(whole).length).toBeGreaterThan(0);
    for (const cfg of [AIRLINES.AS, AIRLINES.HA]) {
      for (const type of ["Embraer E175LR", "Airbus A330-243", "Boeing 737 MAX 8", null]) {
        const always = !!type && cfg.typeDeterministicWifi?.(type) === "confirmed";
        expect(starlinkBasis(cfg, type, [])?.by, `${cfg.code} ${type}`).toBe(
          always ? "type" : "list"
        );
      }
    }
  });

  // One roster E175 and one A330 stand in for the types; the chart decides.
  test.each([
    ["the airline counts every one we list", 1, 1, true],
    ["we list one more than the airline counts", 0, 0, false],
    ["the airline's own chart has one still to do", 1, 2, false],
  ])("%s: 'every one' is said only of a whole type", async (_what, connected, total, whole) => {
    const row = {
      in_mod: 0,
      verification_needed: 0,
      sheet_updated: utcDay(Date.now() - 5 * 864e5),
    };
    replaceFleetProgress(db, "AS", [
      { segment: "express", type_code: "E175", total, starlink_complete: connected, ...row },
      { segment: "partner", type_code: "332", total, starlink_complete: connected, ...row },
    ]);
    try {
      for (const [host, fn, every] of [
        [HOST.AS, "AS2106", /every Alaska E175 has/],
        [HOST.HA, "HA50", /every Hawaiian A330 has/],
      ] as const) {
        const page = await textOf(host, `/check-flight/${fn}`);
        const dated = await textOf(host, `/check-flight/${fn}/${DATE}`);
        expect(every.test(page), fn).toBe(whole);
        expect(every.test(dated), fn).toBe(whole);
        // Either way the plane keeps its yes: the type's, or our list's "likely".
        expect(dated).toContain(`${whole ? "Yes" : "Likely yes"} — ${fn} on `);
        if (!whole) {
          expect(page).toContain("on our list of Starlink aircraft");
          expect(dated).toContain("listed, not confirmed)");
        }
        for (const text of [page, dated]) expect(text).not.toMatch(/always has Starlink/);
      }
    } finally {
      db.query("DELETE FROM fleet_progress").run();
    }
  });

  test("sightings are counted by kind, never as a share", () => {
    for (const [s, n] of [
      [1, 1],
      [2, 2],
      [7, 7],
      [0, 3],
      [1, 4],
    ]) {
      const counts = { observedStarlink: s, observedTotal: n };
      const texts = [
        sightingsShort(counts),
        ...Object.values(sightingsAnswer({ ...counts, flightNumber: "AS1" })),
      ];
      for (const t of texts) expect(t).not.toMatch(/\d+ of \d+|%|checks?\b/);
    }
  });
});
