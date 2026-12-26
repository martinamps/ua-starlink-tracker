/**
 * A look-up that finds a Starlink plane on a flight its stored schedule can't
 * hold beside its others makes that plane the next one the flight updater
 * reads. Only whose turn it is changes: the reads are counted here on both
 * the picker and the running loop. Stepped clock, no network.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLIGHT_UPDATER_INTERVAL_MS,
  MOVED_TAIL_ONE_IN,
  pickNextTail,
  startFlightUpdater,
} from "../src/api/flight-updater";
import {
  logResolvedAssignments,
  withdrawUnreturnedSightings,
} from "../src/database/assignment-log";
import { getMovedTailDue, updateFlights, updateLastFlightCheck } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { placeSiteAircraft } from "../src/database/site-swap";
import { makeSyntheticDb, openFileDb } from "./helpers";

type Db = ReturnType<typeof makeSyntheticDb>;
type Leg = readonly [flight: string, from: string, to: string, dep: number, arr: number];

const HOUR = 3600;
const T0 = Date.parse("2026-12-26T12:30:00Z") / 1000;
const TICK = FLIGHT_UPDATER_INTERVAL_MS / 1000;
const DAY_TICKS = 3840;
const at = (iso: string) => Date.parse(`2026-12-${iso}:00Z`) / 1000;
const clock = (sec: number) => setSystemTime(new Date(sec * 1000));

afterEach(() => setSystemTime());

const flights = (legs: readonly Leg[]) =>
  legs.map(([flight_number, departure_airport, arrival_airport, departure_time, arrival_time]) => ({
    flight_number,
    departure_airport,
    arrival_airport,
    departure_time,
    arrival_time,
  }));

function list(db: Db, tail: string, opts: { airline?: string; wifi?: string | null } = {}) {
  const { airline = "UA", wifi = "Starlink" } = opts;
  db.query(
    `INSERT INTO starlink_planes
       (Aircraft, WiFi, TailNumber, OperatedBy, fleet, verified_wifi, airline, last_check_successful)
     VALUES ('Boeing 737-800', 'StrLnk', ?, 'United Airlines', 'mainline', ?, ?, 1)`
  ).run(tail, wifi, airline);
}

/** A read of the plane's schedule, as the updater stores one: United's flights
 * by the callsign the feed gives. */
function read(db: Db, tail: string, legs: readonly Leg[], when: number) {
  clock(when);
  updateFlights(
    db,
    tail,
    flights(legs).map((f) => ({ ...f, flight_number: f.flight_number.replace(/^UA(?=\d)/, "UAL") }))
  );
  updateLastFlightCheck(db, tail, true);
}

/** A look-up of one flight that named `tail` on it. */
function lookUp(db: Db, tail: string, [flight, origin, destination, dep, arr]: Leg, when: number) {
  logResolvedAssignments(
    db,
    ["UA", "HA", "AS", "AF"],
    flight,
    [{ tail_number: tail, origin, destination, departure_time: dep, arrival_time: arr }],
    when
  );
}

/** `n` listed planes with nothing stored, each due, the first the stalest.
 * With 1,000, every tick of a day finds one due, as in production. */
function queue(db: Db, n: number, newest = T0 - 9 * HOUR) {
  const insert = db.prepare(
    `INSERT INTO starlink_planes (Aircraft, WiFi, TailNumber, OperatedBy, fleet, verified_wifi,
       airline, last_check_successful, last_flight_check)
     VALUES ('Boeing 737-800', 'StrLnk', ?, 'United Airlines', 'mainline', 'Starlink', 'UA', 1, ?)`
  );
  db.transaction(() => {
    for (let i = 0; i < n; i++) insert.run(`N${10000 + i}`, Math.floor(newest - (n - i) * TICK));
  })();
}

const pick = (db: Db, when = T0) => {
  clock(when);
  return pickNextTail(db);
};

const OLD: Leg = ["UA1434", "IAD", "SFO", at("27T17:35"), at("27T23:40")];
const NEW: Leg = ["UA2396", "EWR", "MCO", at("27T15:50"), at("27T18:51")];
const STALEST = { tail: "N10000", tier: "starlink" };

/** A due queue, and N66803 read three hours ago on `legs`. */
function oneMoved(legs: readonly Leg[] = [OLD], opts?: Parameters<typeof list>[2]) {
  const db = makeSyntheticDb();
  queue(db, 30);
  list(db, "N66803", opts);
  read(db, "N66803", legs, T0 - 3 * HOUR);
  return db;
}

