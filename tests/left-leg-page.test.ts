/**
 * A dated page on the day itself, after a leg has left. The schedule drops the
 * leg at its plane's next read, and the page then fell back on the number's
 * odds ("About 50% chance … check again closer to departure") while the
 * calendar entry went on naming the plane. Both now read the time the leg
 * really left (departed_at), and the page tells it in the past tense.
 *
 * Shaped on UA1718 of 26 Dec 2026. Seeded through the real writers with the
 * clock pinned; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import type { AnswerContext, CheckFlightBody } from "../src/client/flight-answer";
import { sentAnswerStands } from "../src/client/live-recheck";
import { logFlightAssignments } from "../src/database/assignment-log";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonIsland, makeFreshDb, readableText, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DATE = "2026-12-26";
const FN = "UA1718";
const leg = (from: string, to: string, at: string, hours: number, flight = FN) => ({
  flight_number: flight,
  departure_airport: from,
  arrival_airport: to,
  departure_time: utc(at),
  arrival_time: utc(at) + hours * HOUR,
});
const MCO = leg("MCO", "EWR", "2026-12-26T13:00:00Z", 3);
const EWR = leg("EWR", "LAX", "2026-12-26T17:00:00Z", 6);
const LAX = leg("LAX", "KOA", "2026-12-27T01:00:00Z", 6);
const NEXT = leg("EWR", "BOS", "2026-12-26T21:00:00Z", 1, "UA2001");
const clock = (at: number) => setSystemTime(new Date(at * 1000));

let db: Database;
beforeEach(() => {
  clock(MCO.departure_time - HOUR);
  setAssignmentFetcher(async () => {
    throw new Error("a page's first paint asks nobody");
  });
  db = makeFreshDb();
  for (const tail of ["N1YES", "N2YES"]) {
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, tail, "confirmed", {
      verifiedWifi: "Starlink",
      verifiedAt: MCO.departure_time - 24 * HOUR,
    });
  }
  addFleet(db, "N3NO", "negative", {
    verifiedWifi: "Panasonic",
    verifiedAt: MCO.departure_time - 24 * HOUR,
  });
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** One read of the plane's own list, as the flight updater makes it. */
function read(tail: string, legs: (typeof MCO)[]) {
  updateFlights(db, tail, legs);
  updateLastFlightCheck(db, tail, true);
}

/** The plane is read before the leg and again after it, when its list has moved on. */
function flies(tail: string, l: typeof MCO, left: boolean) {
  read(tail, [l, NEXT]);
  clock(l.arrival_time + 0.5 * HOUR);
  read(tail, [NEXT]);
  const departed_at = left ? l.departure_time + 600 : null;
  noteLeftDepartures(db, ["UA"], [{ ...l, departed_at }], l.arrival_time + 0.5 * HOUR, tail);
}

/** The dated page: its words, its title, and what its script is given. */
async function open(query = "") {
  const { text } = await bodyOf(createApp(db), `/check-flight/${FN}/${DATE}${query}`, UA);
  return {
    said: readableText(text),
    title: /<title>([^<]*)</.exec(text)?.[1] ?? "",
    config: jsonIsland<AnswerContext & { refresh: boolean }>(text, "check-flight-config"),
  };
}
const calendar = async () =>
  (await bodyOf(createApp(db), `/cal/${FN}/${DATE}.ics`, UA)).text.replace(/\r?\n[ \t]/g, "");
const AGAIN = "Check again closer to departure";
const SWAP = "Aircraft can be swapped before departure";

test("one leg that left with Starlink: the page keeps its yes, as the calendar does", async () => {
  flies("N1YES", MCO, true);
  const { said, title } = await open();
  expect(said).toContain(`Yes — ${FN} on Dec 26 had Starlink (N1YES, verified)`);
  expect(said).toContain("This flight has left.");
  expect(said).not.toMatch(/\d% chance/);
  for (const early of [AGAIN, SWAP]) expect(said).not.toContain(early);
  expect(title).toBe(`Did ${FN} on Dec 26 Have Starlink Wi-Fi?`);
  expect(await calendar()).toMatch(/SUMMARY:.*Starlink ✅ N1YES/);
});

