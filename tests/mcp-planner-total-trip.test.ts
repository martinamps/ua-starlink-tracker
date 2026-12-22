/**
 * The planner's connections say how long the whole trip takes, from the first
 * departure to the last arrival. The tool's own instructions tell assistants to
 * show each option's total time, and the answer gave flying hours alone: an
 * 11.4-hour trip read as a 6-hour one.
 */

import { expect, test } from "bun:test";
import { createReaderFactory } from "../src/database/reader";
import { addFlight, addPlane, makeSyntheticDb, mcpDirect, toolText, utc } from "./helpers";

test("a connection prints its hours from first departure to last arrival", async () => {
  const db = makeSyntheticDb();
  addPlane(db, "N901ZZ", "Starlink");
  addPlane(db, "N902ZZ", "Starlink");
  // SFO 8:00 AM to DEN, landing 12:00; DEN 1:30 PM to BOS, landing 4:30 PM
  // Denver time. 3 + 3 hours flying and 90 minutes between: 7.5 hours.
  const dep = utc("2027-06-11T15:00:00Z");
  addFlight(db, "N901ZZ", "UA6001", "SFO", dep, { arrivalAirport: "DEN" });
  addFlight(db, "N902ZZ", "UA6003", "DEN", dep + 4.5 * 3600, { arrivalAirport: "BOS" });
  try {
    const { text } = toolText(
      await mcpDirect("UA", createReaderFactory(db), "tools/call", {
        name: "plan_starlink_itinerary",
        arguments: { origin: "SFO", destination: "BOS", date: "2027-06-11" },
      })
    );
    expect(text).toMatch(/~6\.0h flying[^\n]* · ~7\.5h total trip/);
  } finally {
    db.close();
  }
});
