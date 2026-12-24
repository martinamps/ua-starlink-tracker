/**
 * A speed check stored with no plane, named later from our own flight log:
 * what the check holds when it is sent, when the pass names a plane and when
 * it leaves the check without one, and that a check named later counts
 * toward a figure exactly as one named at send time. Every flight and plane
 * is synthetic. No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { logFlightAssignments } from "../src/database/assignment-log";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { emptyWriteAheadLog } from "../src/database/erased-bytes";
import { createReaderFactory } from "../src/database/reader";
import {
  type SpeedSampleRow,
  holdUnplacedFlight,
  pruneSpeedSamples,
  recordSpeedSample,
  releaseUnplacedFlight,
  settleSpeedSample,
  speedStats,
} from "../src/database/speed-samples";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { LATE_ARRIVAL_SEC } from "../src/server/onboard-answer";
import { DEDUPE_KEY_SWEEP_INTERVAL_SEC } from "../src/server/passenger-report-fields";
import {
  SAMPLES_PER_PLANE_PER_DAY,
  SPEED_DOWN_PATH,
  SPEED_HOLD_MAX_LIFE_SEC,
  SPEED_SAMPLE_PATH,
  SPEED_SETTLE_WINDOW_SEC,
  SPEED_TOKEN_HEADER,
} from "../src/server/speed-check";
import { eraseLapsedSpeedHolds, settleSpeedSamples } from "../src/server/speed-settle";
import { addFleet, addPlane, makeSyntheticDb, openFileDb } from "./helpers";

const HOUR = 3600;
const DAY = 86400;
const NOW = Math.floor(Date.now() / 1000);
/** When the check was sent, well inside the hold. */
const SENT = NOW - 10 * HOUR;
const FEED = "74.244.242.0/24,US,US-IL,Chicago,\n";
const ONBOARD_IP = "74.244.242.158";
const PHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Safari/605.1.15";

function starlinkPlane(db: Database, tail: string, type = "Boeing 737 MAX 9", wifi = "Starlink") {
  addPlane(db, tail, wifi, { aircraft: type });
  addFleet(db, tail, wifi === "Starlink" ? "confirmed" : "negative", {
    aircraftType: type,
    verifiedWifi: wifi,
  });
}

/**
 * A leg in our flight log as the updater's poll writes it, last read
 * `readBefore` seconds before its departure.
 */
function logLeg(
  db: Database,
  tail: string,
  flight: string,
  dep: number,
  arr: number,
  readBefore = 30 * 60,
  from = "ORD"
) {
  logFlightAssignments(
    db,
    "UA",
    tail,
    [
      {
        flight_number: flight,
        departure_airport: from,
        arrival_airport: "DEN",
        departure_time: dep,
        arrival_time: arr,
      },
    ],
    dep - readBefore
  );
}

const MEASURED = { downKbps: 86_000, rttMs: 102, downBytes: 4_194_304, downMs: 390 };

/** A check stored with no plane, its flight held, as the sample handler leaves it. */
function unplacedCheck(db: Database, flight: string, sent = SENT): number {
  const row: SpeedSampleRow = {
    airline: "UA",
    tail: null,
    family: null,
    ourAnswer: "none",
    inGeofeed: true,
    device: "phone",
    ...MEASURED,
  };
  const id = recordSpeedSample(db, row, sent);
  holdUnplacedFlight(db, id, "UA", flight, sent);
  return id;
}

const sample = (db: Database, id: number) =>
  db.query("SELECT * FROM speed_samples WHERE id = ?").get(id) as Record<string, unknown>;
const held = (db: Database) =>
  db.query("SELECT * FROM speed_unplaced_flights ORDER BY sample_id").all() as Record<
    string,
    unknown
  >[];

const settle = (db: Database, now = NOW) => settleSpeedSamples(db, createReaderFactory(db), now);

