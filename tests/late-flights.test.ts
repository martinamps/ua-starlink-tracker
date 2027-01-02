/**
 * A flight that hasn't left yet is not told as flown: one hours late, or one
 * that leaves after midnight, is past its scheduled time and its date with its
 * plane still at the gate. Its calendar stays live and its page asks nobody
 * whether they were on it, until a read of the feed shows that it left, or a
 * day after it was due in.
 *
 * Seeded on fresh databases with the clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { startFlightUpdater } from "../src/api/flight-updater";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { FlightRadar24API, resetFr24SlotClock } from "../src/api/flightradar24-api";
import { datePassed } from "../src/client/flight-answer";
import { pruneAssignmentLog } from "../src/database/assignment-log";
import { hasLeft } from "../src/database/left-departures";
import { getTailRecentFlights } from "../src/database/tails";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const PLANE = "N162SY";
/** UA5591 IAH-ECP, due out at 8:09 PM CST on the 23rd and in at 9:45 PM. It
 * left 801 minutes late, at 9:30 the next morning. */
const DATE = "2026-12-23";
const DEP = utc("2026-12-24T02:09:00Z");
const ARR = utc("2026-12-24T03:45:00Z");
const LEFT = utc("2026-12-24T15:30:00Z");

const clock = (at: number) => setSystemTime(new Date(at * 1000));

