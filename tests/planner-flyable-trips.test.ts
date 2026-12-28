/**
 * The planner suggests trips that can be flown, or says what isn't known.
 *
 * On 24 Dec 2026, 50 of the 187 trips it gave for that day held a flight our
 * schedule for the day lacked, 92 of 374 told the traveller that "any flight
 * works" for a leg (on 29 of them we knew no flight at all, 9 had none that
 * connects), and three showed another day's time. A search made in the
 * afternoon still led with trips that had left in the morning.
 *
 * What a flight's absence means was measured on eleven reads of the schedule
 * (offSchedule in the predictor): one never logged at hours that are in gets a
 * Starlink plane about one time in seven. On mainline that is a flight on
 * another plane; on Express it is mostly one that doesn't run that day.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { esc } from "../src/client/esc";
import { renderResults } from "../src/client/route-planner";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { type Itinerary, emptyPlanMessage, planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const NOW = Date.parse("2026-12-23T14:00:00Z") / 1000;
const TODAY = "2026-12-23";
const TOMORROW = "2026-12-24";
const FRIDAY = "2027-01-08";
const HOUR = 3600;
const DAY = 24 * HOUR;

/** Midnight UTC, `offset` days from 23 December, plus `hour`. */
const at = (offset: number, hour: number) =>
  Date.parse(`${TODAY}T00:00:00Z`) / 1000 + offset * DAY + hour * HOUR;

let db: Database;

interface Flight {
  fn: string;
  pair: [string, string];
  /** Departure, hours after midnight UTC, and block time. */
  hour: number;
  hours: number;
  tail?: string;
}

function log(f: Flight, offset: number, shift = 0) {
  const dep = at(offset, f.hour) + shift;
  const tail = f.tail ?? "N111UA";
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    f.fn,
    departureLocalDate(f.pair[0], dep),
    ...f.pair,
    tail,
    tail === "N900UA" ? 0 : 1,
    dep,
    dep + f.hours * HOUR,
    NOW - DAY,
    NOW - HOUR
  );
}

/** Down to fly on the day: on its plane's schedule, and logged. */
function plan(f: Flight, offset: number, shift = 0) {
  const dep = at(offset, f.hour) + shift;
  db.query(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
        arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(f.tail ?? "N111UA", f.fn, ...f.pair, dep, dep + f.hours * HOUR, NOW - HOUR);
  log(f, offset, shift);
}

/** Flown on a Starlink plane each of the last six days. */
const flown = (f: Flight) => {
  for (let d = -6; d <= -1; d++) log(f, d);
};

/** Logged for the day on a Starlink plane that was taken off it since. */
function takenOff(f: Flight, offset: number) {
  log(f, offset);
  db.query(
    "UPDATE flight_assignment_log SET withdrawn_at = last_seen WHERE flight_number = ? AND departure_time >= ?"
  ).run(f.fn, at(offset, 0));
}

/** The day's schedule is in: as many Starlink departures logged as on any day,
 * from `from` hours after midnight UTC to `to`. */
function dayIn(offsets: number[], from = 12, to = 32, anHour = 6) {
  for (const d of offsets)
    for (let n = 0; n < anHour * (to - from); n++) {
      const hour = from + n / anHour;
      const fn = `UA${3000 + Math.round(hour * 12)}`;
      log({ fn, pair: ["GRB", "ORD"], hour, hours: 1, tail: "N333UA" }, d);
    }
}

// Omaha to Seattle by way of Denver or Salt Lake City; no nonstop.
const OMA_DEN: Flight = { fn: "UA1000", pair: ["OMA", "DEN"], hour: 16, hours: 1.5 };
const DEN_SEA: Flight = { fn: "UA1001", pair: ["DEN", "SEA"], hour: 19, hours: 3 };
const OMA_SLC: Flight = { fn: "UA1002", pair: ["OMA", "SLC"], hour: 16, hours: 1.5 };
const SLC_SEA: Flight = { fn: "UA1003", pair: ["SLC", "SEA"], hour: 19, hours: 3 };

const reader = () => createReaderFactory(db)("UA");
const search = (date: string | null, from = "OMA", to = "SEA") =>
  planRoute(reader(), from, to, {
    maxItineraries: 12,
    ...(date ? { targetDateUnix: Date.parse(`${date}T12:00:00Z`) / 1000 } : {}),
  });
const flights = (its: Itinerary[]) =>
  its.map((it) => it.legs.map((l) => l.flight_number).join("+"));

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
});
afterAll(() => {
  setSystemTime();
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737-900", fleet: "mainline" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737-900" });
  addPlane(db, "N333UA", "Starlink", { aircraft: "Embraer E175LR", fleet: "express" });
  addFleet(db, "N333UA", "confirmed", { aircraftType: "Embraer E175LR", fleet: "express" });
  addFleet(db, "N900UA", "negative", {
    aircraftType: "Airbus A319-131",
    verifiedWifi: "None",
    verifiedAt: NOW - DAY,
  });
  dayIn([-3, -2, -1, 0, 1]);
});