describe("a look-up that moves a plane", () => {
  const found: Array<[string, Leg[], Leg]> = [
    ["N66803", [OLD], NEW],
    [
      "N37445",
      [
        ["UA706", "LAS", "ORD", at("27T22:30"), at("28T02:20")],
        ["UA2812", "ORD", "YYZ", at("28T03:22"), at("28T05:00")],
      ],
      ["UA2608", "EWR", "SAV", at("28T02:45"), at("28T05:00")],
    ],
    [
      "N14528",
      [
        ["UA1198", "ORD", "CUN", at("27T13:20"), at("27T17:23")],
        ["UA2033", "DEN", "LGA", at("28T00:45"), at("28T04:20")],
      ],
      ["UA2297", "BOS", "DEN", at("27T20:05"), at("28T00:55")],
    ],
  ];
  test.each(found)("26 December: %s is the next one read", (tail, stored, seen) => {
    const db = makeSyntheticDb();
    queue(db, 30);
    list(db, tail);
    read(db, tail, stored, T0 - 3 * HOUR);
    expect(pick(db)).toEqual(STALEST);
    lookUp(db, tail, seen, T0);
    expect(pick(db)).toEqual({ tail, tier: "moved" });
    db.close();
  });

  test("the read takes the old flight's yes away", async () => {
    const db = oneMoved();
    lookUp(db, "N66803", NEW, T0 - 60);
    const reader = createReaderFactory(db)("UA");
    const holds = (flight: string) =>
      reader
        .getFlightAssignments([flight, flight.replace("UA", "UAL")], T0, T0 + 48 * HOUR)
        .map((r: { tail_number: string }) => r.tail_number);
    expect(holds("UA1434")).toEqual(["N66803"]);
    clock(T0);
    const handle = startFlightUpdater(db, {
      api: { getUpcomingFlights: async () => flights([NEW]) },
    });
    try {
      await handle?.tick();
    } finally {
      handle?.stop();
    }
    expect(holds("UA1434")).toEqual([]);
    expect(holds("UA2396")).toEqual(["N66803"]);
    expect(getMovedTailDue(db, T0 + 2 * HOUR)).toBeNull();
    db.close();
  });

  test("two look-ups of one plane are one read", () => {
    const db = oneMoved();
    lookUp(db, "N66803", NEW, T0 - 60);
    lookUp(db, "N66803", ["UA2399", "MCO", "EWR", at("27T20:00"), at("27T23:00")], T0 - 30);
    expect(pick(db).tail).toBe("N66803");
    read(db, "N66803", [OLD], T0);
    // The feed still answers the plane and the flight differently, and the
    // flight is looked up again: the find has had its read.
    lookUp(db, "N66803", NEW, T0 + 2 * HOUR);
    expect(getMovedTailDue(db, T0 + 3 * HOUR)).toBeNull();
    db.close();
  });

  test("the plane whose doubtful flight leaves first goes first", () => {
    const db = oneMoved();
    list(db, "N1");
    read(db, "N1", [["UA1", "SFO", "DEN", T0 + HOUR, T0 + 3 * HOUR]], T0 - 2 * HOUR);
    lookUp(db, "N66803", NEW, T0 - 60);
    lookUp(db, "N1", ["UA2", "BOS", "IAD", T0 + 2 * HOUR, T0 + 4 * HOUR], T0 - 30);
    expect(getMovedTailDue(db, T0)).toBe("N1");
    db.close();
  });

  test("two flights that leave the same airport at the same minute", () => {
    const db = oneMoved();
    lookUp(db, "N66803", ["UA2396", "IAD", "MCO", OLD[3], OLD[3] + 2 * HOUR], T0 - 60);
    expect(pick(db)).toEqual({ tail: "N66803", tier: "moved" });
    db.close();
  });

  test("a check of the airline's site is no look-up, and its flight keeps the plane", async () => {
    const db = oneMoved();
    const [flight_number, departure_airport, arrival_airport, departure_time, arrival_time] = NEW;
    const leg = { flight_number, departure_airport, arrival_airport, departure_time, arrival_time };
    placeSiteAircraft(db, "UA", leg, "N66803", "united", { now: T0 - 60 });
    expect(pick(db)).toEqual(STALEST);
    // The feed still lists the plane's old day, as it can until the flight leaves.
    const handle = startFlightUpdater(db, {
      api: { getUpcomingFlights: async (tail) => (tail === "N66803" ? flights([OLD]) : []) },
    });
    try {
      for (let i = 0; i < 20; i++) {
        clock(T0 + i * TICK);
        await handle?.tick();
      }
    } finally {
      handle?.stop();
    }
    const on = db.query("SELECT tail_number FROM upcoming_flights WHERE flight_number = 'UA2396'");
    expect(on.all()).toEqual([{ tail_number: "N66803" }]);
    // A look-up that then names the plane there too is a find like any other.
    lookUp(db, "N66803", NEW, T0 + HOUR);
    expect(getMovedTailDue(db, T0 + HOUR)).toBe("N66803");
    db.close();
  });
});

