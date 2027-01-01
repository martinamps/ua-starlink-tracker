/**
 * Who Starlink is free for, as the assistant tools say it. check_flight's yes
 * and get_fleet_stats said "free on all equipped United flights" and "free for
 * passengers on equipped aircraft", while get_airline_starlink_status, the
 * airline pages and llms.txt said what the airlines did: free for MileagePlus
 * or Atmos Rewards members. An assistant asked about one flight passed on the
 * plain "free". Each tool now says the held terms, or nothing where none are
 * held.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { freeTermsFor } from "../src/airlines/free-terms";
import { SITES } from "../src/airlines/registry";
import { factsForCode } from "../src/airlines/rollout-facts";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  makeFreshDb,
  mcpDirect,
  mcpTool,
  toolText,
} from "./helpers";

const HOUR = 3600;
const DAY = 86400;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
// Tomorrow by UTC at 18:00Z: the same calendar date at every US airport.
const DATE = new Date((now + DAY) * 1000).toISOString().slice(0, 10);
const DEPARTS = Math.floor(Date.parse(`${DATE}T18:00:00Z`) / 1000);

const PLAIN_FREE = /free on all equipped|free for passengers/;
const heldLine = (code: string) => {
  const slug = factsForCode(code)?.slug;
  const terms = slug ? freeTermsFor(slug) : null;
  if (!terms) throw new Error(`no held free terms for ${code}`);
  return `Starlink WiFi is free for ${terms.freeFor}.`;
};

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const code of ["UA", "AS"]) {
    db.query("INSERT INTO meta (key, value) VALUES (?, ?)").run(
      `${code}:lastUpdated`,
      new Date((now - HOUR) * 1000).toISOString()
    );
  }
  addPlane(db, "N1FREE", "Starlink");
  addFleet(db, "N1FREE", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  addFlight(db, "N1FREE", "UA1720", "ORD", DEPARTS, { arrivalAirport: "FLL" });
  addPlane(db, "N842AK", "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 8" });
  addFleet(db, "N842AK", "confirmed", {
    airline: "AS",
    aircraftType: "Boeing 737 MAX 8",
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
  });
  addFlight(db, "N842AK", "AS598", "LAX", DEPARTS, { arrivalAirport: "PVR", airline: "AS" });
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
});

describe("who Starlink is free for, in the assistant tools", () => {
  test("the airlines asked about hold terms that name a membership", () => {
    expect(heldLine("UA")).toContain("MileagePlus members");
    expect(heldLine("AS")).toContain("Atmos Rewards members");
  });

  for (const [code, host, flight, yes] of [
    ["UA", SITES.united.canonicalHost, "UA1720", "✈️ Yes! Flight "],
    ["AS", SITES.alaska.canonicalHost, "AS598", "✈️ Planned, not certain: flight AS598 "],
  ] as const) {
    test(`${code}: a check_flight yes says the held terms, not a plain "free"`, async () => {
      const { text } = await mcpTool(app, host, "check_flight", {
        flight_number: flight,
        date: DATE,
      });
      expect(text).toStartWith(yes);
      expect(text).toContain(heldLine(code));
      expect(text).not.toMatch(PLAIN_FREE);
    });

    test(`${code}: get_fleet_stats says the held terms, not a plain "free"`, async () => {
      const { text } = await mcpTool(app, host, "get_fleet_stats");
      expect(text).toContain(heldLine(code));
      expect(text).not.toMatch(PLAIN_FREE);
    });
  }

  test("an airline with no held terms on price is called free nowhere", async () => {
    const slug = factsForCode("VS")?.slug;
    expect(slug ? freeTermsFor(slug) : null).toBeNull();
    const { text } = toolText(
      await mcpDirect("VS", createReaderFactory(db), "tools/call", {
        name: "get_fleet_stats",
        arguments: {},
      })
    );
    expect(text).toContain("Virgin Atlantic");
    expect(text).not.toMatch(/\bfree\b/i);
  });
});
