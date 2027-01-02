import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { DATED_PAGE_READS, resolveFlightVerdict } from "../src/api/check-flight-core";
import { type AdsbFlightDraw, ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  cacheFlightRoute,
  getMeta,
  metaJobStamps,
  setMeta,
  setupTables,
} from "../src/database/database";
import {
  ANSWER_OUTCOMES,
  type AnswerOutcome,
  type DayAheadAnswer,
  answerOutcomes,
} from "../src/database/day-ahead-answers";
import { createReaderFactory } from "../src/database/reader";
import { metrics, normalizeAnswerOutcome } from "../src/observability/metrics";
import {
  ASKED_TO_KEY,
  COUNTED_TO_KEY,
  askDayAhead,
  countAnswerRecord,
  formatAnswerRecord,
  formatAnswerTypes,
  outcomeOf,
  planesOnLeg,
  startAnswerRecordJobs,
} from "../src/scripts/answer-record";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, makeFreshDb, req, utc } from "./helpers";

const NOW = utc("2026-06-10T15:00:00Z");
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Leaves inside the ten minutes before NOW + 24 h: the first pass asks about it. */
const DEP = NOW + DAY - 5 * 60;

let db: Database;
let lines: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  lines = [];
  const keep = (line: unknown) => {
    lines.push(String(JSON.parse(String(line)).message));
  };
  spies = (["log", "warn", "error"] as const).map((k) =>
    spyOn(console, k).mockImplementation(keep)
  );
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
  setSystemTime();
  db.close();
});

const listed = (tail: string) => {
  addFleet(db, tail, "confirmed");
  addPlane(db, tail, "Starlink");
};
const without = (tail: string) => addFleet(db, tail, "negative", { verifiedWifi: "Viasat" });

interface Row extends DayAheadAnswer {
  outcome: AnswerOutcome | null;
  flown_tail: string | null;
}
const rows = () =>
  db.query("SELECT * FROM day_ahead_answers ORDER BY departure_time").all() as Row[];

