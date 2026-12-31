/**
 * A leg taken off a plane before it flew is not told as flown on it. When a
 * flight moves to a plane whose schedule we don't follow, the old plane's next
 * read lists other flights in the leg's place and no newer row ever replaces
 * the old one: on 22 Dec 2026 the route page said UA793 "flew on N37532", and
 * its odds counted the flight as a Starlink one, while N87442 flew it.
 *
 * The opposite mistake is worse, so most cases here are legs a read may lack
 * though the plane flew them: flown and landed, a short answer, a blank one.
 *
 * Seeded through the updater's own writer on a fresh database, with the clock
 * set to each read; the times of the first case are the ones production read.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { flownDepartureRecords } from "../src/api/flown-record";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { getStarlinkDeparturesLeft } from "../src/database/airports";
import {
  getAssignmentHistory,
  getSightedAircraft,
  logFlightAssignments,
} from "../src/database/assignment-log";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { getTailRecentFlights } from "../src/database/tails";
import { createApp } from "../src/server/app";
import { flownSummary } from "../src/utils/ics";
import { addFleet, addPlane, jsonOf, makeFreshDb } from "./helpers";

const TAIL = "N37532";
const OTHER = "N14249";

/** "22 17:54" is 17:54 UTC on 22 December 2026. */
const utc = (at: string) => {
  const [day, clock] = at.split(" ");
  return Date.parse(`2026-12-${day}T${clock}:00Z`) / 1000;
};
const leg = (flight_number: string, pair: string, from: string, to: string) => {
  const [departure_airport, arrival_airport] = pair.split("-");
  return {
    flight_number,
    departure_airport,
    arrival_airport,
    departure_time: utc(from),
    arrival_time: utc(to),
  };
};
type Leg = ReturnType<typeof leg>;

const INTO = leg("UA2151", "EWR-FLL", "22 13:30", "22 16:48");
const UA793 = leg("UA793", "FLL-EWR", "22 17:54", "22 20:58");
const ONWARD = leg("UA2858", "EWR-PHX", "22 22:12", "23 03:49");
const TO_HOUSTON = leg("UA699", "FLL-IAH", "22 18:55", "22 21:45");
const LATER = leg("UA707", "IAH-SJD", "23 15:36", "23 18:43");

afterEach(() => setSystemTime());

function freshDb(): Database {
  const db = makeFreshDb();
  for (const tail of [TAIL, OTHER]) {
    addPlane(db, tail, "Starlink");
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink" });
  }
  return db;
}

/** The flight updater's read of `tail` at `when`, listing `flights`, and
 * `landed` as flown where the read names those too. */
function read(db: Database, when: string, flights: Leg[], tail = TAIL, landed?: Leg[]): void {
  setSystemTime(new Date(utc(when) * 1000));
  updateFlights(db, tail, flights, landed);
  updateLastFlightCheck(db, tail, true);
}

const history = (db: Database, l: Leg, date = "2026-12-22") =>
  getAssignmentHistory(db, ["UA"], [l.flight_number], date);

const takenOff = (db: Database, l: Leg, date?: string, tail = TAIL) => {
  const row = history(db, l, date).find((r) => r.tail_number === tail);
  if (!row) throw new Error(`no row for ${l.flight_number} on ${tail}`);
  return row.withdrawn_at != null;
};

/** The route board's row for the leg's flight on the leg's date, read at `when`. */
function boardRow(db: Database, l: Leg, when: string, date = "2026-12-22") {
  const nowSec = utc(when);
  setSystemTime(new Date(nowSec * 1000));
  const board = buildRouteFlightBoard(
    AIRLINES.UA,
    createReaderFactory(db)("UA"),
    l.departure_airport,
    l.arrival_airport,
    { date, nowSec }
  );
  const row = board.flights.find((f) => f.flight_number === l.flight_number);
  if (!row) throw new Error(`${l.flight_number} is not on the board`);
  return row;
}