describe("a check's flight is held only while it names no plane", () => {
  function onboardApp(db: Database) {
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    return createApp(db);
  }
  async function send(app: ReturnType<typeof createApp>, flight: string | null) {
    const headers = {
      host: SITES.united.canonicalHost,
      "cf-connecting-ip": ONBOARD_IP,
      "user-agent": PHONE,
      "sec-fetch-site": "same-origin",
    };
    const base = `https://${SITES.united.canonicalHost}`;
    const down = await app.dispatch(new Request(`${base}${SPEED_DOWN_PATH}?r=1`, { headers }));
    const token = down.headers.get(SPEED_TOKEN_HEADER);
    const res = await app.dispatch(
      new Request(`${base}${SPEED_SAMPLE_PATH}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ t: token, f: flight, b: 1_000_000, d: 500, r: 60 }),
      })
    );
    return (await res.json()) as { recorded: boolean; counts: boolean; later?: true };
  }

  test("a flight our schedule holds no leg of is kept apart, to the minute; nothing else is", async () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N37510', 'UA2026', 'ORD', 'DEN', ?, ?, ?, 'UA')`
    ).run(NOW - HOUR, NOW + 2 * HOUR, NOW - 1800);
    const app = onboardApp(db);
    expect(await send(app, "UA9876")).toEqual({
      recorded: true,
      counts: false,
      type: false,
      later: true,
    });
    expect(await send(app, "UA2026")).toMatchObject({ counts: true });
    expect((await send(app, "UA2026")).later).toBeUndefined();
    expect((await send(app, null)).later).toBeUndefined();
    // Not a number this site follows: nothing to look for later.
    expect((await send(app, "DL100")).later).toBeUndefined();
    const rows = db.query("SELECT id, tail_number FROM speed_samples ORDER BY id").all() as {
      id: number;
      tail_number: string | null;
    }[];
    expect(rows.map((r) => r.tail_number)).toEqual([null, "N37510", "N37510", null, null]);
    const [one, ...others] = held(db);
    expect(others).toEqual([]);
    expect(one).toMatchObject({ sample_id: rows[0].id, airline: "UA", flight_number: "UA9876" });
    expect((one.sent_minute as number) % 60).toBe(0);
    expect(Math.abs((one.sent_minute as number) - NOW)).toBeLessThan(120);
    // The check's own row still holds no flight. Read field by field: the
    // whole row as text holds its hour, and 1798761600 (1 Jan 2027) has 9876.
    const own = Object.entries(sample(db, rows[0].id) as Record<string, unknown>);
    expect(
      own.filter(([, v]) => v === 9876 || (typeof v === "string" && v.includes("9876")))
    ).toEqual([]);
    expect(own.filter(([k]) => /flight/i.test(k))).toEqual([]);
    db.close();
  });
});