let db: Database;
beforeEach(() => {
  clock(DEP - 3 * HOUR);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, PLANE, "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, PLANE, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** The feed's entry: the scheduled times, the estimate, and when it left and landed. */
const entry = (o: { days?: number; estimated?: number; left?: number; landed?: number } = {}) => {
  const later = (o.days ?? 0) * DAY;
  return {
    identification: { id: null, row: 1, number: { default: "UA5591" }, callsign: "SKW5591" },
    airport: {
      origin: { code: { iata: "IAH", icao: "KIAH" } },
      destination: { code: { iata: "ECP", icao: "KECP" } },
    },
    time: {
      scheduled: { departure: DEP + later, arrival: ARR + later },
      estimated: {
        departure: o.estimated ?? null,
        arrival: o.estimated ? o.estimated + ARR - DEP : null,
      },
      real: { departure: o.left ?? null, arrival: o.landed ?? null },
    },
  };
};
const later = entry({ days: 2 });

/** One poll of a plane, the feed's answer standing in for the vendor. */
async function pollOf(tail: string, ...data: unknown[]) {
  db.run("UPDATE starlink_planes SET last_flight_check = 0 WHERE TailNumber = ?", [tail]);
  db.run("UPDATE starlink_planes SET last_flight_check = 9e9 WHERE TailNumber <> ?", [tail]);
  resetFr24SlotClock();
  const api = new FlightRadar24API(async () => ({
    status: 200,
    ok: true,
    body: JSON.stringify({ result: { response: { data } } }),
  }));
  const handle = startFlightUpdater(db, { api });
  try {
    await handle?.tick();
  } finally {
    handle?.stop();
  }
}

const poll = (...data: unknown[]) => pollOf(PLANE, ...data);

const summary = async () =>
  (await bodyOf(createApp(db), `/cal/UA5591/${DATE}.ics`, UA)).text
    .replace(/\r\n /g, "")
    .match(/SUMMARY[^:]*:(.*)/)?.[1] ?? "";
const page = async () =>
  readableText((await bodyOf(createApp(db), `/check-flight/UA5591/${DATE}`, UA)).text);
const ASKS = /Were you on it|It had Starlink/;

describe("a flight thirteen hours late", () => {
  test("its calendar stays live in its page's words, which asks nobody, until it has left", async () => {
    await poll(entry());
    // 1:28 AM in Houston: the date is over, the plane at the gate until 9:30.
    clock(utc("2026-12-24T07:28:00Z"));
    await poll(entry({ estimated: LEFT }), later);
    expect(await summary()).toBe("UA5591 IAH→ECP · was assigned a Starlink plane: N162SY");
    let text = await page();
    expect(text).not.toMatch(ASKS);
    expect(text).not.toContain("had a Starlink plane");
    expect(text).toContain("was assigned a Starlink plane");
    expect(text).toContain("We haven't seen yet that this flight left");

    // Two UTC dates on, still not known to have left.
    clock(utc("2026-12-25T00:30:00Z"));
    expect(await summary()).not.toMatch(/^(Flown|Date passed)/);

    clock(utc("2026-12-25T01:00:00Z"));
    await poll(entry({ estimated: LEFT, left: LEFT, landed: LEFT + 2 * HOUR }), later);
    expect(await summary()).toMatch(/^Flown: UA5591 IAH→ECP · Starlink ✅ N162SY/);
    text = await page();
    expect(text).toMatch(ASKS);
    expect(text).not.toContain("We haven't seen yet that this flight left");
  });

  test("with no read of it leaving, a day after it was due in settles it", async () => {
    await poll(entry());
    clock(ARR + DAY - 60);
    expect(await summary()).not.toMatch(/^(Flown|Date passed)/);
    expect(await page()).not.toMatch(ASKS);
    clock(ARR + DAY);
    expect(await summary()).toMatch(/^(Flown|Date passed)/);
    expect(await page()).toMatch(ASKS);
  });

  test("a plane that landed and has nothing ahead still tells that it left", async () => {
    await poll(entry());
    clock(LEFT);
    await poll(entry({ left: DEP + 600, landed: ARR }));
    expect(await summary()).toMatch(/^Flown/);
  });
});

test("one that left is no cancelled flight, whatever an old entry of its first plane says", async () => {
  const OTHER = "N746YX";
  addPlane(db, OTHER, "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, OTHER, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
  const old = { ...entry(), status: { text: "Canceled" } };
  await pollOf(PLANE, entry());
  clock(DEP - HOUR);
  await pollOf(PLANE, old, later);
  expect(await summary()).toContain("May be cancelled");
  // Its new plane is read only once the flight is over.
  clock(ARR + HOUR);
  await pollOf(OTHER, entry({ left: DEP + 60, landed: ARR }), later);
  expect(await summary()).not.toContain("ancelled");
  // The first plane's list still holds the entry, that day and past the log's week.
  await pollOf(PLANE, old, later);
  expect(await summary()).not.toContain("ancelled");
  clock(ARR + 9 * DAY);
  pruneAssignmentLog(db, ARR + 9 * DAY);
  await pollOf(PLANE, old, entry({ days: 10 }));
  expect(await summary()).not.toContain("ancelled");
  expect(await page()).not.toContain("cancelled");
});

test("a plane that flew its flight stays on it, though its list turns to an old cancelled entry", async () => {
  await poll(entry());
  clock(ARR + HOUR);
  await poll(entry({ left: DEP + 60, landed: ARR }), later);
  clock(ARR + 2 * HOUR);
  await poll({ ...entry(), status: { text: "Canceled" } }, later);
  expect(await summary()).not.toContain("ancelled");
  clock(ARR + 3 * DAY);
  expect(await summary()).toBe("Flown: UA5591 IAH→ECP · Starlink ✅ N162SY");
});

test("moved to a plane whose list shows it gone, it isn't told as flown by the first", async () => {
  const OTHER = "N746YX";
  addPlane(db, OTHER, "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, OTHER, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
  await pollOf(PLANE, entry());
  clock(ARR + HOUR);
  await pollOf(OTHER, entry({ left: DEP + 60, landed: ARR }), later);
  // Off the schedule too, before its own list is read again.
  expect(db.query("SELECT 1 FROM upcoming_flights WHERE departure_time = ?").all(DEP)).toEqual([]);
  await pollOf(PLANE, { ...entry(), status: { text: "Canceled" } }, later);
  clock(ARR + 3 * DAY);
  expect(await summary()).toMatch(/^Date passed: UA5591 · aircraft not confirmed/);
});

test("back at the gate and gone again on another plane, it was flown by that one", async () => {
  const OTHER = "N746YX";
  addPlane(db, OTHER, "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, OTHER, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
  const first = entry({ left: DEP + 60 });
  await pollOf(PLANE, entry());
  clock(DEP + HOUR);
  await pollOf(PLANE, first, later);
  clock(DEP + 2 * HOUR);
  await pollOf(OTHER, entry({ estimated: DEP + 3 * HOUR }), later);
  clock(DEP + 6 * HOUR);
  await pollOf(OTHER, entry({ left: DEP + 3 * HOUR, landed: DEP + 5 * HOUR }), later);
  await pollOf(PLANE, first, later);
  clock(ARR + 3 * DAY);
  expect(await summary()).toMatch(/^Flown: UA5591 IAH→ECP · Starlink ✅ N746YX/);
  expect(await page()).toContain("had a Starlink plane");
});

test("the last flight out and the next morning's of one number stay two", async () => {
  const OTHER = "N746YX";
  addPlane(db, OTHER, "Starlink", { aircraft: "Embraer E175LL" });
  addFleet(db, OTHER, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
  const morning = entry({ days: 10 / 24 });
  await pollOf(PLANE, entry());
  await pollOf(OTHER, morning);
  clock(ARR + HOUR);
  await pollOf(PLANE, entry({ left: DEP + 60, landed: ARR }), later);
  expect(
    db
      .query("SELECT dep_date, withdrawn_at, departed_at FROM flight_assignment_log ORDER BY 1")
      .all()
  ).toMatchObject([
    { dep_date: DATE, withdrawn_at: null, departed_at: DEP + 60 },
    { dep_date: "2026-12-24", withdrawn_at: null, departed_at: null },
    { dep_date: "2026-12-25" },
  ]);
  await pollOf(OTHER, { ...morning, status: { text: "Canceled" } }, later);
  const off = db.query("SELECT dep_date FROM cancelled_departures WHERE cancelled_at > 0").all();
  expect(off).toEqual([{ dep_date: "2026-12-24" }]);
});

test("a final calendar stays final when the flight then reads as cancelled", async () => {
  // Due out 7 AM on the 23rd in Houston, on a plane that we don't follow.
  const dep = utc("2026-12-23T13:00:00Z");
  const slot = {
    origin: "IAH",
    destination: "ECP",
    departure_time: dep,
    arrival_time: dep + 2 * HOUR,
    tail_number: "N12345",
    aircraft_model: "Embraer E175LL",
  };
  const answer = (leg: object) => setAssignmentFetcher((async () => [leg]) as never);
  const look = () =>
    bodyOf(createApp(db), `/api/check-flight?flight_number=UA5591&date=${DATE}`, UA);
  const event = async () => {
    const { text } = await bodyOf(createApp(db), `/cal/UA5591/${DATE}.ics`, UA);
    return {
      text: text.replace(/\r\n /g, ""),
      sequence: Number(text.match(/SEQUENCE:(\d+)/)?.[1]),
      modified: text.match(/LAST-MODIFIED:(\w+)/)?.[1] ?? "",
    };
  };
  clock(dep - 3 * HOUR);
  answer(slot);
  await look();
  clock(dep + 27 * HOUR);
  const final = await event();
  expect(final.text).toContain("This calendar is final");
  answer({ ...slot, tail_number: null, cancelled: true });
  await look();
  const after = await event();
  expect(after.text).toContain("Listed as cancelled");
  expect(after.sequence).toBeGreaterThan(final.sequence);
  expect(after.modified >= final.modified).toBe(true);
});

test("a departure has left when any plane on it did, or a day after it was due in", () => {
  const row = { departure_time: DEP, arrival_time: ARR };
  expect(hasLeft([row, { ...row, departed_at: LEFT }], LEFT)).toBe(true);
  expect(hasLeft([row], ARR + DAY - 1)).toBe(false);
  expect(hasLeft([row], ARR + DAY)).toBe(true);
  expect(hasLeft([{ departure_time: null, arrival_time: null }], ARR)).toBe(true);
  expect(hasLeft([], ARR)).toBe(true);
});

test("a number that leaves several airports is past its date once it is over at all of them", () => {
  // UA5501's usual start is Oklahoma City; its evening leg leaves San Francisco.
  const at = (iso: string) => ({ date: DATE, daysOut: -1, nowSec: utc(iso) });
  const zones = { originZone: "America/Chicago", otherZones: ["America/Los_Angeles"] };
  expect(datePassed({ ...at("2026-12-24T07:28:00Z"), ...zones })).toBe(false);
  expect(datePassed({ ...at("2026-12-24T08:00:00Z"), ...zones })).toBe(true);
  expect(datePassed({ ...at("2026-12-24T07:28:00Z"), originZone: "America/Chicago" })).toBe(true);
});

test("a leg whose plane the feed then lists on another flight over the same hours is not told as its own", async () => {
  const flown = () =>
    getTailRecentFlights(db, "UA", PLANE, ARR + 5 * HOUR).map((f) => f.flight_number);
  const other = {
    identification: { id: null, row: 2, number: { default: "UA5333" }, callsign: "SKW5333" },
    airport: { ...entry().airport, destination: { code: { iata: "SBA", icao: "KSBA" } } },
  };
  await poll(entry());
  clock(ARR + 600);
  const out = DEP + 1260;
  const time = {
    scheduled: { departure: out, arrival: ARR + 3 * HOUR },
    estimated: { departure: null, arrival: null },
    real: { departure: out, arrival: null },
  };
  await poll({ ...other, time }, later);
  clock(ARR + 5 * HOUR);
  expect(flown()).not.toContain("UA5591");
});

describe("a plane whose own list shows that it flew the flight", () => {
  const OTHER = "N746YX";
  const HUB = "airlinestarlinktracker.com";
  const other = { ...later, identification: { ...later.identification, row: 2 } };
  /** Another flight of the plane's over the same hours, which takes it off this one. */
  const instead = {
    ...entry(),
    identification: { id: null, row: 3, number: { default: "UA5777" }, callsign: "SKW5777" },
    airport: {
      origin: { code: { iata: "IAH", icao: "KIAH" } },
      destination: { code: { iata: "MSN", icao: "KMSN" } },
    },
  };
  const flew = entry({ left: DEP + 600, landed: ARR });
  // 11:30 PM in Houston on the 23rd and 1 AM on the 24th: the UTC day is the 24th at both.
  const EVENING = utc("2026-12-24T05:30:00Z");
  const NEXT_DAY = utc("2026-12-24T07:00:00Z");

  beforeEach(() => {
    addPlane(db, OTHER, "Starlink", { aircraft: "Embraer E175LL" });
    addFleet(db, OTHER, "confirmed", { aircraftType: "Embraer E175LL", verifiedWifi: "Starlink" });
  });

  function withoutStarlink() {
    db.run("UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = ?", [OTHER]);
    db.run(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat' WHERE tail_number = ?",
      [OTHER]
    );
  }

  /** Both flight APIs and the assistants' tool, where no lookup is made. */
  async function assistantsName(tail: string) {
    const q = `flight_number=UA5591&date=${DATE}`;
    for (const path of ["/api/check-flight", "/api/check-any-flight"]) {
      const body = await jsonOf(createApp(db), `${path}?${q}`, HUB);
      expect(body.hasStarlink).toBe(true);
      expect(body.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual([tail]);
    }
    const { text } = await mcpTool(createApp(db), HUB, "check_flight", {
      flight_number: "UA5591",
      date: DATE,
    });
    expect(text).toContain("verified Starlink aircraft");
    expect(text).toContain(tail);
  }

  /** The page and the calendar name `tail` that evening, the assistants' answers
   * too once the date is over, and the calendar still does past the log's week. */
  async function allSayItFlew(tail: string) {
    clock(EVENING);
    expect(await page()).toContain(`Yes — UA5591 on Dec 23 had Starlink (${tail}`);
    expect(await summary()).toContain(`Starlink ✅ ${tail}`);

    clock(NEXT_DAY);
    const text = await page();
    expect(text).toContain("had a Starlink plane");
    expect(text).toContain(tail);
    expect(text).not.toContain("can't confirm");
    expect(await summary()).toBe(`Flown: UA5591 IAH→ECP · Starlink ✅ ${tail}`);
    await assistantsName(tail);

    clock(ARR + 9 * DAY);
    pruneAssignmentLog(db, ARR + 9 * DAY);
    expect(await summary()).toBe(`Flown: UA5591 IAH→ECP · Starlink ✅ ${tail}`);
  }

  test("last seen on it nine hours before", async () => {
    clock(DEP - 9 * HOUR);
    await poll(entry());
    clock(ARR + HOUR);
    await poll(flew, later);
    await allSayItFlew(PLANE);
  });

  test("never seen on it before it left", async () => {
    await poll(entry());
    clock(DEP - 2 * HOUR);
    await poll(instead, later);
    await pollOf(OTHER, other);
    clock(ARR + HOUR);
    await pollOf(OTHER, flew, other);
    await allSayItFlew(OTHER);
  });

  test("taken off it and put back", async () => {
    await poll(entry());
    clock(DEP - 2 * HOUR);
    await poll(instead, later);
    clock(ARR + HOUR);
    await poll(flew, later);
    await allSayItFlew(PLANE);
  });

  test("listed under a second number too, only its own gets the plane", async () => {
    const echo = {
      ...flew,
      identification: { id: null, row: 4, number: { default: "UA162" }, callsign: "SKW162" },
    };
    clock(DEP - 9 * HOUR);
    await poll(entry());
    clock(ARR + HOUR);
    await poll(echo, flew, later);
    await allSayItFlew(PLANE);
    const echoed = await bodyOf(createApp(db), `/check-flight/UA162/${DATE}`, UA);
    expect(readableText(echoed.text)).not.toContain("had a Starlink plane");
  });

  test("come late from a flight it was due to be on still, it flew both", async () => {
    const before = {
      ...entry(),
      identification: { id: null, row: 5, number: { default: "UA5777" }, callsign: "SKW5777" },
      airport: {
        origin: { code: { iata: "MSN", icao: "KMSN" } },
        destination: { code: { iata: "IAH", icao: "KIAH" } },
      },
      time: {
        scheduled: { departure: DEP - 2 * HOUR, arrival: DEP + HOUR },
        estimated: { departure: null, arrival: null },
        real: { departure: DEP - 2 * HOUR, arrival: DEP + HOUR / 2 },
      },
    };
    clock(DEP - 9 * HOUR);
    await poll(before);
    clock(DEP + 4 * HOUR);
    await poll(entry({ left: DEP + HOUR, landed: DEP + 3 * HOUR }), before, later);
    clock(NEXT_DAY);
    expect(await page()).toContain("had a Starlink plane");
    expect(await summary()).toContain(`Starlink ✅ ${PLANE}`);
    const other = `/check-flight/UA5777/${DATE}`;
    expect(readableText((await bodyOf(createApp(db), other, UA)).text)).toContain(
      "had a Starlink plane"
    );
  });

  test("flown by a plane without, after a Starlink plane left and turned back", async () => {
    withoutStarlink();
    await poll(entry());
    await pollOf(OTHER, other);
    clock(DEP + 4 * HOUR);
    await pollOf(OTHER, entry({ left: DEP + 2 * HOUR, landed: DEP + 3.5 * HOUR }), other);
    clock(DEP + 5 * HOUR);
    await poll(entry({ left: DEP + 60 }), later);
    clock(NEXT_DAY);
    expect(await page()).toContain("did not have a Starlink plane");
    expect(await summary()).toBe("Flown: UA5591 · No Starlink (N746YX)");
  });

  test("fitted after it flew, it had none", async () => {
    withoutStarlink();
    clock(DEP - 2 * HOUR);
    await pollOf(OTHER, other);
    db.run("UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = ?", [OTHER]);
    db.run(
      "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?",
      [OTHER]
    );
    clock(ARR + HOUR);
    await pollOf(OTHER, flew, other);
    clock(EVENING);
    expect(await page()).not.toContain("had Starlink");
    clock(NEXT_DAY);
    expect(await page()).toContain("did not have a Starlink plane");
    expect(await summary()).toBe("Flown: UA5591 · No Starlink (N746YX)");
  });

  test("with no read of its Wi-Fi from before it left, nothing is said of it", async () => {
    clock(ARR + HOUR);
    await pollOf(OTHER, flew, other);
    clock(EVENING);
    expect(await page()).not.toContain("had Starlink");
    expect(db.query("SELECT 1 FROM flight_assignment_log WHERE dep_date = ?").all(DATE)).toEqual(
      []
    );
  });
});