describe("a leg whose plane is read on another flight over the same hours", () => {
  /** UA793 as production read it: at 09:49, then at 18:16, after its departure time. */
  function swapped(): Database {
    const db = freshDb();
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 18:16", [TO_HOUSTON, LATER]);
    return db;
  }

  test("is not told as flown on it by any page", () => {
    const db = swapped();
    expect(takenOff(db, UA793)).toBe(true);

    const row = boardRow(db, UA793, "23 02:00");
    expect(row.assignment).toBeNull();
    expect(row.summary).not.toContain(TAIL);
    const flown = getTailRecentFlights(db, "UA", TAIL, utc("23 02:00"));
    expect(flown.map((f) => f.flight_number)).toEqual(["UA2151"]);
    const [departure] = flownDepartureRecords(history(db, UA793));
    expect(departure.confirmed).toBe(false);
    expect(flownSummary("UA793", departure.record)).toContain("aircraft not confirmed");
    db.close();
  });

  test("counts for nothing in the flight's odds, and the flight stays on the board", () => {
    const db = freshDb();
    const daily = [18, 19, 20].map((d) => leg("UA793", "FLL-EWR", `${d} 17:54`, `${d} 20:58`));
    for (const [i, l] of daily.entries()) read(db, `${18 + i} 16:00`, [l], OTHER);
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 18:16", [TO_HOUSTON, LATER]);

    const row = boardRow(db, UA793, "23 02:00", "2026-12-23");
    expect(row.departures_logged).toBe(4);
    expect(row.n_observations).toBe(3);
    expect(row.history?.recent?.map((r) => r.tail)).toEqual([OTHER, OTHER, OTHER]);
    db.close();
  });

  test("before it was due to leave, too", () => {
    const db = freshDb();
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 17:10", [TO_HOUSTON, LATER]);
    expect(takenOff(db, UA793)).toBe(true);
    db.close();
  });

  test("a calendar doesn't call it flown however late the plane was seen on it", () => {
    const db = freshDb();
    read(db, "22 15:00", [INTO, UA793, ONWARD]);
    expect(flownSummary("UA793", history(db, UA793)[0])).toContain("Flown: UA793");
    read(db, "22 17:10", [TO_HOUSTON, LATER]);
    expect(flownSummary("UA793", history(db, UA793)[0])).toContain("aircraft not confirmed");
    db.close();
  });

  test("a leg a lookup put on the plane goes the same way", () => {
    const db = freshDb();
    logFlightAssignments(db, "UA", TAIL, [UA793], utc("22 12:00"), undefined, "lookup");
    read(db, "22 17:10", [TO_HOUSTON, LATER]);
    expect(takenOff(db, UA793)).toBe(true);
    expect(
      getSightedAircraft(db, ["UA"], ["UA793"], "2026-12-20").map((r) => r.tail_number)
    ).toEqual([]);
    db.close();
  });
});

describe("the airport's Starlink departures already gone", () => {
  const gone = (db: Database) =>
    getStarlinkDeparturesLeft(db, "UA", utc("22 23:59"), "FLL").map((d) => d.departure_time);

  test("leave out one whose plane was taken off", () => {
    const db = freshDb();
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 18:16", [TO_HOUSTON, LATER]);
    read(db, "22 22:30", [LATER]);
    expect(gone(db)).toEqual([TO_HOUSTON.departure_time]);
    db.close();
  });

  test("keep one that went to a second plane and back", () => {
    const db = freshDb();
    read(db, "22 17:00", [UA793, ONWARD]);
    read(db, "22 17:20", [UA793, ONWARD], OTHER);
    read(db, "22 17:50", [TO_HOUSTON, LATER], OTHER);
    read(db, "22 21:30", [ONWARD]);
    expect(gone(db)).toEqual([UA793.departure_time]);
    db.close();
  });
});