describe("naming the plane later", () => {
  test("a landed leg's plane is named, and the check then counts exactly as one named at send time", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + 2 * HOUR);
    const id = unplacedCheck(db, "UA2026");
    const before = sample(db, id);
    expect(speedStats(db, "UA", 0)).toBeNull();

    expect(settle(db)).toMatchObject({ placed: 1, waiting: 0, full: 0, lapsed: 0 });
    const after = sample(db, id);
    expect(after).toMatchObject({
      tail_number: "N37510",
      aircraft_family: "B737-MAX9",
      our_answer: "yes",
      settled_from: "flight_log",
      settled_at: Math.floor(NOW / HOUR) * HOUR,
    });
    // The measurement and its hour are the ones stored at send time.
    for (const col of ["measured_hour", "down_kbps", "rtt_ms", "down_bytes", "down_ms", "device"]) {
      expect(after[col]).toEqual(before[col]);
    }
    expect(held(db)).toEqual([]);

    // The same check named at send time gives the same figure.
    const twin = makeSyntheticDb();
    recordSpeedSample(
      twin,
      {
        airline: "UA",
        tail: "N37510",
        family: "B737-MAX9",
        ourAnswer: "yes",
        inGeofeed: true,
        device: "phone",
        ...MEASURED,
      },
      SENT
    );
    expect(speedStats(db, "UA", 0)).toEqual(speedStats(twin, "UA", 0));
    expect(speedStats(db, "UA", 0, "B737-MAX9")).toEqual(speedStats(twin, "UA", 0, "B737-MAX9"));
    // A second pass changes nothing.
    expect(settle(db)).toMatchObject({ placed: 0, waiting: 0 });
    twin.close();
    db.close();
  });

  // A flight is held when our schedule has no plane for it, so the log's row
  // usually comes with the plane's next read, while the flight is in the air.
  describe("the plane's row is first written after departure", () => {
    const DEP = SENT - HOUR;
    const ARR = SENT + 2 * HOUR;
    function settledAfterReadAt(readAt: number, wifi = "Starlink") {
      const db = makeSyntheticDb();
      starlinkPlane(db, "N37510", undefined, wifi);
      const id = unplacedCheck(db, "UA2026");
      logLeg(db, "N37510", "UA2026", DEP, ARR, DEP - readAt);
      expect(settle(db).placed).toBe(1);
      const row = sample(db, id);
      const counted = speedStats(db, "UA", 0)?.samples ?? 0;
      db.close();
      return { tail: row.tail_number, answer: row.our_answer, counted };
    }

    test("read in the air, or as it lands late: the check counts", () => {
      for (const readAt of [DEP, SENT + 30 * 60, ARR, ARR + LATE_ARRIVAL_SEC]) {
        expect(settledAfterReadAt(readAt)).toEqual({ tail: "N37510", answer: "yes", counted: 1 });
      }
    });

    test("read in the air as another system: named as such, and doesn't count", () => {
      expect(settledAfterReadAt(SENT + 30 * 60, "Viasat")).toEqual({
        tail: "N37510",
        answer: "no",
        counted: 0,
      });
    });

    test("read once the plane could have left for the shop: nothing is said of its Wi-Fi", () => {
      expect(settledAfterReadAt(ARR + LATE_ARRIVAL_SEC + 60)).toEqual({
        tail: "N37510",
        answer: "unsaid",
        counted: 0,
      });
    });
  });

  test("a regional leg logged under its operator's number is found from the marketed number", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N601SY", "Embraer ERJ-175LR");
    logLeg(db, "N601SY", "SKW5212", SENT - HOUR, SENT + HOUR);
    const id = unplacedCheck(db, "UA5212");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id)).toMatchObject({ tail_number: "N601SY", our_answer: "yes" });
    db.close();
  });

  test("the boarding hour and a late landing count, as on the banner", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    // Sent 40 minutes before the leg's departure: boarding.
    logLeg(db, "N37510", "UA2026", SENT + 40 * 60, SENT + 4 * HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id).tail_number).toBe("N37510");
    db.close();
  });

  test("a leg still in the air waits until it lands", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, NOW + HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db)).toMatchObject({ placed: 0, waiting: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    expect(held(db)).toHaveLength(1);
    expect(settle(db, NOW + 2 * HOUR).placed).toBe(1);
    db.close();
  });

  test("a plane that flew it but isn't listed is named, and doesn't count", () => {
    const db = makeSyntheticDb();
    logLeg(db, "N12001", "UA2026", SENT - HOUR, SENT + HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id)).toMatchObject({ tail_number: "N12001", our_answer: "unsaid" });
    expect(speedStats(db, "UA", 0)).toBeNull();
    db.close();
  });

  test("a plane our record holds as not Starlink is named as such, and doesn't count", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37511", "Boeing 737 MAX 9", "Viasat");
    logLeg(db, "N37511", "UA2026", SENT - HOUR, SENT + HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id)).toMatchObject({ tail_number: "N37511", our_answer: "no" });
    expect(speedStats(db, "UA", 0)).toBeNull();
    db.close();
  });
});

