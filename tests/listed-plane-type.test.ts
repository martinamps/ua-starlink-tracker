/**
 * A plane on our Starlink list is named by the type its listing stores (the
 * fleet sheet's cell), not by the flight-data lookup's own name for it. The
 * listing's column is declared `aircraft`, and bun:sqlite keys a row by the
 * declared name, so a read that selects a bare `Aircraft` hands back a row
 * with no `Aircraft` key: the type came back undefined and the lookup's name
 * stood in for it, unseen behind the read's declared return type.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { getStarlinkPlaneByTail } from "../src/database/database";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool } from "./helpers";

const HOST = SITES.united.canonicalHost;

// Names no aircraft family matches, so every surface prints them as given.
const SHEET_TYPE = "Testliner 200";
const LOOKUP_NAME = "Lookupliner 900";
const ROSTER_TYPE = "Rosterliner 300";

// The next 20:00 UTC six hours off or more (midday in San Francisco), and the
// same hour five days earlier: a date already over at the airport.
const NOW = Math.floor(Date.now() / 1000);
const DEPARTS = Math.ceil((NOW + 6 * 3600 - 20 * 3600) / 86_400) * 86_400 + 20 * 3600;
const DEPARTS_ON = new Date(DEPARTS * 1000).toISOString().slice(0, 10);
const FLEW = DEPARTS - 5 * 86_400;
const FLEW_ON = new Date(FLEW * 1000).toISOString().slice(0, 10);

function listedPlane(opts: { roster?: string } = {}): Database {
  const db = makeFreshDb();
  addPlane(db, "N555ZZ", "Starlink", { aircraft: SHEET_TYPE });
  if (opts.roster) {
    addFleet(db, "N555ZZ", "confirmed", { aircraftType: opts.roster, verifiedWifi: "Starlink" });
  }
  return db;
}

describe("the read of a listed plane by tail", () => {
  test("returns the listing's stored type under the key its type declares", () => {
    const row = getStarlinkPlaneByTail(listedPlane(), "N555ZZ");
    expect(row).not.toBeNull();
    // The listing's own three, its date and hold, and the shop-exit columns a verdict reads (sql/equipped.ts).
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "Aircraft",
      "OperatedBy",
      "fleet",
      "held",
      "listed_since",
      "shop_exit",
      "shop_exit_at",
      "shop_exit_ends_at",
      "shop_exit_fit_line",
      "shop_exit_flight",
      "shop_exit_station",
      "shop_exit_to",
      "shop_exit_unread_since",
      "verified",
    ]);
    expect(row?.shop_exit).toBe(0);
    expect(row?.Aircraft).toBe(SHEET_TYPE);
    expect(row?.OperatedBy).toBe("United Airlines");
    expect(row?.fleet).toBe("mainline");
  });

  test("an unlisted tail reads null", () => {
    expect(getStarlinkPlaneByTail(listedPlane(), "N000ZZ")).toBeNull();
  });
});

describe("a listed plane the lookup finds is named by its stored type", () => {
  beforeAll(() => {
    setAssignmentFetcher(async () => [
      {
        origin: "SFO",
        destination: "LAX",
        departure_time: DEPARTS,
        arrival_time: DEPARTS + 5400,
        tail_number: "N555ZZ",
        aircraft_model: LOOKUP_NAME,
      },
    ]);
  });
  afterAll(() => {
    setAssignmentFetcher(null);
  });

  test("in the extension's answer", async () => {
    const body = await jsonOf(
      createApp(listedPlane()),
      `/api/check-flight?flight_number=UA4999&date=${DEPARTS_ON}`,
      HOST
    );
    expect(body.hasStarlink).toBe(true);
    expect(body.flights).toHaveLength(1);
    expect(body.flights[0].tail_number).toBe("N555ZZ");
    expect(body.flights[0].aircraft_type).toBe(SHEET_TYPE);
  });

  test("in the assistants' check_flight", async () => {
    const { text } = await mcpTool(createApp(listedPlane()), HOST, "check_flight", {
      flight_number: "UA4999",
      date: DEPARTS_ON,
    });
    expect(text).toContain(`on ${SHEET_TYPE} tail N555ZZ`);
    expect(text).not.toContain(LOOKUP_NAME);
  });

  test("the lookup's name still names a plane off our list", async () => {
    const db = makeFreshDb();
    addFleet(db, "N555ZZ", "negative", { aircraftType: LOOKUP_NAME, verifiedWifi: "Viasat" });
    const { text } = await mcpTool(createApp(db), HOST, "check_flight", {
      flight_number: "UA4999",
      date: DEPARTS_ON,
    });
    expect(text).toContain(LOOKUP_NAME);
    expect(text).not.toContain(SHEET_TYPE);
  });
});

describe("a past date's page names a listed plane", () => {
  const flown = (db: Database) => {
    logFlightAssignments(
      db,
      "UA",
      "N555ZZ",
      [
        {
          flight_number: "UA49",
          departure_airport: "SFO",
          arrival_airport: "LAX",
          departure_time: FLEW,
          arrival_time: FLEW + 5400,
        },
      ],
      FLEW
    );
    return db;
  };
  beforeAll(() => {
    setAssignmentFetcher(async () => []);
  });
  afterAll(() => {
    setAssignmentFetcher(null);
  });

  test("by its stored type when the fleet roster holds none", async () => {
    const page = await bodyOf(
      createApp(flown(listedPlane())),
      `/check-flight/UA49/${FLEW_ON}`,
      HOST
    );
    expect(page.status).toBe(200);
    expect(page.text).toContain("N555ZZ");
    expect(page.text).toContain(SHEET_TYPE);
  });

  test("by the roster's type where the roster holds one, as before", async () => {
    const page = await bodyOf(
      createApp(flown(listedPlane({ roster: ROSTER_TYPE }))),
      `/check-flight/UA49/${FLEW_ON}`,
      HOST
    );
    expect(page.status).toBe(200);
    expect(page.text).toContain(ROSTER_TYPE);
    expect(page.text).not.toContain(SHEET_TYPE);
  });
});