describe("a short leg due to have landed when the swap is first read", () => {
  // N632SY's page listed both, 21 minutes apart out of Denver.
  const UA5771 = leg("UA5771", "DEN-ASE", "22 16:00", "22 16:52");
  const UA5333 = leg("UA5333", "DEN-SBA", "22 16:21", "22 19:05");
  const BACK = leg("UA5334", "SBA-DEN", "22 19:45", "22 22:10");

  test("is off the plane's page once it is read on a flight over the same minutes", () => {
    const db = freshDb();
    read(db, "22 12:00", [UA5771]);
    read(db, "22 17:30", [UA5333, BACK], TAIL, []);
    expect(takenOff(db, UA5771)).toBe(true);
    read(db, "22 23:00", [LATER]);
    const flown = getTailRecentFlights(db, "UA", TAIL, utc("23 02:00"));
    expect(flown.map((f) => f.flight_number)).toEqual(["UA5334", "UA5333"]);
    db.close();
  });

  test("stays where the overlap is only a delay: the next leg leaves from where it landed", () => {
    const db = freshDb();
    const late = { ...UA5771, arrival_time: utc("22 17:25") };
    read(db, "22 16:10", [late]);
    read(db, "22 17:30", [leg("UA5772", "ASE-DEN", "22 17:20", "22 18:15"), BACK], TAIL, []);
    expect(takenOff(db, UA5771)).toBe(false);
    db.close();
  });

  test("stays where the read lists nothing over the same minutes", () => {
    const db = freshDb();
    read(db, "22 12:00", [UA5771]);
    read(db, "22 17:30", [BACK], TAIL, []);
    expect(takenOff(db, UA5771)).toBe(false);
    db.close();
  });

  test("goes when the flight over the same minutes has landed too", () => {
    const db = freshDb();
    read(db, "22 12:00", [UA5771]);
    read(db, "22 19:30", [BACK], TAIL, [UA5333]);
    expect(takenOff(db, UA5771)).toBe(true);
    db.close();
  });

  test("stays where the read says the plane flew it, retimed or not, beside a stale flight", () => {
    for (const flown of [UA5771, { ...UA5771, departure_time: utc("22 16:10") }]) {
      const db = freshDb();
      read(db, "22 12:00", [UA5771]);
      read(db, "22 17:30", [UA5333, BACK], TAIL, [flown]);
      expect(takenOff(db, UA5771)).toBe(false);
      db.close();
    }
  });

  test("stays where the read lists it landed at another airport than planned", () => {
    const db = freshDb();
    read(db, "22 12:00", [UA5771]);
    // The feed gives the callsign, the log keeps the number it is sold under.
    const diverted = { ...UA5771, flight_number: "SKW5771", arrival_airport: "GJT" };
    read(db, "22 19:30", [BACK], TAIL, [diverted]);
    expect(takenOff(db, UA5771)).toBe(false);
    db.close();
  });

  test("goes when the plane flew another flight out at the same minute", () => {
    const db = freshDb();
    const other = { ...UA5333, departure_time: UA5771.departure_time };
    read(db, "22 12:00", [UA5771]);
    read(db, "22 15:00", [other, BACK]);
    read(db, "22 19:30", [BACK], TAIL, [other]);
    expect(takenOff(db, UA5771)).toBe(true);
    expect(takenOff(db, UA5333)).toBe(false);
    db.close();
  });

  test("stays after a read that doesn't say what the plane flew", () => {
    const db = freshDb();
    read(db, "22 12:00", [UA5771]);
    read(db, "22 17:30", [UA5333, BACK]);
    expect(takenOff(db, UA5771)).toBe(false);
    db.close();
  });
});

describe("a leg whose plane is next read leaving from somewhere else", () => {
  test("is taken off", () => {
    const db = freshDb();
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 17:10", [leg("UA1088", "FLL-ORD", "22 23:10", "23 02:30")]);
    expect(takenOff(db, UA793)).toBe(true);
    db.close();
  });
});