describe("what stays without a plane", () => {
  test("no leg at the check's minute: it waits, then the hold lapses and the check stays as stored", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    // The flight's leg the day before, landed long before the check.
    logLeg(db, "N37510", "UA2026", SENT - DAY, SENT - DAY + 2 * HOUR);
    const id = unplacedCheck(db, "UA2026");
    const before = sample(db, id);
    expect(settle(db)).toMatchObject({ placed: 0, waiting: 1 });
    expect(held(db)).toHaveLength(1);
    const lapse = SENT + SPEED_SETTLE_WINDOW_SEC + 60;
    expect(settle(db, lapse)).toMatchObject({ placed: 0, waiting: 0, lapsed: 1 });
    expect(held(db)).toEqual([]);
    expect(sample(db, id)).toEqual(before);
    db.close();
  });

  test("a leg found only after the hold lapsed names nothing", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    const sent = NOW - SPEED_SETTLE_WINDOW_SEC - HOUR;
    logLeg(db, "N37510", "UA2026", sent - HOUR, sent + HOUR);
    const id = unplacedCheck(db, "UA2026", sent);
    expect(settle(db)).toMatchObject({ placed: 0, lapsed: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    db.close();
  });

  test("two planes both seen on the leg close to departure: neither is named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    starlinkPlane(db, "N37512");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR, 90 * 60);
    logLeg(db, "N37512", "UA2026", SENT - HOUR, SENT + HOUR, 30 * 60);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db)).toMatchObject({ placed: 0, waiting: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    db.close();
  });

  test("a swap made well before departure names the plane that took the leg", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    starlinkPlane(db, "N37512");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR, 10 * HOUR);
    logLeg(db, "N37512", "UA2026", SENT - HOUR, SENT + HOUR, 30 * 60);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id).tail_number).toBe("N37512");
    db.close();
  });

  test("a plane last seen on the leg long before departure is not named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR, 8 * HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db)).toMatchObject({ placed: 0, waiting: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    db.close();
  });

  test("two legs of the flight fit the minute: neither is named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    starlinkPlane(db, "N37512");
    // A through flight whose second leg boards while the first is landing late.
    logLeg(db, "N37510", "UA2026", SENT - 3 * HOUR, SENT - 30 * 60, 30 * 60, "ORD");
    logLeg(db, "N37512", "UA2026", SENT + 30 * 60, SENT + 3 * HOUR, 30 * 60, "DEN");
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db, NOW)).toMatchObject({ placed: 0, waiting: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    db.close();
  });

  test("a plane whose day of checks is already kept is not named, as at send time", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR);
    for (let i = 0; i < SAMPLES_PER_PLANE_PER_DAY; i++) {
      recordSpeedSample(
        db,
        {
          airline: "UA",
          tail: "N37510",
          family: "B737-MAX9",
          ourAnswer: "yes",
          inGeofeed: true,
          device: "phone",
          ...MEASURED,
        },
        SENT - i * HOUR
      );
    }
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db)).toMatchObject({ placed: 0, full: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    expect(held(db)).toEqual([]);
    db.close();
  });

  test("a check the row sweep took leaves no held flight behind", () => {
    const db = makeSyntheticDb();
    unplacedCheck(db, "UA2026");
    expect(pruneSpeedSamples(db, 0, 0)).toBe(1);
    settle(db);
    expect(held(db)).toEqual([]);
    db.close();
  });
});