test("in the air, before the schedule drops the leg, the words are the same", async () => {
  read("N1YES", [MCO, NEXT]);
  const before = await open();
  expect(before.said).toContain(`Yes — ${FN} on Dec 26 has Starlink`);
  expect(before.said).toContain(SWAP);
  const at = MCO.departure_time + HOUR;
  clock(at);
  noteLeftDepartures(db, ["UA"], [{ ...MCO, departed_at: MCO.departure_time + 600 }], at, "N1YES");
  const { said } = await open();
  expect(said).toContain(`Yes — ${FN} on Dec 26 had Starlink (N1YES, verified)`);
  expect(said).not.toContain(SWAP);
});

test("the next leg is on a plane without, and the last one's plane has moved off", async () => {
  logFlightAssignments(db, "UA", "N3NO", [EWR], MCO.departure_time - HOUR);
  // N2YES was down for the last leg, and its schedule no longer holds it.
  read("N2YES", [LAX, NEXT]);
  clock(MCO.departure_time - 0.5 * HOUR);
  read("N2YES", [{ ...NEXT, flight_number: "UA2002" }]);
  flies("N1YES", MCO, true);
  const { said, title } = await open();
  expect(said).toContain("had Starlink on MCO → EWR (N1YES, verified)");
  expect(said).toContain("not on EWR → LAX");
  expect(said).not.toContain(AGAIN);
  // The day is not over: a leg to come can still change planes.
  expect(title).toStartWith("Does ");
  expect(said).toContain(SWAP);
  expect(await calendar()).toMatch(/SUMMARY:.*Starlink ✅ MCO→EWR\\, not EWR→LAX/);
});

test("the next leg's plane is not known: the yes is for the leg that left alone", async () => {
  read("N2YES", [EWR]);
  clock(MCO.departure_time - 0.5 * HOUR);
  read("N2YES", [NEXT]);
  flies("N1YES", MCO, true);
  const { said, config } = await open();
  expect(said).toContain("had Starlink on MCO → EWR (N1YES, verified)");
  expect(said).toContain("no aircraft for EWR → LAX yet");
  // The script still asks for that leg's plane, and an answer that names none
  // takes nothing back.
  expect(config.refresh).toBe(true);
  expect(sentAnswerStands(config, { hasStarlink: null, flights: [] } as CheckFlightBody)).toBe(
    true
  );
  expect(sentAnswerStands(config, { hasStarlink: true, flights: [] } as CheckFlightBody)).toBe(
    false
  );
  expect(await calendar()).toMatch(/SUMMARY:.*Starlink ✅ MCO→EWR\\, EWR→LAX \d+% chance/);
});

test("a page for the next leg says nothing of the one that left", async () => {
  logFlightAssignments(db, "UA", "N3NO", [EWR], MCO.departure_time - HOUR);
  flies("N1YES", MCO, true);
  const { said, config } = await open("?origin=EWR&destination=LAX");
  expect(said).toContain(`No — ${FN} on Dec 26 doesn't have Starlink`);
  expect(said).toContain(SWAP);
  expect(sentAnswerStands(config, { hasStarlink: null, flights: [] } as CheckFlightBody)).toBe(
    false
  );
});

test("the route planner gives the next leg the plane its page names", () => {
  logFlightAssignments(db, "UA", "N3NO", [EWR], MCO.departure_time - HOUR);
  flies("N1YES", MCO, true);
  const now = MCO.arrival_time + HOUR;
  const no = plannerStoredNo(AIRLINES.UA, createReaderFactory(db)("UA"))(FN, DATE, now);
  expect(no).toMatchObject([
    { origin: "EWR", destination: "LAX", tail_number: "N3NO", hasStarlink: false },
  ]);
  expect(no).toHaveLength(1);
});

test("a leg that left on a listed plane without Starlink is a no, in the past tense", async () => {
  addPlane(db, "N4NO", "Panasonic", { aircraft: "Boeing 737-900" });
  addFleet(db, "N4NO", "negative", {
    verifiedWifi: "Panasonic",
    verifiedAt: MCO.departure_time - 24 * HOUR,
  });
  flies("N4NO", MCO, true);
  const { said, title } = await open();
  expect(said).toContain(`No — ${FN} on Dec 26 didn't have Starlink`);
  expect(said).not.toContain(AGAIN);
  expect(said).not.toContain(SWAP);
  expect(title).toStartWith("Did ");
  expect(await calendar()).toMatch(/SUMMARY:.*No Starlink/);
});