describe("a leg whose plane is read on another flight out at the same minute", () => {
  // SFO, 22 Dec 2026: the route page gave UA1320 to a plane at 13:12 that had
  // been read on UA589, out at the same minute, at 09:40.
  const SANTA_BARBARA = leg("UA1320", "SFO-SBA", "23 03:10", "23 04:20");
  const SANTA_ANA = leg("UA589", "SFO-SNA", "23 03:10", "23 04:45");
  const HOME = leg("UA2210", "SNA-SFO", "23 13:00", "23 14:35");
  const DATE = "2026-12-22";

  afterEach(() => {
    setAssignmentFetcher(null);
    setRouteFetcher(null);
  });

  function moved(): Database {
    const db = freshDb();
    read(db, "22 01:30", [SANTA_BARBARA]);
    read(db, "22 09:40", [SANTA_ANA, HOME]);
    return db;
  }

  test("is taken off, and the plane stays on the flight it moved to", () => {
    const db = moved();
    expect(takenOff(db, SANTA_BARBARA, DATE)).toBe(true);
    expect(takenOff(db, SANTA_ANA, DATE)).toBe(false);
    expect(boardRow(db, SANTA_BARBARA, "22 13:12").assignment).toBeNull();
    expect(boardRow(db, SANTA_ANA, "22 13:12").assignment?.tail_number).toBe(TAIL);
    db.close();
  });

  test("gets one answer from the route's list and from the flight's own check", async () => {
    setAssignmentFetcher(async () => []);
    setRouteFetcher(async () => []);
    const db = moved();
    setSystemTime(new Date(utc("22 13:12") * 1000));
    const app = createApp(db);
    const host = SITES.united.canonicalHost;
    const both = async ({ flight_number, departure_airport: o, arrival_airport: d }: Leg) => {
      const list = (await jsonOf(
        app,
        `/api/route-flights?origin=${o}&destination=${d}&date=${DATE}`,
        host
      )) as { flights: { flight_number: string; assignment: { tail_number: string } | null }[] };
      const check = (await jsonOf(
        app,
        `/api/check-flight?flight_number=${flight_number}&date=${DATE}&origin=${o}&destination=${d}`,
        host
      )) as { flights: { tail_number: string }[] };
      return [
        list.flights.find((f) => f.flight_number === flight_number)?.assignment?.tail_number,
        check.flights[0]?.tail_number,
      ];
    };
    expect(await both(SANTA_BARBARA)).toEqual([undefined, undefined]);
    expect(await both(SANTA_ANA)).toEqual([TAIL, TAIL]);
    db.close();
  });

  test("comes back when the plane is read on it again", () => {
    const db = moved();
    read(db, "22 17:30", [SANTA_BARBARA]);
    expect(takenOff(db, SANTA_BARBARA, DATE)).toBe(false);
    expect(takenOff(db, SANTA_ANA, DATE)).toBe(true);
    db.close();
  });
});

describe("a leg the plane may well have flown stays, though the read lacks it", () => {
  const stays: Array<[string, string, Leg[]]> = [
    ["dropped shortly before departure, the rest of the day unchanged", "22 17:40", [ONWARD]],
    ["dropped shortly after departure, the rest of the day unchanged", "22 18:10", [ONWARD]],
    [
      "a short answer that skips the leg after it as well",
      "22 17:10",
      [leg("UA2058", "PHX-SFO", "23 13:00", "23 15:16")],
    ],
    [
      "landed, and the plane now on a new day",
      "22 21:10",
      [leg("UA1048", "EWR-CUN", "22 23:00", "23 03:20")],
    ],
    [
      "listed at the same minute under another number",
      "22 17:10",
      [{ ...UA793, flight_number: "UA2793" }, ONWARD],
    ],
    [
      "listed beside another day's flights over the same hours",
      "22 17:10",
      [UA793, TO_HOUSTON, LATER],
    ],
  ];
  test.each(stays)("%s", (_, when, flights) => {
    const db = freshDb();
    read(db, "22 16:50", [UA793, ONWARD, leg("UA2058", "PHX-SFO", "23 13:00", "23 15:16")]);
    read(db, when, flights);
    expect(takenOff(db, UA793)).toBe(false);
    expect(boardRow(db, UA793, "23 02:00").assignment?.label).toEndWith(`flew on ${TAIL}`);
    db.close();
  });

  test("sent to another airport under its own number, on the row a lookup wrote", () => {
    // A lookup of AS810 logs a Hawaiian plane under Alaska, so the read adds a
    // row of its own under Hawaiian and leaves the lookup's to be judged.
    const plane = "N380HA";
    const AS810 = leg("AS810", "HNL-SEA", "22 18:00", "22 23:40");
    const db = freshDb();
    addPlane(db, plane, "Starlink", { airline: "HA", aircraft: "Airbus A330-243" });
    logFlightAssignments(db, "AS", plane, [AS810], utc("22 12:00"), undefined, "lookup");
    read(db, "22 17:10", [{ ...AS810, arrival_airport: "PDX" }], plane);
    expect(getAssignmentHistory(db, ["AS"], ["AS810"], "2026-12-22")[0].withdrawn_at).toBeNull();
    db.close();
  });

  test("delayed: still listed past its departure time, then landed late", () => {
    const db = freshDb();
    read(db, "22 16:50", [UA793, ONWARD]);
    read(db, "22 19:30", [UA793, ONWARD]);
    read(db, "22 23:40", [ONWARD, leg("UA2058", "PHX-SFO", "23 13:00", "23 15:16")]);
    expect(takenOff(db, UA793)).toBe(false);
    db.close();
  });

  test("one blank read takes nothing off", () => {
    const db = freshDb();
    read(db, "22 16:50", [UA793, ONWARD]);
    read(db, "22 17:30", []);
    expect(takenOff(db, UA793)).toBe(false);
    db.close();
  });
});