describe("a held flight is erased within the banner's two days", () => {
  const held_ = (db: Database) =>
    db.query("SELECT flight_number FROM speed_unplaced_flights ORDER BY sample_id").all() as {
      flight_number: string;
    }[];

  test("the window and two sweeps fit inside the promise with room", () => {
    // Two: one sweep may fail and the next still keeps the promise.
    expect(
      SPEED_SETTLE_WINDOW_SEC + 2 * DEDUPE_KEY_SWEEP_INTERVAL_SEC + 2 * HOUR
    ).toBeLessThanOrEqual(SPEED_HOLD_MAX_LIFE_SEC);
  });

  test("whatever the sweep's phase, and with the one that was due to erase it lost, a hold that never finds a plane is gone by two days", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    const sent = NOW - 4 * DAY;
    // A leg of the flight a day earlier: the pass reads it every sweep and waits.
    logLeg(db, "N37510", "UA2026", sent - DAY, sent - DAY + 2 * HOUR);
    let latest = 0;
    for (let phase = 0; phase < DEDUPE_KEY_SWEEP_INTERVAL_SEC; phase += 10 * 60) {
      db.query("DELETE FROM speed_unplaced_flights").run();
      unplacedCheck(db, "UA2026", sent);
      let goneAt: number | null = null;
      let lost = false;
      for (let at = sent + phase; at <= sent + SPEED_HOLD_MAX_LIFE_SEC + DAY; ) {
        if (!lost && at - sent > SPEED_SETTLE_WINDOW_SEC) lost = true;
        else settle(db, at);
        if (held(db).length === 0) {
          goneAt = at;
          break;
        }
        at += DEDUPE_KEY_SWEEP_INTERVAL_SEC;
      }
      expect(goneAt).not.toBeNull();
      latest = Math.max(latest, (goneAt as number) - sent);
    }
    expect(latest).toBeLessThanOrEqual(SPEED_HOLD_MAX_LIFE_SEC);
    expect(latest).toBeGreaterThan(SPEED_SETTLE_WINDOW_SEC + DEDUPE_KEY_SWEEP_INTERVAL_SEC);
    db.close();
  });

  const plane = { tail: "N37510", family: "B737-MAX9", ourAnswer: "yes" } as const;
  test.each<[string, (db: Database, ids: number[]) => void]>([
    ["lapsed", (db) => eraseLapsedSpeedHolds(db, NOW)],
    [
      "found its plane",
      (db, ids) => {
        for (const id of ids) settleSpeedSample(db, id, plane, "flight_log", NOW);
      },
    ],
    [
      "was let go",
      (db, ids) => {
        for (const id of ids) releaseUnplacedFlight(db, id);
      },
    ],
    [
      "lost its check",
      (db) => {
        pruneSpeedSamples(db, 1, 0);
        eraseLapsedSpeedHolds(db, NOW - 3 * DAY);
      },
    ],
  ])("the database's files keep no copy of a held flight that %s", (_, letGo) => {
    const dir = mkdtempSync(join(tmpdir(), "speed-settle-"));
    const path = join(dir, "plane-data.sqlite");
    const db = openFileDb(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA secure_delete = OFF");
    // Enough to fill the table's first page, so that SQLite splits it.
    const ids = Array.from({ length: 400 }, (_, i) =>
      unplacedCheck(db, `UA${i}-SECRET`, NOW - 2 * DAY)
    );
    unplacedCheck(db, "UA1-STILL-HELD", NOW);
    letGo(db, ids);
    expect(held_(db)).toEqual([{ flight_number: "UA1-STILL-HELD" }]);
    expect(emptyWriteAheadLog(db)).toBe(true);
    const left = readFileSync(path).toString("latin1");
    expect(left).toContain("UA1-STILL-HELD");
    expect(left).not.toContain("SECRET");
    expect(db.query("PRAGMA secure_delete").values()).toEqual([[0]]);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a read that throws for one hold: the lapsed holds are still erased, and the rest still named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR);
    unplacedCheck(db, "UA1999", NOW - 3 * DAY);
    unplacedCheck(db, "UA666");
    const placed = unplacedCheck(db, "UA2026");
    const readers = createReaderFactory(db);
    const throwing = (scope: Parameters<typeof readers>[0]) => {
      const reader = readers(scope);
      return {
        ...reader,
        getFlownAssignmentHistory: (variants: readonly string[], date: string) => {
          if (variants.includes("UA666")) throw new Error("reader failed for UA666");
          return reader.getFlownAssignmentHistory(variants, date);
        },
      };
    };
    const tally = settleSpeedSamples(db, throwing, NOW);
    expect(tally).toMatchObject({ placed: 1, lapsed: 1, failed: 1, waiting: 0 });
    expect(held_(db)).toEqual([{ flight_number: "UA666" }]);
    expect(sample(db, placed).tail_number).toBe("N37510");
    // Still throwing once its window has passed: erased all the same.
    const later = settleSpeedSamples(db, throwing, SENT + SPEED_SETTLE_WINDOW_SEC + 60);
    expect(later).toMatchObject({ lapsed: 1, failed: 0 });
    expect(held(db)).toEqual([]);
    db.close();
  });

  test("no reader at all: the erase alone still runs, as at boot and at the top of the sweep", () => {
    const db = makeSyntheticDb();
    unplacedCheck(db, "UA1999", NOW - 3 * DAY);
    unplacedCheck(db, "UA2026");
    const broken = () => {
      throw new Error("no reader");
    };
    expect(settleSpeedSamples(db, broken, NOW)).toMatchObject({ lapsed: 1, failed: 1 });
    expect(held_(db)).toEqual([{ flight_number: "UA2026" }]);
    expect(eraseLapsedSpeedHolds(db, SENT + SPEED_SETTLE_WINDOW_SEC + 60)).toBe(1);
    expect(held(db)).toEqual([]);
    db.close();
  });
});

describe("a check named later keeps its plane's every day to the limit", () => {
  function namedCheck(db: Database, at: number) {
    recordSpeedSample(
      db,
      {
        airline: "UA",
        tail: "N37510",
        family: "B737-MAX9",
        ourAnswer: "yes",
        inGeofeed: true,
        device: "phone",
        ...MEASURED,
      },
      at
    );
  }

  test("checks stored after it fill the day that would hold it: none is named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR);
    for (let i = 1; i <= SAMPLES_PER_PLANE_PER_DAY; i++) namedCheck(db, SENT + i * HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db)).toMatchObject({ placed: 0, full: 1 });
    expect(sample(db, id).tail_number).toBeNull();
    db.close();
  });

  test("one fewer, and it is named", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    logLeg(db, "N37510", "UA2026", SENT - HOUR, SENT + HOUR);
    for (let i = 1; i < SAMPLES_PER_PLANE_PER_DAY; i++) namedCheck(db, SENT + i * HOUR);
    const id = unplacedCheck(db, "UA2026");
    expect(settle(db).placed).toBe(1);
    expect(sample(db, id).tail_number).toBe("N37510");
    db.close();
  });
});