describe("a flight that isn't on the searched day's schedule", () => {
  beforeEach(() => {
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC, SLC_SEA]) flown(f);
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC]) plan(f, 1);
    // SLC-SEA is on the planner's map from another day only.
    plan(SLC_SEA, 2);
  });

  test("an Express flight's trip is left out while another can be flown", () => {
    db.query(
      "UPDATE flight_assignment_log SET flight_number = 'UA4003', tail_number = 'N333UA' WHERE flight_number = 'UA1003'"
    ).run();
    db.query(
      "UPDATE upcoming_flights SET flight_number = 'UA4003', tail_number = 'N333UA' WHERE flight_number = 'UA1003'"
    ).run();
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries)).toEqual(["UA1000+UA1001"]);
    expect(itineraries[0].legs.every((l) => l.seen_on_date === true)).toBe(true);
  });

  test("a mainline one mostly flies on another plane: its trip comes last and says so", () => {
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries)).toEqual(["UA1000+UA1001", "UA1002+UA1003"]);
    expect(itineraries[1].coverage).toBe("partial");
    expect(itineraries[1].legs.map((l) => l.seen_on_date)).toEqual([true, false]);
  });

  test("a day whose schedule isn't in rests on what each flight usually does", () => {
    const { itineraries } = search(FRIDAY);
    expect(flights(itineraries).sort()).toEqual(["UA1000+UA1001", "UA1002+UA1003"]);
    for (const l of itineraries.flatMap((it) => it.legs)) {
      expect(l.seen_on_date).toBeUndefined();
      expect(l.time_basis).toBe("usual");
    }
  });

  test("undated, both trips stand and nothing is said of a day", () => {
    const { itineraries } = search(null);
    expect(flights(itineraries).sort()).toEqual(["UA1000+UA1001", "UA1002+UA1003"]);
    expect(itineraries.flatMap((it) => it.legs).some((l) => "seen_on_date" in l)).toBe(false);
  });

  test("a log too thin to judge a day by judges none", () => {
    db.query("DELETE FROM flight_assignment_log WHERE departure_airport = 'GRB'").run();
    expect(flights(search(TOMORROW).itineraries).sort()).toEqual([
      "UA1000+UA1001",
      "UA1002+UA1003",
    ]);
  });
});

describe("how far ahead the schedule is read", () => {
  const EXPRESS_ON: Flight = { ...SLC_SEA, fn: "UA4003", tail: "N333UA" };
  beforeEach(() => {
    db.query("DELETE FROM flight_assignment_log WHERE departure_airport = 'GRB'").run();
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC, EXPRESS_ON]) flown(f);
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC]) plan(f, 1);
    plan(EXPRESS_ON, 3);
  });
  const both = ["UA1000+UA1001", "UA1002+UA4003"];

  // Green Bay's day is 06:00 to 06:00 UTC: three quarters of it leaves by 18:00.
  const morning = (offsets: number[]) => dayIn(offsets, 6, 18, 12);
  const evening = (offsets: number[]) => dayIn(offsets, 18, 30, 4);
  const legOf = (its: Itinerary[], fn: string) =>
    its.flatMap((it) => it.legs).find((l) => l.flight_number === fn);

  test("a day read only to its afternoon doesn't rule out a later flight", () => {
    morning([-3, -2, -1, 0, 1]);
    evening([-4, -3, -2, -1, 0]);
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries).sort()).toEqual(both);
    expect(legOf(itineraries, "UA4003")?.seen_on_date).toBeUndefined();
  });

  test("the same day read to its end does", () => {
    morning([-3, -2, -1, 0, 1]);
    evening([-4, -3, -2, -1, 0, 1]);
    expect(flights(search(TOMORROW).itineraries)).toEqual(["UA1000+UA1001"]);
  });

  test("36 hours and more ahead nothing is ruled out, however full the day", () => {
    morning([-3, -2, -1, 0, 1, 2]);
    evening([-4, -3, -2, -1, 0, 1, 2]);
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC]) plan(f, 2);
    // Christmas Day's 19:00 UTC departure is 53 hours off.
    const { itineraries } = search("2026-12-25");
    expect(flights(itineraries).sort()).toEqual(both);
    expect(legOf(itineraries, "UA4003")?.seen_on_date).toBeUndefined();
  });
});

