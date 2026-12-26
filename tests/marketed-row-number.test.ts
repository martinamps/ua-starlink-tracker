import { describe, expect, test } from "bun:test";
import {
  marketedRowFlightNumber,
  marketingFlightNumber,
  normalizeAirlineFlightNumber,
} from "../src/airlines/flight-number";
import { AIRLINES } from "../src/airlines/registry";
import { computePulse } from "../src/database/database";
import { getTailUpcomingFlights } from "../src/database/tails";
import { createApp } from "../src/server/app";
import { addFlight, addPlane, makeSyntheticDb, mcpReq, toolText } from "./helpers";

describe("marketedRowFlightNumber", () => {
  test("maps a shared operator's number to the row airline's marketed number", () => {
    expect(marketedRowFlightNumber(AIRLINES.AS, "SKW3015")).toBe("AS3015");
    expect(marketedRowFlightNumber(AIRLINES.AS, "OO3343")).toBe("AS3343");
  });

  test("agrees with normalizeAirlineFlightNumber wherever that already maps", () => {
    for (const fn of ["UAL1377", "SKW5352", "UA100"]) {
      expect(marketedRowFlightNumber(AIRLINES.UA, fn)).toBe(
        normalizeAirlineFlightNumber(AIRLINES.UA, fn)
      );
    }
  });

  test("user-input normalization still leaves shared operators alone", () => {
    expect(normalizeAirlineFlightNumber(AIRLINES.AS, "SKW3015")).toBe("SKW3015");
  });
});

/**
 * Virgin Australia's VA1 to VA29 fly on Qatar's own 777s, so they are stored on
 * Qatar tails under VOZ or VA. Read as Qatar's, VA22 (Doha to Perth) was listed
 * as QR22, which that day was Manchester to Doha.
 */
describe("another airline's flight on the row airline's aircraft keeps its number", () => {
  test("marketingFlightNumber never puts foreign digits under the row's own code", () => {
    for (const [raw, sold] of [
      ["VOZ22", "VA22"],
      ["VA22", "VA22"],
      ["QTR22", "QR22"],
      ["QR22", "QR22"],
      ["BOE22", "BOE22"],
    ]) {
      expect(marketingFlightNumber(AIRLINES.QR, raw), raw).toBe(sold);
    }
    expect(marketingFlightNumber(AIRLINES.AS, "SKW3448")).toBe("AS3448");
    expect(marketingFlightNumber(AIRLINES.UA, "GJS4616")).toBe("UA4616");
    expect(marketingFlightNumber(AIRLINES.HA, "ASA827")).toBe("AS827");
  });

  test("the assistant's list, the plane's page and /fleet's in-air line all say VA22", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const stored of ["VOZ22", "VA22"]) {
      const db = makeSyntheticDb();
      const flight = { airline: "QR", lastUpdated: now };
      for (const tail of ["A7-BER", "A7-BEG"]) {
        addPlane(db, tail, "Starlink", { airline: "QR", aircraft: "Boeing 777-300ER" });
      }
      addFlight(db, "A7-BER", stored, "DOH", now + 1800, { ...flight, arrivalAirport: "PER" });
      addFlight(db, "A7-BEG", "QTR22", "MAN", now + 1800, { ...flight, arrivalAirport: "DOH" });

      const search = { name: "search_starlink_flights", arguments: { origin: "DOH" } };
      const answer = await createApp(db).dispatch(
        mcpReq("airlinestarlinktracker.com", "tools/call", search, { query: "?scope=QR" })
      );
      const { text } = toolText(await answer.json());
      expect(text).toContain("VA22 DOH→PER");
      expect(text).not.toContain("QR22");

      const [onPage] = getTailUpcomingFlights(db, "QR", "A7-BER", now);
      expect(onPage).toMatchObject({ flight_number: "VA22", linkable: false });
      expect(getTailUpcomingFlights(db, "QR", "A7-BEG", now)[0].flight_number).toBe("QR22");

      const inAir = computePulse(db, "QR", now).legs.find((l) => l.tail === "A7-BER");
      expect(inAir).toMatchObject({ flightNumber: "VA22", linkable: false });
      db.close();
    }
  });
});
