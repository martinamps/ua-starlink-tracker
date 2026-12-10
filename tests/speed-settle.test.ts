/**
 * A speed check stored with no plane, named later from our own flight log:
 * what the check holds when it is sent, when the pass names a plane and when
 * it leaves the check without one, and that a check named later counts
 * toward a figure exactly as one named at send time. Every flight and plane
 * is synthetic. No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { logFlightAssignments } from "../src/database/assignment-log";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import {
  type SpeedSampleRow,
  holdUnplacedFlight,
  pruneSpeedSamples,
  recordSpeedSample,
  speedStats,
} from "../src/database/speed-samples";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import {
  SAMPLES_PER_PLANE_PER_DAY,
  SPEED_DOWN_PATH,
  SPEED_SAMPLE_PATH,
  SPEED_SETTLE_DAYS,
  SPEED_TOKEN_HEADER,
} from "../src/server/speed-check";
import { settleSpeedSamples } from "../src/server/speed-settle";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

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
    // The check's own row still holds no flight.
    expect(JSON.stringify(sample(db, rows[0].id))).not.toContain("9876");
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
    const lapse = SENT + SPEED_SETTLE_DAYS * DAY + 1;
    expect(settle(db, lapse)).toMatchObject({ placed: 0, waiting: 0, lapsed: 1 });
    expect(held(db)).toEqual([]);
    expect(sample(db, id)).toEqual(before);
    db.close();
  });

  test("a leg found only after the hold lapsed names nothing", () => {
    const db = makeSyntheticDb();
    starlinkPlane(db, "N37510");
    const sent = NOW - SPEED_SETTLE_DAYS * DAY - HOUR;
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