describe("when no trip is sure", () => {
  beforeEach(() => {
    for (const f of [OMA_SLC, SLC_SEA]) flown(f);
    plan(OMA_SLC, 1);
    plan(SLC_SEA, 2);
  });

  test("the only trip stays, and its unseen leg says so", () => {
    const { itineraries, empty } = search(TOMORROW);
    expect(empty).toBeNull();
    expect(flights(itineraries)).toEqual(["UA1002+UA1003"]);
    expect(itineraries[0].legs.map((l) => l.seen_on_date)).toEqual([true, false]);
  });

  test("the API, the page and the assistants' tool say the same", async () => {
    const app = createApp(db);
    const res = await app.dispatch(
      req(`/api/plan-route?origin=OMA&destination=SEA&date=${TOMORROW}`, UA)
    );
    const body = (await res.json()) as { itineraries: Itinerary[] };
    expect(body.itineraries[0].legs.map((l) => l.seen_on_date)).toEqual([true, false]);

    const out = { innerHTML: "" };
    renderResults(out, body, false);
    const [, unseen] = body.itineraries[0].legs;
    expect(out.innerHTML).toContain(esc(unseen.odds_note as string));
    expect(out.innerHTML).toContain(">Leaves 10:00 AM");

    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "OMA",
      destination: "SEA",
      date: TOMORROW,
    });
    expect(text).toContain("UA1003");
    expect(text).toContain(unseen.odds_note as string);
  });

  test("an Express leg says it may not fly, never that its odds are low", async () => {
    for (const table of ["flight_assignment_log", "upcoming_flights"])
      db.query(
        `UPDATE ${table} SET flight_number = 'UA4003', tail_number = 'N333UA' WHERE flight_number = 'UA1003'`
      ).run();
    const app = createApp(db);
    const res = await app.dispatch(
      req(`/api/plan-route?origin=OMA&destination=SEA&date=${TOMORROW}`, UA)
    );
    const body = (await res.json()) as { itineraries: Itinerary[] };
    const out = { innerHTML: "" };
    renderResults(out, body, false);
    expect(out.innerHTML).toContain(
      "No Starlink plane is assigned to it on Dec 24 so far. It may fly on another plane, or not at all."
    );
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "OMA",
      destination: "SEA",
      date: TOMORROW,
    });
    expect(text).toContain(`no Starlink aircraft is assigned to it on ${TOMORROW} so far: it may`);
    for (const said of [out.innerHTML, text]) expect(said).not.toContain("lower than");
  });
});