test("a flight that turned back is told by the plane that took over", async () => {
  flies("N1YES", MCO, true);
  const again = { ...MCO, departure_time: MCO.departure_time + 5 * HOUR };
  logFlightAssignments(db, "UA", "N3NO", [again], MCO.arrival_time + 0.6 * HOUR);
  clock(MCO.arrival_time + HOUR);
  const { said } = await open();
  expect(said).toContain(`No — ${FN} on Dec 26 doesn't have Starlink`);
  expect(said).not.toContain("has left");
});

test("the next leg was cancelled: the yes is for the leg that left, and says so", async () => {
  flies("N1YES", MCO, true);
  const at = MCO.arrival_time + HOUR;
  const off = { ...EWR, origin: "EWR", destination: "LAX", cancelled: true as const };
  noteLookupCancellations(db, ["UA"], FN, [off], at);
  clock(at);
  const { said, title } = await open();
  expect(said).toContain("had Starlink on MCO → EWR (N1YES, verified)");
  expect(said).toContain("EWR → LAX is listed as cancelled");
  expect(said).not.toContain(SWAP);
  expect(title).toStartWith("Did ");
  expect(await calendar()).toMatch(/SUMMARY:.*Starlink ✅ MCO→EWR/);
});

test("a flight of the small hours keeps its plane till the local day is over", async () => {
  // 00:30 in Newark, its plane last read three hours before.
  const early = leg("EWR", "LAX", "2026-12-26T05:30:00Z", 6);
  clock(early.departure_time - 3 * HOUR);
  flies("N1YES", early, true);
  // 23:00 in Newark: over a day since the plane was last seen on the flight.
  clock(utc("2026-12-27T04:00:00Z"));
  const { said } = await open();
  expect(said).toContain(`Yes — ${FN} on Dec 26 had Starlink (N1YES, verified)`);
  // 01:00 the next day: the flown record takes over, and names the same plane.
  clock(utc("2026-12-27T06:00:00Z"));
  const after = await open();
  expect(after.said).toContain("N1YES");
  expect(after.said).not.toContain(AGAIN);
});

test("with no read that showed it gone, the plane can still change: the odds stay", async () => {
  flies("N1YES", MCO, false);
  const { said } = await open();
  expect(said).toContain("% chance");
  expect(said).not.toContain(`Yes — ${FN}`);
});

test("a plane fitted since turns no flight it flew into a yes", async () => {
  db.query("UPDATE starlink_planes SET verified_wifi = NULL WHERE TailNumber = 'N1YES'").run();
  flies("N1YES", MCO, true);
  db.query("UPDATE flight_assignment_log SET starlink = 0 WHERE tail_number = 'N1YES'").run();
  expect((await open()).said).not.toContain(`Yes — ${FN}`);
});

test("two legs without Starlink, the first gone: the page never says the flight has left", async () => {
  const checked = { verifiedWifi: "Panasonic", verifiedAt: MCO.departure_time - 24 * HOUR };
  addPlane(db, "N4NO", "Panasonic", { aircraft: "Boeing 737-900" });
  addFleet(db, "N4NO", "negative", checked);
  // The next leg is on a plane that a look-up alone has named, then on the same plane.
  for (const next of ["N3NO", "N4NO"]) {
    clock(MCO.departure_time - HOUR);
    if (next === "N3NO") logFlightAssignments(db, "UA", next, [EWR], MCO.departure_time - HOUR);
    read("N4NO", next === "N4NO" ? [MCO, EWR] : [MCO]);
    const at = MCO.departure_time + HOUR;
    clock(at);
    const gone = { ...MCO, departed_at: MCO.departure_time + 600 };
    noteLeftDepartures(db, ["UA"], [gone], at, "N4NO");
    const { said, title } = await open();
    expect(said).toContain(`No — ${FN} on Dec 26 doesn't have Starlink`);
    expect(said).not.toContain("This flight has left");
    expect(title).toStartWith("Does ");
    // The page of the leg that left still says so.
    expect((await open("?origin=MCO&destination=EWR")).said).toContain("This flight has left.");
  }
  const at = EWR.departure_time + HOUR;
  clock(at);
  noteLeftDepartures(db, ["UA"], [{ ...EWR, departed_at: EWR.departure_time + 600 }], at, "N4NO");
  expect((await open()).said).toContain("This flight has left.");
});
