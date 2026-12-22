/**
 * Hawaiian's 100% rests on a Hawaiian Airbus seen on the pair, not on the two
 * airports.
 *
 * Seen live on 22 Dec: the hub compare answered "Hawaiian Airlines, 100%" for
 * Kona-Seattle and Kahului-San Diego, which only Alaska's 737s fly. The rule
 * says yes for any pair with one end in Hawaii, and the only check was that
 * Hawaiian serves each airport. Its Airbuses fly under Alaska's numbers, so
 * the sightings are read by the plane. Alaska's line answers for the same
 * planes under its own numbers, so its Hawaiian-operated band rests on the rule
 * too.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  carrierRouteAnswer,
  compareRoute,
  compareRouteForAirline,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFlight, addPlane, jsonOf, makeFreshDb, mcpTool, req } from "./helpers";
import { plain } from "./target-fixture";

const HA = AIRLINES.HA;
const YES = "All Hawaiian A330/A321neo have Starlink";

describe("Hawaiian's route rule needs its Airbus seen on the pair", () => {
  const now = unixNow();
  let db: Database;
  const reader = () => createReaderFactory(db)("HA");
  const compare = (o: string, d: string) => compareRouteForAirline(HA, reader(), o, d);

  function roster(tail: string, type: string, airline: string, starlink: boolean) {
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source,
         first_seen_at, last_seen_at, starlink_status, airline)
       VALUES (?, ?, 'mainline', 'test', 1, 1, ?, ?)`
    ).run(tail, type, starlink ? "confirmed" : "negative", airline);
    if (starlink) addPlane(db, tail, "Starlink", { aircraft: type, airline });
  }

  function seen(
    o: string,
    d: string,
    daysAgo: number,
    {
      table = "flight_assignment_log",
      tail = "N380HA",
      airline = "HA",
      number = "AS810",
      withdrawn = false,
    } = {}
  ) {
    const dep = now - daysAgo * DAY_SEC;
    db.query(
      `INSERT INTO ${table}
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen, withdrawn_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
    ).run(
      airline,
      number,
      departureLocalDate(o, dep),
      o,
      d,
      tail,
      dep,
      dep + 5 * 3600,
      dep,
      dep,
      withdrawn ? dep : null
    );
  }
  const flown = (o: string, d: string, daysAgo: number) =>
    seen(o, d, daysAgo, { table: "flown_assignments" });
  const cached = (fn: string, o: string, d: string, daysAgo: number, durationSec: number) =>
    db
      .query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec,
           first_seen_at, last_seen_at, seen_count) VALUES (?, ?, ?, ?, ?, ?, 5)`
      )
      .run(fn, o, d, durationSec, now - 200 * DAY_SEC, now - daysAgo * DAY_SEC);

  function expectYes(o: string, d: string, reason = YES) {
    for (const r of [compare(o, d), carrierRouteAnswer(HA, reader(), o, d)]) {
      expect(r).toMatchObject({ kind: "type_rule", probability: 1, reason });
    }
  }
  function expectNothing(o: string, d: string) {
    expect(compare(o, d)).toMatchObject({ kind: "no_data", probability: -1, reason: "" });
    expect(carrierRouteAnswer(HA, reader(), o, d)).toBeNull();
  }

  beforeEach(() => {
    db?.close();
    db = makeFreshDb();
    roster("N380HA", "Airbus A330-243", "HA", true);
    roster("N475HA", "Boeing 717-22A", "HA", false);
    roster("N983AK", "Boeing 737-9 MAX", "AS", true);
    // Hawaiian serves both ends of Kona-Seattle, but not the pair.
    for (const daysAgo of [2, 4]) {
      seen("KOA", "LAX", daysAgo);
      seen("HNL", "SEA", daysAgo);
    }
  });
  afterAll(() => db.close());

  test("both airports served, the pair never flown: no line, either way round", () => {
    expectNothing("KOA", "SEA");
    expectNothing("SEA", "KOA");
  });

  test("seen on two days this week: yes, whichever way it was seen", () => {
    expectYes("KOA", "LAX");
    expectYes("LAX", "KOA");
    seen("OGG", "SFO", 1);
    seen("SFO", "OGG", 3);
    expectYes("OGG", "SFO");
  });

  test("a schedule read is enough: the updater logs what it stores", () => {
    updateFlights(
      db,
      "N380HA",
      [1, 2].map((days) => ({
        flight_number: "AS883",
        departure_airport: "LIH",
        arrival_airport: "SAN",
        departure_time: now + days * DAY_SEC,
        arrival_time: now + days * DAY_SEC + 5 * 3600,
      }))
    );
    expectYes("LIH", "SAN");
  });

  test("one day only, a diversion or a swap: no line", () => {
    seen("KOA", "SEA", 3);
    expectNothing("KOA", "SEA");
  });

  test("a gap in this week's reads keeps the yes, and says so", () => {
    flown("LIH", "LAX", 10);
    flown("LAX", "LIH", 12);
    expectYes("LIH", "LAX", `${YES} · no flight seen this week`);
  });

  test("a pair handed over a month ago loses the yes, and gets it back when scheduled", () => {
    flown("HNL", "SLC", 40);
    flown("SLC", "HNL", 43);
    expectNothing("HNL", "SLC");
    seen("HNL", "SLC", -1);
    seen("SLC", "HNL", -3);
    expectYes("HNL", "SLC");
  });

  test("a sighting survives its move out of the log's week", () => {
    seen("HNL", "PPT", 9);
    seen("PPT", "HNL", 16);
    pruneAssignmentLog(db, now);
    expectYes("HNL", "PPT", `${YES} · no flight seen this week`);
  });

  test("other planes and assignments taken back are no sighting", () => {
    for (const daysAgo of [1, 2, 3]) {
      seen("KOA", "SEA", daysAgo, { tail: "N983AK", airline: "AS" });
      seen("OGG", "SAN", daysAgo, { withdrawn: true });
      seen("LIH", "SEA", daysAgo, { tail: "N475HA" });
    }
    expectNothing("KOA", "SEA");
    expectNothing("OGG", "SAN");
    expectNothing("LIH", "SEA");
  });

  test("a feed that stopped weeks ago ages nothing out", () => {
    db.query("DELETE FROM flight_assignment_log").run();
    addFlight(db, "N380HA", "AS810", "HNL", now - 40 * DAY_SEC, {
      arrivalAirport: "LAX",
      airline: "HA",
    });
    seen("HNL", "LAX", 40);
    seen("LAX", "HNL", 43);
    expectYes("HNL", "LAX");
  });

  test("interisland stays a no with no 717 seen, and mainland pairs stay empty", () => {
    addFlight(db, "N380HA", "AS837", "KOA", now, { arrivalAirport: "HNL", airline: "HA" });
    for (const r of [compare("HNL", "KOA"), carrierRouteAnswer(HA, reader(), "OGG", "LIH")]) {
      expect(r).toMatchObject({ kind: "type_rule", probability: 0 });
      expect(r?.reason).toContain("717");
    }
    expectNothing("LAX", "SEA");
  });

  describe("Alaska's line follows the same rule for its Hawaiian-operated flights", () => {
    const AS = AIRLINES.AS;
    const alaska = () => createReaderFactory(db)("AS");
    const bands = (o: string, d: string) =>
      compareRouteForAirline(AS, alaska(), o, d)?.breakdown.map((b) => b.key);

    test("its Airbuses fly the pair, this week or in the 30 days: the band stays", () => {
      expect(bands("KOA", "LAX")).toContain("hawaiian_metal");
      flown("LIH", "LAX", 10);
      flown("LAX", "LIH", 12);
      expect(bands("LIH", "LAX")).toContain("hawaiian_metal");
    });

    test("an old AS800 number on a pair they left: no Hawaiian-operated 100%", () => {
      cached("AS851", "LIH", "OAK", 60, 5 * 3600);
      flown("LIH", "OAK", 60);
      flown("OAK", "LIH", 62);
      expect(compareRouteForAirline(AS, alaska(), "LIH", "OAK")).toMatchObject({
        kind: "no_data",
        breakdown: [],
      });
    });

    test("an Airbus ferried between two islands is not the island flight", () => {
      for (const daysAgo of [1, 3, 5]) seen("HNL", "OGG", daysAgo);
      cached("AS1055", "HNL", "OGG", 20, 45 * 60);
      expect(compareRouteForAirline(AS, alaska(), "HNL", "OGG")).toMatchObject({
        kind: "observed_single",
        probability: 0,
        breakdown: [{ key: "hawaiian_interisland" }],
      });
    });

    test("nor one ferried between two mainland cities, and Alaska's own jets still count", () => {
      for (const daysAgo of [1, 3]) seen("LAX", "SMF", daysAgo);
      seen("LAX", "SMF", 2, { tail: "N983AK", airline: "AS", number: "AS1234" });
      expect(bands("LAX", "SMF")).toEqual(["mainline"]);
    });

    test("the compare API, both assistants and Alaska's planner follow", async () => {
      const app = createApp(db);
      const hub = SITES.airline.canonicalHost;
      const as = SITES.alaska.canonicalHost;
      cached("AS851", "LIH", "OAK", 60, 5 * 3600);
      const answers = async (origin: string, destination: string) => [
        JSON.stringify(
          await jsonOf(app, `/api/compare-route?origin=${origin}&destination=${destination}`, hub)
        ),
        (await mcpTool(app, as, "predict_route_starlink", { origin, destination })).text,
      ];
      for (const said of await answers("KOA", "LAX")) expect(said).toContain("Hawaiian-operated");
      for (const said of await answers("LIH", "OAK")) {
        expect(said).not.toContain("Hawaiian-operated");
        expect(said).not.toContain("100%");
      }
      const plan = JSON.stringify(
        await jsonOf(app, "/api/plan-route?origin=LIH&destination=OAK", as)
      );
      expect(plan).toContain("determined by aircraft type");
      const { text } = await mcpTool(app, hub, "predict_route_starlink", {
        origin: "LIH",
        destination: "OAK",
      });
      expect(text).not.toContain("100%");
    });
  });

  describe("a number of theirs asked for a pair they don't fly", () => {
    const date = new Date((now + 20 * DAY_SEC) * 1000).toISOString().slice(0, 10);
    const ask = (host: string, path: string, leg: string, fn = "AS851") =>
      jsonOf(createApp(db), `${path}?flight_number=${fn}&date=${date}${leg}`, host);
    const hub = SITES.airline.canonicalHost;
    const as = SITES.alaska.canonicalHost;
    const LIH_OAK = "&origin=LIH&destination=OAK";

    test("both flight answers give no figure, and say why", async () => {
      for (const body of [
        await ask(hub, "/api/check-any-flight", LIH_OAK),
        await ask(as, "/api/check-flight", LIH_OAK),
      ]) {
        const said = JSON.stringify(body);
        expect(body).toMatchObject({ hasStarlink: null, confidence: "type", flights: [] });
        expect(said).not.toContain("100%");
        expect(said).not.toContain('"probability":1');
        expect(said).toContain("can't confirm that one flies LIH-OAK");
      }
    });

    test("the assistant tool and the flight's page follow", async () => {
      const app = createApp(db);
      const { text } = await mcpTool(app, as, "check_flight", {
        flight_number: "AS851",
        date,
        origin: "LIH",
        destination: "OAK",
      });
      expect(text).toContain("can't confirm that one flies LIH-OAK");
      expect(text).not.toContain("100%");
      // The page opens on a leg only where the number has it on record.
      cached("AS851", "LIH", "OAK", 60, 5 * 3600);
      cached("AS810", "KOA", "LAX", 1, 5 * 3600);
      const page = async (fn: string, leg: string) =>
        plain(await (await app.dispatch(req(`/check-flight/${fn}?${leg}`, as))).text());
      const old = await page("AS851", "origin=LIH&destination=OAK");
      expect(old).toContain("can't confirm that one flies LIH-OAK");
      expect(old).not.toContain("Yes");
      expect(await page("AS810", "origin=KOA&destination=LAX")).not.toContain("can't confirm");
    });

    test("a pair they fly, no pair, or one end of it: the answer it had", async () => {
      for (const leg of ["&origin=KOA&destination=LAX", "", "&origin=LIH"]) {
        expect(await ask(hub, "/api/check-any-flight", leg)).toMatchObject({ probability: 1 });
      }
    });

    test("the number itself seen on the pair on their Airbus, once: it stands", async () => {
      seen("LIH", "OAK", 3, { number: "AS851" });
      expect(await ask(hub, "/api/check-any-flight", LIH_OAK)).toMatchObject({ probability: 1 });
      // Another number seen there once is a diversion, not this flight.
      const other = await ask(hub, "/api/check-any-flight", LIH_OAK, "AS852");
      expect(other.probability).toBeUndefined();
    });

    test("their plane on the day answers for itself, whatever the pair", async () => {
      const near = departureLocalDate("LIH", now + DAY_SEC);
      seen("LIH", "OAK", -1, { number: "AS851", tail: "N475HA" });
      const body = await jsonOf(
        createApp(db),
        `/api/check-any-flight?flight_number=AS851&date=${near}${LIH_OAK}`,
        hub
      );
      expect(JSON.stringify(body)).toContain("N475HA");
    });
  });

  test("the compare API and the assistant route tool follow", async () => {
    const app = createApp(db);
    const hub = SITES.airline.canonicalHost;
    const ha = SITES.hawaiian.canonicalHost;
    const lines = async (o: string, d: string) =>
      (
        (await jsonOf(app, `/api/compare-route?origin=${o}&destination=${d}`, hub)) as {
          results: { airline: string; kind: string; probability: number }[];
        }
      ).results.filter((r) => r.airline === "HA");
    expect(await lines("KOA", "LAX")).toMatchObject([{ kind: "type_rule", probability: 1 }]);
    // Alaska's own flight on the pair is what keeps the answer from being empty.
    for (const daysAgo of [1, 2]) {
      seen("KOA", "SEA", daysAgo, { tail: "N983AK", airline: "AS" });
    }
    expect(compareRoute(createReaderFactory(db), "KOA", "SEA").length).toBeGreaterThan(0);
    expect(await lines("KOA", "SEA")).toMatchObject([{ kind: "no_data", probability: -1 }]);

    const ask = async (host: string, origin: string, destination: string) =>
      (await mcpTool(app, host, "predict_route_starlink", { origin, destination })).text;
    expect(await ask(hub, "KOA", "LAX")).toContain(YES);
    expect(await ask(hub, "KOA", "SEA")).toContain("**Hawaiian Airlines**: no route data yet");
    expect(await ask(ha, "KOA", "LAX")).toContain(YES);
    expect(await ask(ha, "KOA", "SEA")).not.toContain("100%");
  });
});