describe("a flight whose Starlink plane was taken off it", () => {
  const regional = (f: Flight, fn: string): Flight => ({ ...f, fn, tail: "N333UA" });

  test("an Express one stays, after the trips that are on the schedule", () => {
    // Better usual odds than the other trip, which is confirmed at 95%.
    const [a, b] = [regional(OMA_SLC, "UA4002"), regional(SLC_SEA, "UA4003")];
    for (const f of [OMA_DEN, DEN_SEA, a, b]) flown(f);
    for (const f of [OMA_DEN, DEN_SEA, a]) plan(f, 1);
    plan(b, 2);
    takenOff(b, 1);
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries)).toEqual(["UA1000+UA1001", "UA4002+UA4003"]);
    expect(itineraries[1].legs.map((l) => l.seen_on_date)).toEqual([true, false]);
  });

  test("a trip on the schedule leads even with Starlink odds on one leg only", async () => {
    const [a, b] = [regional(OMA_SLC, "UA4002"), regional(SLC_SEA, "UA4003")];
    const plain: Flight = { ...DEN_SEA, fn: "UA1005", tail: "N900UA" };
    for (const f of [OMA_DEN, plain, a, b]) flown(f);
    for (const f of [OMA_DEN, a]) plan(f, 1);
    log(plain, 1);
    plan(b, 2);
    takenOff(b, 1);
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries)).toEqual(["UA1000+UA1005", "UA4002+UA4003"]);
    expect(itineraries.map((it) => it.coverage)).toEqual(["partial", "full"]);
    const { text } = await mcpTool(createApp(db), UA, "plan_starlink_itinerary", {
      origin: "OMA",
      destination: "SEA",
      date: TOMORROW,
    });
    expect(text).toMatch(/\n1\. .*[\s\S]*UA1005[\s\S]*\n2\. .*[\s\S]*UA4003/);
    expect(text).toContain("no Starlink aircraft is assigned to that day come last");
  });

  test("mainline ones are left out within 18 hours of leaving", () => {
    for (const f of [OMA_DEN, DEN_SEA, OMA_SLC, SLC_SEA]) flown(f);
    for (const f of [OMA_DEN, DEN_SEA]) plan(f, 1);
    for (const f of [OMA_SLC, SLC_SEA]) {
      plan(f, 2);
      takenOff(f, 1);
    }
    expect(flights(search(TOMORROW).itineraries)).toEqual(["UA1000+UA1001", "UA1002+UA1003"]);
    setSystemTime(new Date(at(1, 6) * 1000));
    expect(flights(search(TOMORROW).itineraries)).toEqual(["UA1000+UA1001"]);
  });

  test("one another plane was found on keeps that day's time", () => {
    for (const f of [OMA_DEN, DEN_SEA]) flown(f);
    plan(DEN_SEA, 1);
    // The first leg flies on a plane without Starlink, 25 minutes late on its usual time.
    log({ ...OMA_DEN, tail: "N900UA" }, 1, 25 * 60);
    const [trip] = search(TOMORROW).itineraries;
    expect(trip.legs[0].seen_on_date).toBe(true);
    expect(trip.legs[0].typical_departure).toBe("10:25 AM");
  });
});

describe("times", () => {
  test("a leg shows the searched day's own time, not the newest day's", () => {
    for (const f of [OMA_DEN, DEN_SEA]) flown(f);
    plan(OMA_DEN, 1);
    plan(DEN_SEA, 1);
    plan(OMA_DEN, 2, 20 * 60);
    plan(DEN_SEA, 2, -20 * 60);
    const [trip] = search(TOMORROW).itineraries;
    expect(trip.legs.map((l) => l.typical_departure)).toEqual(["10:00 AM", "12:00 PM"]);
    expect(trip.connection_minutes).toEqual([90]);
    expect(trip.elapsed_hours).toBeCloseTo(6, 6);
  });
});

