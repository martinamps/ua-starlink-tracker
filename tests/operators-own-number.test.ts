import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildFlightLookupVariants,
  ensureAirlinePrefix,
  marketedRowFlightNumber,
  rowFlightNumber,
} from "../src/airlines/flight-number";
import { AIRLINES } from "../src/airlines/registry";
import { updateFlights } from "../src/database/database";
import { getRouteFlightLegs } from "../src/database/route-flights";
import { createApp } from "../src/server/app";
import { pickVerifiableFlight } from "../src/utils/constants";
import { addPlane, makeFreshDb, readableText, req } from "./helpers";

/**
 * SkyWest flew its new E175 N644SY home from the factory as SKW644, by way of
 * Northwest Arkansas and Tucson, on 24 Dec 2026. United sells UA644 between
 * Dallas, Denver and Portland, on its own planes.
 */
const HOST = "unitedstarlinktracker.com";
const NOW = Math.floor(Date.now() / 1000);

const leg = (flight_number: string, from: string, to: string, at: number) => ({
  flight_number,
  departure_airport: from,
  arrival_airport: to,
  departure_time: at,
  arrival_time: at + 3 * 3600,
});

function delivered(): Database {
  const db = makeFreshDb();
  addPlane(db, "N644SY", "Starlink", { aircraft: "E175" });
  addPlane(db, "N37253", "Starlink", { aircraft: "737-800" });
  updateFlights(db, "N644SY", [
    leg("SKW644", "XNA", "TUS", NOW + 7200),
    leg("SKW5212", "TUS", "DEN", NOW + 86400),
  ]);
  updateFlights(db, "N37253", [leg("UAL644", "DEN", "PDX", NOW + 10800)]);
  return db;
}

const page = async (db: Database, path: string) =>
  readableText(await (await createApp(db).dispatch(req(path, HOST))).text());

describe("a flight under an operator's own number", () => {
  test("is not given United's code, and United's number finds no such row", () => {
    for (const fn of ["SKW644", "OO0644", "SKW1643", "RPA6400"]) {
      expect(rowFlightNumber(AIRLINES.UA, fn), fn).toBe(fn);
      expect(marketedRowFlightNumber(AIRLINES.UA, fn), fn).toBe(fn);
    }
    expect(rowFlightNumber(AIRLINES.UA, "SKW5212")).toBe("UA5212");
    expect(rowFlightNumber(AIRLINES.UA, "UAL0644")).toBe("UA644");
    expect(marketedRowFlightNumber(AIRLINES.AS, "SKW2304")).toBe("AS2304");

    // What somebody types reads as before.
    expect(ensureAirlinePrefix(AIRLINES.UA, "SKW644")).toBe("UA644");

    const mainline = buildFlightLookupVariants(AIRLINES.UA, "UA644");
    expect(mainline).toContain("UAL644");
    expect(mainline).not.toContain("SKW644");
    expect(buildFlightLookupVariants(AIRLINES.UA, "UA5212")).toContain("OO5212");
  });

  test("is not stored as United's, while the plane's sold flights are", () => {
    const db = delivered();
    for (const table of ["flight_assignment_log", "flight_routes"]) {
      const numbers = db.query(`SELECT flight_number AS n FROM ${table}`).all() as { n: string }[];
      expect(numbers.map((r) => r.n).sort(), table).toEqual(["SKW644", "UA5212", "UA644"]);
    }
    expect(getRouteFlightLegs(db, "UA", "XNA", "TUS", NOW)).toEqual([]);
    expect(getRouteFlightLegs(db, "UA", "TUS", "DEN", NOW)).not.toEqual([]);
    db.close();
  });

  test("is on neither the page of United's number nor the planner's", async () => {
    const db = delivered();
    const flight = await page(db, "/check-flight/UA644");
    expect(flight).toContain("DEN → PDX");
    expect(flight).not.toContain("TUS");
    expect(await page(db, "/route-planner/XNA/TUS")).not.toContain("UA644");
    db.close();
  });

  test("is no flight to look its plane up by", () => {
    const soon = NOW + 7200;
    const flights = [leg("SKW644", "XNA", "TUS", soon), leg("SKW5212", "TUS", "DEN", soon + 60)];
    expect(pickVerifiableFlight(flights)?.flight_number).toBe("SKW5212");
  });
});