describe("dropped, then listed again", () => {
  test("the plane is back on the leg, and is told as having flown it", () => {
    const db = freshDb();
    read(db, "22 09:49", [INTO, UA793, ONWARD]);
    read(db, "22 14:00", [TO_HOUSTON, LATER]);
    expect(takenOff(db, UA793)).toBe(true);
    read(db, "22 17:30", [UA793, ONWARD]);
    expect(takenOff(db, UA793)).toBe(false);
    expect(takenOff(db, TO_HOUSTON)).toBe(true);
    const row = boardRow(db, UA793, "23 02:00");
    expect(row.assignment?.label).toEndWith(`flew on ${TAIL}`);
    db.close();
  });
});

describe("the same flight moved to a plane we do follow", () => {
  /** What every page says of UA793 once it has flown, with OTHER's row still standing. */
  function said(db: Database) {
    expect(takenOff(db, UA793)).toBe(true);
    expect(takenOff(db, UA793, undefined, OTHER)).toBe(false);
    const [dated] = flownDepartureRecords(history(db, UA793));
    const row = boardRow(db, UA793, "23 02:00");
    return { label: row.assignment?.label, draws: row.n_observations, dated: dated.confirmed };
  }

  test("is told on the new plane, read on it last", () => {
    const db = freshDb();
    read(db, "22 12:30", [INTO, UA793, ONWARD]);
    read(db, "22 16:30", [UA793, ONWARD], OTHER);
    read(db, "22 17:10", [TO_HOUSTON, LATER]);
    const { label, ...rest } = said(db);
    expect(label).toEndWith(`flew on ${OTHER}`);
    expect(rest).toEqual({ draws: 1, dated: true });
    db.close();
  });

  test("is told on neither, when the plane read on it last was taken off", () => {
    const db = freshDb();
    read(db, "22 12:30", [UA793, ONWARD], OTHER);
    read(db, "22 16:00", [INTO, UA793, ONWARD]);
    read(db, "22 17:10", [TO_HOUSTON, LATER]);
    expect(said(db)).toEqual({ label: undefined, draws: 0, dated: false });
    db.close();
  });
});

describe("a red-eye that crosses the date line", () => {
  // Leaves Honolulu at 23:30 on the 21st, 09:30 UTC on the 22nd, and lands in
  // Guam on the 23rd, local time.
  const OUT = leg("UA201", "HNL-GUM", "22 09:30", "22 17:20");
  const BACK = leg("UA200", "GUM-HNL", "22 21:25", "23 04:40");

  test("in the air when read, it stays on its own date", () => {
    const db = freshDb();
    read(db, "22 03:00", [OUT, BACK]);
    read(db, "22 12:00", [BACK]);
    expect(takenOff(db, OUT, "2026-12-21")).toBe(false);
    db.close();
  });

  test("swapped off, that date's row alone is taken off", () => {
    const db = freshDb();
    const dayBefore = leg("UA201", "HNL-GUM", "21 09:30", "21 17:20");
    read(db, "21 03:00", [dayBefore]);
    read(db, "22 03:00", [OUT, BACK]);
    read(db, "22 08:00", [leg("UA1557", "HNL-SFO", "22 09:10", "22 14:10")]);
    expect(takenOff(db, OUT, "2026-12-21")).toBe(true);
    expect(takenOff(db, dayBefore, "2026-12-20")).toBe(false);
    db.close();
  });
});

describe("a plane last seen on the flight long before departure", () => {
  // UA5871, 22 Dec 2026: only a lookup ever saw N964SW on it, and N946SW flew it.
  test("was assigned, and isn't said to have flown", () => {
    const db = freshDb();
    logFlightAssignments(db, "UA", TAIL, [UA793], utc("22 09:49"), undefined, "lookup");
    expect(boardRow(db, UA793, "23 02:00").assignment?.label).toEndWith(`was assigned ${TAIL}`);
    logFlightAssignments(db, "UA", TAIL, [UA793], utc("22 17:00"), undefined, "lookup");
    expect(boardRow(db, UA793, "23 02:00").assignment?.label).toEndWith(`flew on ${TAIL}`);
    db.close();
  });
});