describe("the day a leg lands on", () => {
  const drawn = (its: Itinerary[]) => {
    const out = { innerHTML: "" };
    renderResults(out, { itineraries: its } as Parameters<typeof renderResults>[1], false);
    return out.innerHTML;
  };

  test("a night flight says that it lands the next day, a day flight says nothing", () => {
    // 9:30 PM in Denver to 5:45 AM in Newark, and on from there at 8 AM.
    const night: Flight = { fn: "UA1010", pair: ["DEN", "EWR"], hour: 28.5, hours: 6.25 };
    const on: Flight = { fn: "UA1011", pair: ["EWR", "BTV"], hour: 13, hours: 1.25 };
    for (const f of [night, on]) {
      flown(f);
      plan(f, 2);
    }
    for (const date of [FRIDAY, null]) {
      const [trip] = search(date, "DEN", "BTV").itineraries;
      expect(flights([trip])).toEqual(["UA1010+UA1011"]);
      expect(trip.legs.map((l) => l.arrival_day_offset)).toEqual([1, undefined]);
      expect(drawn([trip])).toContain("leaves 9:30 PM, lands 5:45 AM the next day<");
      expect(drawn([trip])).toContain(`leaves 8:00 AM, lands 9:15 AM${date ? " · Jan 9" : ""}<`);
    }
  });

  test("over the date line the clock alone would mislead: the dates decide", () => {
    // 5 PM in Tokyo to 9:30 AM in San Francisco, the same day; 12:30 AM to noon the day before.
    // 11 PM in San Francisco to 7 AM in Singapore, two days on.
    const far: Flight[] = [
      { fn: "UA1012", pair: ["NRT", "SFO"], hour: 8, hours: 9.5 },
      { fn: "UA1013", pair: ["NRT", "HNL"], hour: 15.5, hours: 6.5 },
      { fn: "UA1014", pair: ["SFO", "SIN"], hour: 7, hours: 16 },
    ];
    for (const f of far) {
      flown(f);
      plan(f, 2);
    }
    const leg = (from: string, to: string) => search(FRIDAY, from, to).itineraries[0].legs[0];
    expect(leg("NRT", "SFO").arrival_day_offset).toBeUndefined();
    expect(leg("NRT", "HNL").arrival_day_offset).toBe(-1);
    expect(leg("SFO", "SIN").arrival_day_offset).toBe(2);
    expect(drawn(search(FRIDAY, "NRT", "HNL").itineraries)).toContain("12:00 PM the day before<");
    expect(drawn(search(FRIDAY, "SFO", "SIN").itineraries)).toContain("7:00 AM two days later<");
  });

  test("a later leg's own day stands beside the hour it leaves", () => {
    const leg = { route: "A-B", probability: 0.9, confidence: "high", n_observations: 9 };
    const legs = [
      { ...leg, flight_number: "UA1", typical_departure: "8:00 PM", date: "2027-01-02" },
      {
        ...leg,
        flight_number: "UA2",
        typical_departure: "10:00 PM",
        typical_arrival: "6:00 AM",
        arrival_day_offset: 1,
        date: "2027-01-03",
      },
    ];
    const trip = { legs, via: ["B"], coverage: "full" } as unknown as Itinerary;
    expect(drawn([trip])).toContain("leaves 10:00 PM on Jan 3, lands 6:00 AM the next day<");
  });
});

describe("a leg without Starlink odds", () => {
  // Flown every day on a plane without Starlink, so under the odds floor.
  const plain = (f: Flight): Flight => ({ ...f, tail: "N900UA" });

  test("names the flight that connects, with its time and the wait", () => {
    flown(OMA_DEN);
    plan(OMA_DEN, 1);
    flown(plain(DEN_SEA));
    // Better placed on the clock, but it leaves before the first leg lands.
    flown(plain({ ...DEN_SEA, fn: "UA1005", hour: 17 }));
    const { itineraries } = search(TOMORROW);
    expect(flights(itineraries)).toEqual(["UA1000+UA1001"]);
    const [trip] = itineraries;
    expect(trip.coverage).toBe("partial");
    expect(trip.schedule).toBe("same_day");
    expect(trip.connection_minutes).toEqual([90]);
    expect(trip.legs[1].typical_departure).toBe("12:00 PM");
    expect(trip.legs[1].probability).toBeLessThan(0.3);
    // We don't follow its plane, so the day's schedule says nothing of it.
    expect(trip.legs[1].seen_on_date).toBeUndefined();
  });

  test("with no flight that connects, the trip is offered only when nothing else is", () => {
    flown(OMA_DEN);
    plan(OMA_DEN, 1);
    flown(plain({ ...DEN_SEA, hour: 17 }));
    const alone = search(TOMORROW).itineraries;
    expect(flights(alone)).toEqual(["UA1000+(any)"]);
    expect(alone[0].connection_minutes).toEqual([null]);

    for (const f of [OMA_SLC, SLC_SEA]) flown(f);
    for (const f of [OMA_SLC, SLC_SEA]) plan(f, 1);
    expect(flights(search(TOMORROW).itineraries)).toEqual(["UA1002+UA1003"]);
  });
});

