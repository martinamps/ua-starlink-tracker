/**
 * A calendar entry whose yes is for one leg of the day: a first leg that has
 * landed is one that left, not one still waiting for a plane, and a leg that
 * is cancelled is said so once, with whom to ask.
 *
 * Seeded through the real writers with the clock pinned; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { updateFlights } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, utc } from "./helpers";

const HOUR = 3600;
const FN = "UA540";
/** EWR to DEN at 8 AM and DEN to SFO at noon, each on its own clock. */
const FIRST = utc("2026-12-24T13:00:00Z");
const leg = (from: string, to: string, departure_time: number) => ({
  flight_number: FN,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 2 * HOUR,
});
const A = leg("EWR", "DEN", FIRST);
const B = leg("DEN", "SFO", FIRST + 6 * HOUR);
const clock = (at: number) => setSystemTime(new Date(at * 1000));

let db: Database;
beforeEach(() => {
  clock(FIRST - 2 * HOUR);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, "N1YES", "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, "N1YES", "confirmed", { verifiedWifi: "Starlink", verifiedAt: FIRST - 24 * HOUR });
  updateFlights(db, "N1YES", [A, B]);
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

async function entry() {
  const path = `/cal/${FN}/2026-12-24.ics`;
  const { text } = await bodyOf(createApp(db), path, SITES.united.canonicalHost);
  const lines = text.replace(/\r\n /g, "").replace(/\\([,;])/g, "$1");
  return {
    title: lines.match(/SUMMARY:(.*)\r/)?.[1],
    said: lines.match(/DESCRIPTION:(.*)\r/)?.[1].split("\\n")[1],
  };
}

test("a first leg that has landed has left", async () => {
  clock(FIRST + HOUR);
  noteLeftDepartures(db, ["UA"], [{ ...A, departed_at: FIRST + 600 }], FIRST + HOUR, "N1YES");
  clock(FIRST + 3.5 * HOUR);
  updateFlights(db, "N1YES", [B]);
  expect(await entry()).toEqual({
    title: "UA540 · Starlink ✅ DEN→SFO, EWR→DEN already left · N1YES",
    said: "Not the whole flight: the yes is for DEN → SFO; EWR → DEN has already left.",
  });
});

test("a leg that may be cancelled is said so once", async () => {
  updateFlights(db, "N1YES", [A, { ...B, cancelled: true }]);
  const { title, said } = await entry();
  expect(title).toBe("UA540 · Starlink ✅ EWR→DEN, DEN→SFO may be cancelled · N1YES");
  expect(said).toBe("Not the whole flight: the yes is for EWR → DEN.");
  const { text } = await bodyOf(
    createApp(db),
    `/cal/${FN}/2026-12-24.ics`,
    SITES.united.canonicalHost
  );
  const body = text.replace(/\r\n /g, "").match(/DESCRIPTION:(.*)\r/)?.[1] ?? "";
  expect(body.match(/may be cancelled/g)).toHaveLength(1);
  expect(body).toContain("Its DEN → SFO leg may be cancelled. Check with United.");
});

/** A leg on a plane of its own, as that plane's schedule gives it. */
function planned(tail: string, aircraft: string, on: ReturnType<typeof leg>) {
  addPlane(db, tail, "Starlink", { aircraft });
  addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: FIRST - 48 * HOUR });
  updateFlights(db, tail, [on]);
}
const description = async () =>
  (await bodyOf(createApp(db), `/cal/${FN}/2026-12-24.ics`, SITES.united.canonicalHost)).text
    .replace(/\r\n /g, "")
    .replace(/\\([,;])/g, "$1")
    .match(/DESCRIPTION:(.*)\r/)?.[1]
    .split("\\n") ?? [];

test("two legs on two planes: the plane whose share is quoted is named, with its leg", async () => {
  clock(FIRST - 30 * HOUR);
  updateFlights(db, "N1YES", []);
  planned("N37502", "Boeing 737 MAX 9", A);
  planned("N27251", "Boeing 737 MAX 8", B);
  const { title, said } = await entry();
  expect(title).toBe("UA540 · Starlink planned: EWR→DEN on N37502 and DEN→SFO on N27251");
  expect(said).toContain("When we named a 737 MAX 8 with Starlink");
  const lines = await description();
  expect(lines[0]).toBe(
    "Planned aircraft: N37502 (Boeing 737 MAX 9) on EWR → DEN, N27251 (Boeing 737 MAX 8) on DEN → SFO — Starlink verified."
  );
  expect(lines.filter((l) => l.startsWith("Not the whole flight"))).toEqual([]);
});

test("two legs on one plane: it is named once, as before", async () => {
  expect((await entry()).title).toBe("UA540 EWR→DEN · Starlink ✅ N1YES (Boeing 737-900)");
  expect((await description())[0]).toBe("Aircraft: N1YES (Boeing 737-900) — Starlink verified.");
});

test("one plane on two legs beside another without Starlink: named without its legs", async () => {
  updateFlights(db, "N1YES", [A, B]);
  addFleet(db, "N2NOT", "negative", { verifiedWifi: "Viasat", verifiedAt: FIRST - 24 * HOUR });
  updateFlights(db, "N2NOT", [leg("SFO", "SEA", FIRST + 9 * HOUR)]);
  const [plane, whole] = await description();
  expect(plane).toBe("Aircraft: N1YES (Boeing 737-900) — Starlink verified.");
  expect(whole).toStartWith("Not the whole flight");
});