describe("what moves no plane", () => {
  const agree: Array<[string, Leg]> = [
    ["the stored leg", OLD],
    [
      "the stored leg, five hours late",
      ["UA1434", "IAD", "SFO", OLD[3] + 5 * HOUR, OLD[4] + 5 * HOUR],
    ],
    [
      "the stored leg, spelled by its callsign",
      ["UAL1434", "IAD", "SFO", OLD[3] + 600, OLD[4] + 600],
    ],
    [
      "a leg it can fly after the stored ones",
      ["UA9", "SFO", "LAX", OLD[4] + HOUR, OLD[4] + 3 * HOUR],
    ],
  ];
  test.each(agree)("a look-up of %s", (_, leg) => {
    const db = oneMoved([OLD, ["UA500", "SFO", "SEA", OLD[4] + 12 * HOUR, OLD[4] + 14 * HOUR]]);
    lookUp(db, "N66803", leg, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a stored leg late past midnight, which the log files under another day", () => {
    const night: Leg = ["UA50", "IAD", "SFO", at("28T03:30"), at("28T09:30")];
    const db = oneMoved([night]);
    lookUp(db, "N66803", ["UA50", "IAD", "SFO", night[3] + 3 * HOUR, night[4] + 3 * HOUR], T0 - 60);
    const days = db.query("SELECT dep_date FROM flight_assignment_log ORDER BY 1").all();
    expect(days).toEqual([{ dep_date: "2026-12-27" }, { dep_date: "2026-12-28" }]);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a leg stored under the operator's callsign, looked up late by its number", () => {
    const db = makeSyntheticDb();
    queue(db, 30);
    list(db, "N190SY", { airline: "AS" });
    const out: Leg = ["SKW3448", "SEA", "BOI", T0 + 5 * HOUR, T0 + 6.5 * HOUR];
    read(db, "N190SY", [out], T0 - 3 * HOUR);
    lookUp(db, "N190SY", ["AS3448", "SEA", "BOI", out[3] + HOUR, out[4] + HOUR], T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a leg whose callsign hides its number, looked up at its minute", () => {
    const db = oneMoved([["UAL8PK", "IAD", "SFO", OLD[3], OLD[4]]]);
    lookUp(db, "N66803", OLD, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a leg stored under a partner's code, looked up late", () => {
    const db = makeSyntheticDb();
    queue(db, 30);
    list(db, "N380HA", { airline: "HA" });
    const out: Leg = ["AS810", "HNL", "LAX", T0 + 5 * HOUR, T0 + 10 * HOUR];
    const back: Leg = ["AS809", "LAX", "HNL", T0 + 12 * HOUR, T0 + 18 * HOUR];
    read(db, "N380HA", [out, back], T0 - 3 * HOUR);
    lookUp(db, "N380HA", ["AS810", "HNL", "LAX", out[3] + 3 * HOUR, out[4] + 3 * HOUR], T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test.each([
    ["read as another provider", { wifi: "Viasat" }],
    ["of an airline on its own lap", { airline: "AF" }],
  ])("a listed plane %s", (_, opts) => {
    const db = oneMoved([OLD], opts);
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(getMovedTailDue(db, T0)).toBeNull();
    db.close();
  });

  test("a plane settled as having no Starlink", () => {
    const db = oneMoved();
    db.run(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, starlink_status, first_seen_source,
         first_seen_at, last_seen_at, airline)
       VALUES ('N66803', 'Boeing 737-800', 'mainline', 'negative', 'test', 1, 1, 'UA')`
    );
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a plane off our list", () => {
    const db = oneMoved();
    lookUp(db, "N99999", NEW, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a look-up that a newer one has taken back", () => {
    const db = oneMoved();
    lookUp(db, "N66803", NEW, T0 - 120);
    withdrawUnreturnedSightings(
      db,
      ["UA"],
      "UA2396",
      [{ origin: "EWR", departure_time: NEW[3], tail_number: "N2" }],
      T0 - 60
    );
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a stored flight that has left", () => {
    const db = oneMoved();
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(getMovedTailDue(db, OLD[3] + 60)).toBeNull();
    db.close();
  });

  test("a cached look-up older than the plane's last read", () => {
    const db = oneMoved();
    lookUp(db, "N66803", NEW, T0 - 3 * HOUR - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });
});

describe("the plane's own last read", () => {
  test("a plane just read waits an hour from it, and its find waits with it", () => {
    const db = oneMoved();
    read(db, "N66803", [OLD], T0 - 300);
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    expect(getMovedTailDue(db, T0 - 300 + HOUR - 1)).toBeNull();
    expect(getMovedTailDue(db, T0 - 300 + HOUR)).toBe("N66803");
    db.close();
  });

  test.each([["answering nothing"], ["failing"]])(
    "a feed %s: the early read is the only one, and the stored schedule stands",
    async (kind) => {
      const db = oneMoved();
      lookUp(db, "N66803", NEW, T0 - 60);
      const asked: string[] = [];
      const handle = startFlightUpdater(db, {
        api: {
          getUpcomingFlights: async (tail: string) => {
            asked.push(tail);
            if (kind === "failing" && tail === "N66803") throw new Error("no answer");
            return [];
          },
        },
      });
      try {
        for (let i = 0; i < 3; i++) {
          clock(T0 + i * TICK);
          await handle?.tick();
        }
      } finally {
        handle?.stop();
      }
      expect(asked).toEqual(["N66803", "N10000", "N10001"]);
      expect(getMovedTailDue(db, T0 + 6 * HOUR)).toBeNull();
      const kept = db
        .query("SELECT flight_number FROM upcoming_flights WHERE tail_number = 'N66803'")
        .all();
      expect(kept).toEqual([{ flight_number: "UAL1434" }]);
      // Nor does another find, until an ordinary read has listed flights again.
      const again: Leg = ["UA77", "BOS", "MIA", OLD[3], OLD[4]];
      lookUp(db, "N66803", again, T0 + 2 * HOUR);
      expect(getMovedTailDue(db, T0 + 2 * HOUR)).toBeNull();
      read(db, "N66803", [OLD], T0 + 8 * HOUR);
      lookUp(db, "N66803", ["UA78", "BOS", "MIA", OLD[3], OLD[4]], T0 + 9 * HOUR);
      expect(getMovedTailDue(db, T0 + 9 * HOUR)).toBe("N66803");
      db.close();
    }
  );

  test("a plane whose last read failed is not read early, so its schedule stands", () => {
    const db = oneMoved([OLD]);
    clock(T0 - 1.5 * HOUR);
    updateLastFlightCheck(db, "N66803", false);
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(pick(db)).toEqual(STALEST);
    db.close();
  });

  test("a restart loses no find", () => {
    const dir = mkdtempSync(join(tmpdir(), "moved-"));
    try {
      const path = join(dir, "t.sqlite");
      const source = oneMoved();
      lookUp(source, "N66803", NEW, T0 - 60);
      source.run("VACUUM INTO ?", [path]);
      source.close();
      const db = openFileDb(path);
      expect(pick(db)).toEqual({ tail: "N66803", tier: "moved" });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Planes with a stored flight tomorrow, for look-ups to contradict. */
function withFlights(db: Db, tails: number) {
  const insert = db.prepare(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport,
       departure_time, arrival_time, last_updated, airline)
     SELECT ?, ?, 'IAD', 'SFO', ?, ?, last_flight_check, 'UA' FROM starlink_planes WHERE TailNumber = ?`
  );
  db.transaction(() => {
    for (let i = 0; i < tails; i++) {
      const tail = `N${10000 + i}`;
      insert.run(tail, `UA${1000 + i}`, T0 + 30 * HOUR, T0 + 36 * HOUR, tail);
    }
  })();
}

/** A day of ticks, `finds` planes a tick found elsewhere from the start on;
 * a read is stood in for by the stamp it leaves. */
function day(finds: (tick: number) => number[]) {
  const db = makeSyntheticDb();
  queue(db, 1000, T0);
  withFlights(db, 1000);
  const polls: Array<{ tick: number; tail: string; tier: string }> = [];
  let flight = 3000;
  for (let i = 0; i < DAY_TICKS; i++) {
    const now = T0 + i * TICK;
    for (const n of finds(i)) {
      const leg: Leg = [`UA${flight++}`, "BOS", "MIA", T0 + 31 * HOUR, T0 + 34 * HOUR];
      lookUp(db, `N${10000 + n}`, leg, Math.floor(now));
    }
    const { tail, tier } = pick(db, now);
    if (!tail) continue;
    updateLastFlightCheck(db, tail, true);
    polls.push({ tick: i, tail, tier });
  }
  db.close();
  const longestWait = () => {
    const last = new Map<string, number>();
    let worst = 0;
    for (const p of polls) {
      worst = Math.max(worst, p.tick - (last.get(p.tail) ?? p.tick));
      last.set(p.tail, p.tick);
    }
    return worst;
  };
  return { polls, moved: polls.filter((p) => p.tier === "moved"), longestWait: longestWait() };
}

describe("the number of reads", () => {
  test("is the same in a day with and without finds, and a flood takes one in ten", () => {
    const quiet = day(() => []);
    // Every tick, a look-up finds another plane elsewhere: far more than any
    // day has, and more than the share can serve.
    const flood = day((i) => [(i * 7) % 1000]);
    expect(quiet.polls.length).toBe(DAY_TICKS);
    expect(flood.polls.length).toBe(DAY_TICKS);
    expect(quiet.moved.length).toBe(0);

    expect(flood.moved.length).toBeGreaterThan(DAY_TICKS / MOVED_TAIL_ONE_IN - 2);
    expect(flood.moved.length).toBeLessThanOrEqual(Math.ceil(DAY_TICKS / MOVED_TAIL_ONE_IN));
    for (let i = 1; i < flood.moved.length; i++) {
      expect(flood.moved[i].tick - flood.moved[i - 1].tick).toBeGreaterThanOrEqual(
        MOVED_TAIL_ONE_IN
      );
    }
    // Nobody's round grows by more than the ninth that share can take.
    expect(quiet.longestWait).toBe(1000);
    expect(flood.longestWait).toBeLessThanOrEqual(
      Math.ceil((1000 * MOVED_TAIL_ONE_IN) / (MOVED_TAIL_ONE_IN - 1)) + 1
    );
  }, 60_000);

  test("a burst of ten finds is read within a hundred ticks, one in ten", () => {
    const { polls, moved } = day((i) =>
      i === 0 ? Array.from({ length: 10 }, (_, n) => 500 + n) : []
    );
    expect(polls.length).toBe(DAY_TICKS);
    expect(moved.map((p) => p.tick)).toEqual(Array.from({ length: 10 }, (_, n) => n * 10));
    expect(new Set(moved.map((p) => p.tail)).size).toBe(10);
  }, 60_000);

  test("the running loop asks once a tick, a moved plane or not", async () => {
    const db = makeSyntheticDb();
    queue(db, 80);
    withFlights(db, 80);
    for (let n = 40; n < 50; n++) {
      lookUp(
        db,
        `N${10000 + n}`,
        [`UA${3000 + n}`, "BOS", "MIA", T0 + 31 * HOUR, T0 + 34 * HOUR],
        T0 - 60
      );
    }
    const asked: string[] = [];
    clock(T0);
    const handle = startFlightUpdater(db, {
      api: {
        getUpcomingFlights: async (tail: string) => {
          asked.push(tail);
          return [];
        },
      },
    });
    try {
      for (let i = 0; i < 30; i++) {
        clock(T0 + i * TICK);
        await handle?.tick();
        expect(asked.length).toBe(i + 1);
      }
    } finally {
      handle?.stop();
    }
    expect([asked[0], asked[10], asked[20]].every((t) => t >= "N10040" && t < "N10050")).toBe(true);
    expect(asked.slice(1, 10)).toEqual(Array.from({ length: 9 }, (_, i) => `N${10000 + i}`));
    db.close();
  });

  test("adds none when nothing is due: a moved plane only takes a due plane's place", () => {
    const db = makeSyntheticDb();
    list(db, "N66803");
    read(db, "N66803", [OLD], T0 - 1.5 * HOUR);
    lookUp(db, "N66803", NEW, T0 - 60);
    expect(getMovedTailDue(db, T0)).toBe("N66803");
    expect(pick(db).tier).not.toBe("moved");
    expect(pick(db).tail).not.toBe("N66803");
    db.close();
  });
});