function addDraw(
  flight: string,
  tail: string,
  first: number,
  o: { from?: string; to?: string; hours?: number; landed?: number } = {}
) {
  const last = first + (o.hours ?? 3) * HOUR;
  db.query(
    `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    flight,
    tail,
    first,
    last,
    o.from ?? null,
    o.to ?? null,
    o.landed ?? (o.to ? last + 600 : null)
  );
}

const answer = (o: Partial<DayAheadAnswer> = {}): DayAheadAnswer => ({
  flight_number: "UA100",
  flight_date: "2026-06-11",
  origin: "IAH",
  destination: "EWR",
  departure_time: DEP,
  tail_number: "N1",
  asked_at: DEP - DAY,
  ...o,
});

/** Counts UA from the date after `after`, as if the first pass had run before it. */
const countFrom = (after: string, now: number) => {
  setMeta(db, COUNTED_TO_KEY, after, "UA");
  return countAnswerRecord(db, "UA", now);
};
/** Late enough for 2026-06-11 to be over everywhere, and no later date. */
const AFTER_11 = utc("2026-06-13T13:00:00Z");

describe("the yes kept is the yes a traveller got", () => {
  const page = async (flight: string, date: string) =>
    resolveFlightVerdict(AIRLINES.UA, createReaderFactory(db)("UA"), flight, date, {
      ...DATED_PAGE_READS,
      now: NOW,
    });

  test("kept exactly where the dated page's own answer is yes", async () => {
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    // Listed, then read without it by our own checks: the page says no.
    addPlane(db, "N101");
    without("N101");
    addFlight(db, "N101", "UA101", "IAH", DEP);
    addPlane(db, "N102", "Viasat");
    addFleet(db, "N102", "unknown");
    addFlight(db, "N102", "UA102", "IAH", DEP);
    // Not on any list: never a yes.
    addFleet(db, "N103", "unknown");
    addFlight(db, "N103", "UA103", "IAH", DEP);
    // Listed and not read yet: the page counts it.
    addFleet(db, "N104", "unknown");
    addPlane(db, "N104");
    addFlight(db, "N104", "UA104", "IAH", DEP);

    await askDayAhead(db, "UA", NOW);
    const kept = new Set(rows().map((r) => r.flight_number));
    for (const n of ["UA100", "UA101", "UA102", "UA103", "UA104"]) {
      const verdict = await page(n, "2026-06-11");
      expect([n, kept.has(n)]).toEqual([n, verdict.kind === "scheduled"]);
    }
    expect([...kept].sort()).toEqual(["UA100", "UA104"]);
    expect(rows()[0]).toMatchObject({
      flight_date: "2026-06-11",
      origin: "IAH",
      destination: "EWR",
      departure_time: DEP,
      tail_number: "N100",
      asked_at: NOW,
      outcome: null,
    });
  });

  test("the served dated page says yes for the flight kept and not for the one that isn't", async () => {
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    addPlane(db, "N101");
    without("N101");
    addFlight(db, "N101", "UA101", "IAH", DEP);
    await askDayAhead(db, "UA", NOW);
    expect(rows().map((r) => r.flight_number)).toEqual(["UA100"]);
    const app = createApp(db);
    const html = async (n: string) => {
      const res = await app.dispatch(
        req(`/check-flight/${n}/2026-06-11`, "unitedstarlinktracker.com")
      );
      expect(res.status).toBe(200);
      return res.text();
    };
    expect(await html("UA100")).toContain("N100");
    expect(await html("UA100")).toMatch(/Yes/);
    expect(await html("UA101")).not.toMatch(/<h1[^>]*>[^<]*Yes/);
  });

  test("a sighting the schedule rows no longer hold is asked about too", async () => {
    listed("N100");
    logFlightAssignments(
      db,
      "UA",
      "N100",
      [
        {
          flight_number: "UA100",
          departure_airport: "IAH",
          arrival_airport: "EWR",
          departure_time: DEP,
          arrival_time: DEP + 3 * HOUR,
        },
      ],
      NOW - HOUR
    );
    await askDayAhead(db, "UA", NOW);
    expect(rows().map((r) => r.tail_number)).toEqual(["N100"]);
  });

  test("nothing outside is asked", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    await askDayAhead(db, "UA", NOW);
    countFrom("2026-06-10", AFTER_11);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  test("a flight that turns to a yes after its mark is not kept", async () => {
    await askDayAhead(db, "UA", NOW);
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    await askDayAhead(db, "UA", NOW + 600);
    expect(rows()).toEqual([]);
  });

  test("another airline's flights are left alone", async () => {
    addFleet(db, "N900AS", "confirmed", { airline: "AS" });
    addPlane(db, "N900AS", "Starlink", { airline: "AS" });
    addFlight(db, "N900AS", "AS100", "SEA", DEP, { airline: "AS" });
    expect(await askDayAhead(db, "UA", NOW)).toEqual({ asked: 0, kept: 0 });
  });

  test("a callsign or a ferry number nobody can ask about is skipped", async () => {
    listed("N100");
    addFlight(db, "N100", "SKW302M", "IAH", DEP);
    addFlight(db, "N100", "UA12345", "IAH", DEP + 60);
    expect((await askDayAhead(db, "UA", NOW)).asked).toBe(0);
  });
});

describe("a flight is kept once", () => {
  test("under both spellings of a regional number", async () => {
    listed("N200SY");
    addFlight(db, "N200SY", "SKW5212", "DEN", DEP, { arrivalAirport: "LBB" });
    logFlightAssignments(
      db,
      "UA",
      "N200SY",
      [
        {
          flight_number: "UA5212",
          departure_airport: "DEN",
          arrival_airport: "LBB",
          departure_time: DEP,
          arrival_time: DEP + 2 * HOUR,
        },
      ],
      NOW - HOUR
    );
    await askDayAhead(db, "UA", NOW);
    expect(rows().map((r) => [r.flight_number, r.origin])).toEqual([["UA5212", "DEN"]]);
  });

  test("each leg of a number that flies several in a day is its own", async () => {
    listed("N200SY");
    const legs = [
      ["DEN", "GJT", 0],
      ["GJT", "MTJ", 2],
      ["MTJ", "DEN", 4],
    ] as const;
    for (const [from, to, h] of legs) {
      addFlight(db, "N200SY", "SKW5212", from, DEP + h * HOUR, { arrivalAirport: to });
    }
    for (let t = NOW; t <= NOW + 5 * HOUR; t += 600) await askDayAhead(db, "UA", t);
    expect(rows().map((r) => `${r.origin}-${r.destination}`)).toEqual([
      "DEN-GJT",
      "GJT-MTJ",
      "MTJ-DEN",
    ]);
  });

  test("the date is the local one where it leaves", async () => {
    listed("N100");
    // 05:00Z on the 12th is the evening of the 11th in Honolulu, and 15:00
    // on the 12th in Guam.
    const at = utc("2026-06-12T05:00:00Z");
    addFlight(db, "N100", "UA200", "HNL", at, { arrivalAirport: "GUM" });
    addFlight(db, "N100", "UA201", "GUM", at, { arrivalAirport: "HNL" });
    await askDayAhead(db, "UA", at - DAY + 300);
    const dates = Object.fromEntries(rows().map((r) => [r.flight_number, r.flight_date]));
    expect(dates).toEqual({ UA200: "2026-06-11", UA201: "2026-06-12" });
  });

  test("passes that overlap and a restart never keep it twice", async () => {
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    await askDayAhead(db, "UA", NOW);
    await askDayAhead(db, "UA", NOW);
    // The mark lost with the row kept: a restored meta row, say.
    db.query("DELETE FROM meta WHERE key = ?").run(`UA:${ASKED_TO_KEY}`);
    await askDayAhead(db, "UA", NOW);
    expect(rows()).toHaveLength(1);
  });

  test("a flight moved past local midnight is still one, under the date first asked about", async () => {
    listed("N100");
    // 22:30 in Houston on the 11th, then 01:30 on the 12th.
    const evening = utc("2026-06-12T03:30:00Z");
    addFlight(db, "N100", "UA100", "IAH", evening);
    await askDayAhead(db, "UA", evening - DAY + 300);
    db.query("UPDATE upcoming_flights SET departure_time = ?").run(evening + 3 * HOUR);
    for (let h = 1; h <= 4; h++) await askDayAhead(db, "UA", evening - DAY + h * HOUR);
    expect(rows().map((r) => [r.flight_date, r.departure_time])).toEqual([["2026-06-11", evening]]);
  });

  test("one moved by most of a day within its date keeps its first answer", async () => {
    listed("N100");
    // 01:00 in Houston, then 14:30.
    const early = utc("2026-06-11T06:00:00Z");
    addFlight(db, "N100", "UA100", "IAH", early);
    await askDayAhead(db, "UA", early - DAY + 300);
    db.query("UPDATE upcoming_flights SET departure_time = ?").run(early + 13.5 * HOUR);
    for (let h = 1; h <= 14; h++) await askDayAhead(db, "UA", early - DAY + h * HOUR);
    expect(rows().map((r) => r.departure_time)).toEqual([early]);
    expect(Number(getMeta(db, ASKED_TO_KEY, "UA"))).toBe(early + 14 * HOUR);
  });

  test("the next day's departure of the same number is a new flight", async () => {
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    // Twenty hours on: late one day, early the next.
    addFlight(db, "N100", "UA100", "IAH", DEP + 20 * HOUR);
    for (let h = 0; h <= 21; h++) await askDayAhead(db, "UA", NOW + h * HOUR);
    expect(rows().map((r) => r.flight_date)).toEqual(["2026-06-11", "2026-06-12"]);
  });
});

describe("stops and restarts", () => {
  test("a pass after a short stop asks about what it missed; one after hours counts as late", async () => {
    listed("N100");
    await askDayAhead(db, "UA", NOW);
    addFlight(db, "N100", "UA100", "IAH", NOW + DAY + 10 * 60);
    addFlight(db, "N100", "UA101", "IAH", NOW + DAY + 2.5 * HOUR);
    await askDayAhead(db, "UA", NOW + 3 * HOUR);
    const [early, onTime] = rows();
    expect(outcomeOf(early, [], new Map()).outcome).toBe("late");
    expect(outcomeOf(onTime, [], new Map()).outcome).toBe("unheard");
  });

  test("a stop of more than a day is said, and what left meanwhile is not made up", async () => {
    listed("N100");
    await askDayAhead(db, "UA", NOW);
    addFlight(db, "N100", "UA100", "IAH", NOW + DAY + HOUR);
    await askDayAhead(db, "UA", NOW + DAY + 2 * HOUR);
    expect(rows()).toEqual([]);
    expect(lines.filter((l) => l.includes("no answers kept"))).toHaveLength(1);
    expect(lines.find((l) => l.includes("no answers kept"))).toContain(
      "2026-06-11T15:00 to 2026-06-11T17:00"
    );
  });

  test("the first date counted is the first one held whole", async () => {
    await askDayAhead(db, "UA", NOW);
    // Departures from 15:00Z on the 11th are asked about; the 12th has begun
    // nowhere before 10:00Z on the 11th, the 13th nowhere before the mark.
    expect(getMeta(db, COUNTED_TO_KEY, "UA")).toBe("2026-06-12");
    const first = countAnswerRecord(db, "UA", NOW + 30 * DAY)[0];
    expect(first.date).toBe("2026-06-13");
  });

  test("nothing is counted before the first pass", () => {
    expect(countAnswerRecord(db, "UA", NOW)).toEqual([]);
  });
});

describe("the plane that flew", () => {
  const equipped = new Map<string, number | null>([
    ["N1", null],
    ["N2", utc("2026-01-01T00:00:00Z")],
    ["N3", utc("2026-06-12T00:00:00Z")],
    ["N4", utc("2026-06-11T00:00:00Z")],
  ]);
  const draw = (tail: string, o: Partial<AdsbFlightDraw> = {}): AdsbFlightDraw => ({
    flight_number: "UA100",
    tail_number: tail,
    first_seen: DEP + 600,
    last_seen: DEP + 3 * HOUR,
    origin: "IAH",
    destination: "EWR",
    landed_at: DEP + 3 * HOUR + 300,
    ...o,
  });
  const say = (draws: AdsbFlightDraw[], a = answer()) => outcomeOf(a, draws, equipped).outcome;

  test("right on the plane named, and on another that has it", () => {
    expect(say([draw("N1")])).toBe("right");
    expect(outcomeOf(answer(), [draw("N2")], equipped)).toEqual({
      outcome: "right",
      flownTail: "N2",
    });
  });

  test("wrong on one without it, however late the change", () => {
    expect(say([draw("N9")])).toBe("wrong");
  });

  test("a delay of hours is still the flight; the next day's is not", () => {
    expect(say([draw("N9", { first_seen: DEP + 5 * HOUR })])).toBe("wrong");
    expect(say([draw("N9", { first_seen: DEP + DAY })])).toBe("unheard");
    expect(say([draw("N9", { first_seen: DEP - 2 * HOUR, last_seen: DEP - HOUR })])).toBe(
      "unheard"
    );
  });

  test("one end seen on the ground is enough; another leg's ends are not", () => {
    expect(say([draw("N9", { origin: null })])).toBe("wrong");
    expect(say([draw("N9", { destination: null, landed_at: null })])).toBe("wrong");
    expect(say([draw("N9", { origin: "ORD", destination: "SFO" })])).toBe("unheard");
  });

  test("seen at neither end is judged by number and hour, under a word of its own", () => {
    const nowhere = { origin: null, destination: null, landed_at: null };
    expect(say([draw("N1", nowhere)])).toBe("unplaced_right");
    expect(say([draw("N9", nowhere)])).toBe("unplaced_wrong");
    // A plane that was placed decides alone.
    expect(say([draw("N1"), draw("N9", nowhere)])).toBe("right");
    // Two such planes that disagree are not guessed between either.
    expect(say([draw("N1", nowhere), draw("N9", nowhere)])).toBe("unclear");
  });

  test("a plane that turned back gives way to the one that flew", () => {
    expect(
      say([draw("N9", { destination: "IAH" }), draw("N1", { first_seen: DEP + 4 * HOUR })])
    ).toBe("right");
  });

  test("two planes that disagree are not guessed between", () => {
    expect(outcomeOf(answer(), [draw("N1"), draw("N9")], equipped)).toEqual({
      outcome: "unclear",
      flownTail: null,
    });
    expect(say([draw("N1"), draw("N2")])).toBe("right");
  });

  test("a through flight's second leg is read from the draw its first began", () => {
    const second = answer({ origin: "IAH", destination: "MCO" });
    const through = draw("N9", {
      first_seen: DEP - 4 * HOUR,
      last_seen: DEP + 2 * HOUR,
      origin: "SFO",
      destination: "IAH",
      landed_at: DEP - HOUR,
    });
    expect(say([through], second)).toBe("wrong");
    // It landed at the origin and went no further under this number.
    expect(say([{ ...through, last_seen: DEP - HOUR - 300 }], second)).toBe("unheard");
    // It came in late, after the leg was due out, and stopped there.
    expect(say([{ ...through, last_seen: DEP + 300, landed_at: DEP + 600 }], second)).toBe(
      "unheard"
    );
    expect(planesOnLeg(second, [through])).toEqual({ placed: ["N9"], unplaced: [] });
  });

  test("listed on a later day than it left is neither; the same day counts", () => {
    expect(say([draw("N3")])).toBe("unclear");
    expect(say([draw("N4")])).toBe("right");
  });
});

describe("the daily count", () => {
  const keep = (a: DayAheadAnswer) =>
    db
      .query(
        `INSERT INTO day_ahead_answers (airline, flight_date, flight_number, origin, destination, departure_time, tail_number, asked_at)
         VALUES ('UA', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        a.flight_date,
        a.flight_number,
        a.origin,
        a.destination,
        a.departure_time,
        a.tail_number,
        a.asked_at
      );
  const outcome = (n: string) => rows().find((r) => r.flight_number === n)?.outcome;

  test("reads the regional spelling's answer against the plane heard under the marketed number", async () => {
    listed("N200SY");
    without("N201SY");
    addFlight(db, "N200SY", "SKW5212", "DEN", DEP, { arrivalAirport: "LBB" });
    await askDayAhead(db, "UA", NOW);
    addDraw("UA5212", "N201SY", DEP + 600, { from: "DEN", to: "LBB" });
    const [day] = countFrom("2026-06-10", AFTER_11);
    expect(day.outcomes).toMatchObject({ right: 0, wrong: 1 });
    expect(rows()[0]).toMatchObject({ tail_number: "N200SY", flown_tail: "N201SY" });
  });

  const flies = (n: string, from: string, to: string) => cacheFlightRoute(db, n, from, to, null);

  test("a number with a yes on one leg and a no on the other is counted on the yes's leg alone", async () => {
    listed("N100");
    without("N900");
    const fly = (tail: string, from: string, to: string, h: number) =>
      addFlight(db, tail, "UA100", from, DEP + h * HOUR, { arrivalAirport: to });
    fly("N100", "LAX", "MCO", 0);
    addPlane(db, "N900", "Viasat");
    fly("N900", "MCO", "SFO", 4);
    for (let t = NOW; t <= NOW + 5 * HOUR; t += 600) await askDayAhead(db, "UA", t);
    expect(rows().map((r) => [r.origin, r.destination, r.tail_number])).toEqual([
      ["LAX", "MCO", "N100"],
    ]);
    // Only the other leg's plane was heard: no word on the yes, either way.
    addDraw("UA100", "N900", DEP + 4 * HOUR, { from: "MCO", to: "SFO" });
    expect(countFrom("2026-06-10", AFTER_11)[0].outcomes).toMatchObject({
      right: 0,
      wrong: 0,
      unheard: 1,
    });
  });

  test("two legs, both a yes, one swapped: the right one stays right, the other is wrong", async () => {
    for (const t of ["N100", "N101"]) listed(t);
    without("N900");
    addFlight(db, "N100", "UA100", "LAX", DEP, { arrivalAirport: "MCO" });
    addFlight(db, "N101", "UA100", "MCO", DEP + 4 * HOUR, { arrivalAirport: "SFO" });
    for (let t = NOW; t <= NOW + 5 * HOUR; t += 600) await askDayAhead(db, "UA", t);
    addDraw("UA100", "N100", DEP + 600, { from: "LAX", to: "MCO" });
    addDraw("UA100", "N900", DEP + 4 * HOUR + 600, { from: "MCO", to: "SFO" });
    countFrom("2026-06-10", AFTER_11);
    expect(rows().map((r) => [r.origin, r.outcome, r.flown_tail])).toEqual([
      ["LAX", "right", "N100"],
      ["MCO", "wrong", "N900"],
    ]);
  });

  test("a leg that shares an airport with this one doesn't lend it its plane", () => {
    listed("N1");
    without("N900");
    // DEN-ABQ-DEN-SFO: the plane named for DEN-ABQ went unheard, the one on
    // DEN-SFO five hours later was seen at both ends.
    for (const [from, to] of [
      ["DEN", "ABQ"],
      ["ABQ", "DEN"],
      ["DEN", "SFO"],
    ]) {
      flies("UA100", from, to);
    }
    keep(answer({ origin: "DEN", destination: "ABQ" }));
    addDraw("UA100", "N900", DEP + 5 * HOUR, { from: "DEN", to: "SFO" });
    // A diversion is still the flight: the number has no route to Pueblo.
    keep(answer({ flight_number: "UA101", origin: "DEN", destination: "ABQ" }));
    flies("UA101", "DEN", "ABQ");
    addDraw("UA101", "N900", DEP + 600, { from: "DEN", to: "PUB" });
    countFrom("2026-06-10", AFTER_11);
    expect(outcome("UA100")).toBe("unheard");
    expect(outcome("UA101")).toBe("wrong");
  });

  test("has Starlink is the one definition: listed and settled without it is without", () => {
    listed("N1");
    addPlane(db, "N2");
    without("N2");
    addPlane(db, "N3", "Viasat");
    addFleet(db, "N3", "unknown");
    for (const [n, tail] of [
      ["UA1", "N1"],
      ["UA2", "N2"],
      ["UA3", "N3"],
    ]) {
      keep(answer({ flight_number: n }));
      addDraw(n, tail, DEP + 600, { from: "IAH", to: "EWR" });
    }
    countFrom("2026-06-10", AFTER_11);
    expect(["UA1", "UA2", "UA3"].map(outcome)).toEqual(["right", "wrong", "wrong"]);
  });

  test("a plane that left the list since counts as without, one that joined since as neither", () => {
    listed("N1");
    listed("N2");
    keep(answer({ flight_number: "UA1" }));
    keep(answer({ flight_number: "UA2" }));
    addDraw("UA1", "N1", DEP + 600, { from: "IAH", to: "EWR" });
    addDraw("UA2", "N2", DEP + 600, { from: "IAH", to: "EWR" });
    db.query("DELETE FROM starlink_planes WHERE TailNumber = 'N1'").run();
    db.query("UPDATE starlink_planes SET DateFound = '2026-06-12' WHERE TailNumber = 'N2'").run();
    countFrom("2026-06-10", AFTER_11);
    expect(["UA1", "UA2"].map(outcome)).toEqual(["wrong", "unclear"]);
  });

  test("a counted flight keeps its outcome when the list changes later", () => {
    listed("N1");
    keep(answer());
    addDraw("UA100", "N1", DEP + 600, { from: "IAH", to: "EWR" });
    countFrom("2026-06-10", AFTER_11);
    db.query("DELETE FROM starlink_planes").run();
    const [again] = countFrom("2026-06-10", AFTER_11);
    expect(again.outcomes.right).toBe(1);
  });

  test("a date waits until it is over everywhere", () => {
    keep(answer());
    expect(countFrom("2026-06-10", utc("2026-06-13T11:59:00Z"))).toEqual([]);
    expect(outcome("UA100")).toBeNull();
    expect(countFrom("2026-06-10", utc("2026-06-13T12:00:00Z")).map((d) => d.date)).toEqual([
      "2026-06-11",
    ]);
  });

  test("with the radio down every yes is unheard, never right or wrong", () => {
    listed("N1");
    keep(answer({ flight_number: "UA1" }));
    keep(answer({ flight_number: "UA2" }));
    const [day] = countFrom("2026-06-10", AFTER_11);
    expect(day.outcomes).toMatchObject({ right: 0, wrong: 0, unheard: 2 });
    expect(day.sweeps).toBe(0);
  });

  test("a run cut between settling and marking gives the same day when it is done again", () => {
    listed("N1");
    keep(answer({ flight_number: "UA1" }));
    keep(answer({ flight_number: "UA2" }));
    addDraw("UA1", "N1", DEP + 600, { from: "IAH", to: "EWR" });
    const [first] = countFrom("2026-06-10", AFTER_11);
    const [again] = countFrom("2026-06-10", AFTER_11);
    expect(again).toEqual(first);
    // And with its mark in place the date is not counted again.
    expect(countAnswerRecord(db, "UA", AFTER_11)).toEqual([]);
  });

  test("days missed are caught up one by one, a day with no answers among them", () => {
    keep(answer());
    keep(answer({ flight_date: "2026-06-13", departure_time: DEP + 2 * DAY, asked_at: DEP + DAY }));
    const days = countFrom("2026-06-10", utc("2026-06-15T13:00:00Z"));
    expect(days.map((d) => [d.date, d.outcomes.unheard])).toEqual([
      ["2026-06-11", 1],
      ["2026-06-12", 0],
      ["2026-06-13", 1],
    ]);
    expect(lines.filter((l) => l.startsWith("answer-record UA day="))).toHaveLength(3);
    expect(getMeta(db, COUNTED_TO_KEY, "UA")).toBe("2026-06-13");
  });

  test("the line and the gauges carry every outcome, and add up", () => {
    const seen: [string, number, string, string][] = [];
    const gauge = spyOn(metrics, "gauge").mockImplementation((name, value, tags) => {
      seen.push([name, value, String(tags?.airline), String(tags?.outcome)]);
    });
    listed("N1");
    keep(answer({ flight_number: "UA1" }));
    keep(answer({ flight_number: "UA2" }));
    keep(answer({ flight_number: "UA3", asked_at: DEP - 20 * HOUR }));
    addDraw("UA1", "N1", DEP + 600, { from: "IAH", to: "EWR" });
    const sweep = db.query(
      `INSERT INTO adsb_sweeps (swept_at, provider, requests, latency_ms, tails_queried, observed, airborne, matched, mismatched, no_assignment, no_callsign)
       VALUES (?, ?, 1, 1, 1, 1, 1, 1, 0, 0, 0)`
    );
    sweep.run(DEP, "adsb.fi");
    sweep.run(DEP + 300, "adsb.lol");
    const [day] = countFrom("2026-06-10", AFTER_11);
    gauge.mockRestore();
    expect(formatAnswerRecord("UA", day)).toBe(
      "answer-record UA day=2026-06-11 answers=3 right=1 wrong=0 unplaced_right=0 unplaced_wrong=0 not_checked=2 unheard=1 unclear=0 late=1 sweeps=2 whole_fleet=1"
    );
    expect(lines).toContain(formatAnswerRecord("UA", day));
    expect(seen).toEqual(
      ANSWER_OUTCOMES.map((o) => ["answer_record.flights", day.outcomes[o], "united", o])
    );
    expect(seen.reduce((sum, [, n]) => sum + n, 0)).toBe(3);
  });

  test("a flight heard at no airport counts, its share shown; planes that disagree don't", () => {
    for (const t of ["N1", "N2"]) listed(t);
    without("N9");
    for (const n of ["UA1", "UA2", "UA3", "UA4"]) keep(answer({ flight_number: n }));
    addDraw("UA1", "N2", DEP + 600);
    addDraw("UA2", "N9", DEP + 600);
    addDraw("UA3", "N1", DEP + 600);
    addDraw("UA3", "N9", DEP + 900);
    addDraw("UA4", "N9", DEP + 600, { from: "IAH", to: "EWR" });
    const [day] = countFrom("2026-06-10", AFTER_11);
    expect(["UA1", "UA2", "UA3", "UA4"].map(outcome)).toEqual([
      "unplaced_right",
      "unplaced_wrong",
      "unclear",
      "wrong",
    ]);
    expect(formatAnswerRecord("UA", day)).toContain(
      " answers=4 right=1 wrong=2 unplaced_right=1 unplaced_wrong=1 not_checked=1 unheard=0 unclear=1 late=0 "
    );
  });

  test("a line for each type of the plane named, with its wrong flights and what flew", () => {
    const typed = (tail: string, type: string) => {
      listed(tail);
      db.query("UPDATE starlink_planes SET Aircraft = ? WHERE TailNumber = ?").run(type, tail);
    };
    typed("N1", "Boeing 737 MAX 9");
    typed("N2", "Boeing 737-9 MAX");
    typed("N3", "ERJ-175");
    // Off our list since: its type is the fleet's.
    addFleet(db, "N4", "confirmed", { aircraftType: "Boeing 737-824" });
    for (const t of ["N8", "N9"]) without(t);
    const seen = { from: "IAH", to: "EWR" };
    keep(answer({ flight_number: "UA1", tail_number: "N1" }));
    addDraw("UA1", "N9", DEP + 600, seen);
    keep(answer({ flight_number: "UA2", tail_number: "N2", departure_time: DEP + 60 }));
    addDraw("UA2", "N8", DEP + 600);
    addDraw("UA2", "N9", DEP + 600);
    keep(answer({ flight_number: "UA3", tail_number: "N1" }));
    addDraw("UA3", "N1", DEP + 600, seen);
    keep(answer({ flight_number: "UA4", tail_number: "N2" }));
    keep(answer({ flight_number: "UA5", tail_number: "N3" }));
    addDraw("UA5", "N3", DEP + 600);
    keep(answer({ flight_number: "UA6", tail_number: "N4" }));
    keep(answer({ flight_number: "UA7", tail_number: "N5" }));
    const [day] = countFrom("2026-06-10", AFTER_11);
    const said = [
      "answer-record-type UA day=2026-06-11 type=B737-800 answers=1 checked=0 wrong=0",
      'answer-record-type UA day=2026-06-11 type=B737-MAX9 answers=4 checked=3 wrong=2 flights="UA1 IAH-EWR N1>N9, UA2 IAH-EWR N2>several"',
      "answer-record-type UA day=2026-06-11 type=E175 answers=1 checked=1 wrong=0",
      "answer-record-type UA day=2026-06-11 type=unknown answers=1 checked=0 wrong=0",
    ];
    expect(formatAnswerTypes("UA", day)).toEqual(said);
    expect(lines.filter((l) => l.startsWith("answer-record-type "))).toEqual(said);
  });

  test("the days counted before the lines by type came are logged again, once", () => {
    const counted = (date: string) => {
      const noon = utc(`${date}T18:00:00Z`);
      keep(answer({ flight_date: date, departure_time: noon, asked_at: noon - DAY }));
    };
    counted("2026-12-28");
    counted("2026-12-29");
    setMeta(db, COUNTED_TO_KEY, "2026-12-29", "UA");
    const now = utc("2027-01-01T21:00:00Z");
    const dates = () => countAnswerRecord(db, "UA", now).map((d) => d.date);
    expect(dates()).toEqual(["2026-12-28", "2026-12-29", "2026-12-30"]);
    expect(dates()).toEqual([]);
    expect(getMeta(db, COUNTED_TO_KEY, "UA")).toBe("2026-12-30");
  });

  test("answers go after 90 days", () => {
    const old = utc("2026-03-01T12:00:00Z");
    keep(answer({ flight_date: "2026-03-01", departure_time: old, asked_at: old - DAY }));
    keep(answer());
    countFrom("2026-06-10", AFTER_11);
    expect(rows().map((r) => r.flight_date)).toEqual(["2026-06-11"]);
  });
});

