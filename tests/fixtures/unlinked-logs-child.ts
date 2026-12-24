/**
 * Runs the real tracer (DD_TRACE_ENABLED, set by the test) and asks the hub for
 * one flight from a Starlink address and one from home, so that the test can
 * read which log lines carry a trace id. Reaches nothing outside this machine.
 */
import { SITES } from "../../src/airlines/registry";
import { replaceStarlinkPrefixes } from "../../src/database/database";
import { parseGeofeed } from "../../src/scripts/starlink-geofeed";
import { createApp } from "../../src/server/app";
import { makeSyntheticDb } from "../helpers";

const host = SITES.airline.canonicalHost;
const db = makeSyntheticDb();
replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
const app = createApp(db);

for (const [ip, flight] of [
  ["74.244.242.158", "SK909"],
  ["203.0.113.77", "SK908"],
]) {
  await app.dispatch(
    new Request(`https://${host}/api/check-any-flight?flight_number=${flight}&date=2026-12-25`, {
      headers: {
        host,
        "cf-connecting-ip": ip,
        "sec-fetch-site": "same-origin",
        "user-agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      },
    })
  );
}
process.exit(0);
