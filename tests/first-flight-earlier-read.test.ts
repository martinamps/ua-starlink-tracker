import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { getFirstFlights, recordFirstFlights } from "../src/database/database";
import { DAY_SEC } from "../src/database/sql/windows";
import { addFlight, makeFreshDb } from "./helpers";

const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);
const TAIL = "N37325";
/** The flight the job would claim: UA693 JAX-IAH, read after it left. */
const LEFT = NOW - 2 * HOUR;

type Read = {
  flight: string | null;
  route?: string | null;
  /** Hours before the claimed departure; negative is after it. */
  before?: number;
  starlink?: 0 | 1;
  confirmed?: 0 | 1;
  tail?: string;
};

function addRead(db: Database, r: Read) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, route, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(
    r.tail ?? TAIL,
    LEFT - (r.before ?? 19) * HOUR,
    r.starlink ?? 1,
    r.starlink === 0 ? "Viasat" : "Starlink",
    r.flight,
    r.route === undefined ? "MIA-IAH" : r.route,
    r.confirmed ?? 1
  );
}

function setUp(reads: Read[], { flight = "UAL693", fleet = "mainline" } = {}): Database {
  const db = makeFreshDb();
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
     VALUES ('B737','Starlink','0',?,?,?,'United',?,'Starlink','UA')`
  ).run(fleet, new Date((LEFT - DAY_SEC) * 1000).toISOString().slice(0, 10), TAIL, fleet);
  // The pair is on the public schedule, so no ferry rule can abstain here.
  db.query(
    "INSERT INTO bts_monthly_routes (month, origin, dest, performed) VALUES ('2026-08', 'JAX', 'IAH', 90)"
  ).run();
  addFlight(db, TAIL, flight, "JAX", LEFT, { arrivalAirport: "IAH", lastUpdated: LEFT + 60 });
  for (const r of reads) addRead(db, r);
  return db;
}

const claimed = (db: Database) => recordFirstFlights(db, NOW).map((f) => f.flight_number);

/** The claim as the job stored it before it looked at our reads. */
function stored(reads: Read[]): string[] {
  const db = setUp(reads);
  db.query(
    `INSERT INTO first_flights (tail_number, airline, flight_number, origin, destination, departed_at, recorded_at)
     VALUES (?, 'UA', 'UAL693', 'JAX', 'IAH', ?, ?)`
  ).run(TAIL, LEFT, LEFT + 60);
  const shown = getFirstFlights(db, [TAIL], "UA").map((f) => f.flight_number);
  db.close();
  return shown;
}

describe("a plane our check read Starlink on before is not first seen flying it later", () => {
  const earlier: [string, Read[]][] = [
    ["on another flight that day", [{ flight: "UA393" }]],
    ["on another leg of the same number", [{ flight: "UA693", route: "MIA-JAX" }]],
    ["on a ferry and then on a flight", [{ flight: "UA3887" }, { flight: "UA393", before: 8 }]],
    ["on a read that kept no route", [{ flight: "UA393", route: null }]],
  ];
  test.each(earlier)("%s: neither claimed nor shown", (_, reads) => {
    const db = setUp(reads);
    expect(claimed(db)).toEqual([]);
    db.close();
    expect(stored(reads)).toEqual([]);
  });

  const first: [string, Read[]][] = [
    ["no read", []],
    ["the read was made on this flight", [{ flight: "UA693", route: "JAX-IAH" }]],
    ["the read on another flight came after it", [{ flight: "UA393", before: -1 }]],
    ["the earlier read showed other Wi-Fi", [{ flight: "UA393", starlink: 0 }]],
    ["the site named no plane on that flight", [{ flight: "UA393", confirmed: 0 }]],
    ["the earlier read was on a ferry", [{ flight: "UA3887", route: "IAB-IAD" }]],
    ["the read was of another plane", [{ flight: "UA393", tail: "N37326" }]],
  ];
  test.each(first)("%s: claimed and shown", (_, reads) => {
    const db = setUp(reads);
    expect(claimed(db)).toEqual(["UAL693"]);
    db.close();
    expect(stored(reads)).toEqual(["UAL693"]);
  });

  test("an Express flight, stored as its operator spells it, is the flight that was read", () => {
    const db = setUp([{ flight: "UA5201", route: "JAX-IAH" }], {
      flight: "SKW5201",
      fleet: "express",
    });
    expect(claimed(db)).toEqual(["SKW5201"]);
    db.close();
  });

  test("a flight the site has no page for is not judged by the read of a later one", () => {
    const db = setUp([{ flight: "UA5201" }], { flight: "SKW57A", fleet: "express" });
    expect(claimed(db)).toEqual(["SKW57A"]);
    db.close();
  });
});