describe("wiring", () => {
  test("every outcome is a tag value of its own, and nothing else is", () => {
    for (const o of ANSWER_OUTCOMES) expect(normalizeAnswerOutcome(o)).toBe(o);
    expect(normalizeAnswerOutcome("UA100")).toBe("other");
    expect(normalizeAnswerOutcome(null)).toBe("other");
  });

  test("two jobs on the shared handle, the count stamped so a restart doesn't repeat it", async () => {
    listed("N100");
    addFlight(db, "N100", "UA100", "IAH", DEP);
    const stamps = metaJobStamps(db);
    const jobs = startAnswerRecordJobs(db, stamps);
    try {
      expect(jobs).toHaveLength(2);
      for (const j of jobs) await j.tick();
    } finally {
      for (const j of jobs) j.stop();
    }
    expect(rows().map((r) => r.flight_number)).toEqual(["UA100"]);
    expect(stamps.read("answer_record")).toBeGreaterThan(0);
  });

  test("passes in one hour build the odds model once between them", async () => {
    // Listed, never read, and held by a hangar note, which SQL reads by the
    // real clock: answered with odds.
    addFleet(db, "N100", "unknown");
    addPlane(db, "N100");
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, holds_until, read_at)
       VALUES ('UA', 'N100', 'GSO', '2026-06-01', '2099-01-01', ?)`
    ).run(NOW);
    addFlight(db, "N100", "UA100", "IAH", DEP);
    addFlight(db, "N100", "UA101", "EWR", DEP + 10 * 60, { arrivalAirport: "IAH" });
    const query = db.query.bind(db);
    let builds = 0;
    const spy = spyOn(db, "query").mockImplementation(((sql: string) => {
      if (/^SELECT flight_number, tail_number, has_starlink, checked_at\s/.test(sql)) builds++;
      return query(sql);
    }) as typeof db.query);
    const jobs = startAnswerRecordJobs(db, metaJobStamps(db));
    try {
      await jobs[0].tick();
      expect(builds).toBe(1);
      setSystemTime(new Date((NOW + 10 * 60) * 1000));
      await jobs[0].tick();
      expect(builds).toBe(1);
    } finally {
      for (const j of jobs) j.stop();
      spy.mockRestore();
    }
    expect(getMeta(db, ASKED_TO_KEY, "UA")).toBe(String(NOW + DAY + 10 * 60));
    expect(rows()).toEqual([]);
  });

  test("the table comes with the ordinary migration, twice over, and is empty", () => {
    setupTables(db);
    expect(rows()).toEqual([]);
    expect(answerOutcomes(db, "UA", "2026-06-11")).toEqual(
      Object.fromEntries(ANSWER_OUTCOMES.map((o) => [o, 0])) as Record<AnswerOutcome, number>
    );
  });

  test("only the background job reads or writes the table", async () => {
    const glob = new Bun.Glob("src/**/*.{ts,tsx}");
    const users: string[] = [];
    for await (const path of glob.scan(".")) {
      const text = await Bun.file(path).text();
      if (/day_ahead_answers|day-ahead-answers/.test(text)) users.push(path);
    }
    expect(users.sort()).toEqual([
      "src/database/database.ts",
      "src/database/day-ahead-answers.ts",
      "src/scripts/answer-record.ts",
    ]);
  });
});