describe("a search for today", () => {
  const EVENING: Flight = { fn: "UA1010", pair: ["OMA", "DEN"], hour: 22, hours: 1.5 };
  const EVENING_ON: Flight = { fn: "UA1011", pair: ["DEN", "SEA"], hour: 25, hours: 3 };

  beforeEach(() => {
    for (const f of [OMA_DEN, DEN_SEA]) {
      flown(f);
      plan(f, 0);
    }
    setSystemTime(new Date(at(0, 20) * 1000));
  });

  test("never opens with a flight that has left", () => {
    for (const f of [EVENING, EVENING_ON]) {
      flown(f);
      plan(f, 0);
    }
    expect(flights(search(TODAY).itineraries)).toEqual(["UA1010+UA1011"]);
  });

  test("says so when every trip has left", () => {
    const { itineraries, empty } = search(TODAY);
    expect(itineraries).toEqual([]);
    expect(empty).toEqual({ kind: "departed" });
  });

  test("a search for yesterday is left as it is", () => {
    expect(flights(search("2026-12-22").itineraries)).toEqual(["UA1000+UA1001"]);
  });
});

describe("a nonstop that has left", () => {
  // The best trip of the day until 19:00 UTC; the connection leaves at 21:00.
  const NONSTOP: Flight = { fn: "UA1020", pair: ["OMA", "SEA"], hour: 19, hours: 3.5 };
  const LATER: Flight = { ...NONSTOP, fn: "UA1021", hour: 23 };
  const FIRST: Flight = { ...OMA_DEN, fn: "UA1030", hour: 21 };
  const SECOND: Flight = { ...DEN_SEA, fn: "UA1031", hour: 24 };
  const at20 = () => setSystemTime(new Date(at(0, 20) * 1000));

  beforeEach(() => {
    flown(NONSTOP);
    for (const f of [FIRST, SECOND]) {
      // Starlink on four days of six, against the nonstop's six.
      for (let d = -6; d <= -1; d++) log({ ...f, tail: d % 3 === 0 ? "N900UA" : "N111UA" }, d);
      plan(f, 2);
    }
  });

  const dayPlan = (date = TODAY) =>
    planRoute(reader(), "OMA", "SEA", {
      maxItineraries: 12,
      targetDateUnix: Date.parse(`${date}T12:00:00Z`) / 1000,
    });

  test("is the better trip until it leaves, and no trip after", () => {
    expect(dayPlan().empty).toMatchObject({ kind: "nonstop_better", flight_number: "UA1020" });
    expect(dayPlan().baseline?.departed).toBeUndefined();
    at20();
    const { itineraries, empty, baseline } = dayPlan();
    expect(empty).toBeNull();
    expect(flights(itineraries)).toEqual(["UA1030+UA1031"]);
    expect(baseline).toMatchObject({ flight_number: "UA1020", departed: true });
    // Tomorrow's has not left.
    expect(dayPlan(TOMORROW).empty).toMatchObject({ kind: "nonstop_better" });
  });

  test("is still the better trip where the connection has no plane yet", () => {
    db.query("DELETE FROM flight_assignment_log WHERE departure_airport = 'GRB'").run();
    expect(dayPlan().empty).toMatchObject({ kind: "nonstop_better" });
    dayIn([-3, -2, -1, 0, 1]);
    expect(dayPlan().empty).toMatchObject({ kind: "nonstop_better" });
  });

  test("gives way to one still to leave", () => {
    for (let d = -6; d <= -1; d++) log({ ...LATER, tail: d < -4 ? "N900UA" : "N111UA" }, d);
    at20();
    const { baseline } = dayPlan();
    expect(baseline?.flight_number).toBe("UA1021");
    expect(baseline?.departed).toBeUndefined();
  });

  test("a late one's page and tool never say it has left, only that it was due to", async () => {
    at20();
    const app = createApp(db);
    const body = (await (
      await app.dispatch(req(`/api/plan-route?origin=OMA&destination=SEA&date=${TODAY}`, UA))
    ).json()) as Parameters<typeof renderResults>[1];
    const out = { innerHTML: "" };
    renderResults(out, body, false);
    expect(out.innerHTML).toContain("nonstops that we know of were due to leave already");
    expect(out.innerHTML).not.toContain("Nonstop baseline");
    const ask = { origin: "OMA", destination: "SEA", date: TODAY };
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", ask);
    expect(text).toContain("were due to leave already");
    expect(text).not.toContain("UA1020");

    setSystemTime(new Date(at(0, 27) * 1000));
    expect(emptyPlanMessage({ kind: "departed" }, "SEA")).toContain("were due to leave already");
    const none = await mcpTool(app, UA, "plan_starlink_itinerary", ask);
    expect(none.text).not.toMatch(/book(ing)? the/i);
  });
});
