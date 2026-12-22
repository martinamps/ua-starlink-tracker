// The standing type rule (every Alaska E175, every Hawaiian A321neo and A330)
// counts a roster tail with no Wi-Fi read of its own, so it is held to the
// airline's own connected count: past it, the rule names no further tail of
// the type and the extra tails wait unconfirmed. At or under it, and with no
// chart to read, the rule counts as it always has.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { AlaskaFlightStatus, fetchAlaskaFlightStatus } from "../src/api/alaska-status";
import { utcDay } from "../src/database/chart-bounds";
import {
  reconcileTypeDeterministicFleets,
  replaceFleetProgress,
  typeRuleCounts,
} from "../src/database/database";
import { GAUGES, metrics } from "../src/observability";
import { checkOne } from "../src/scripts/alaska-verifier";
import { addFleet, addFlight, makeSyntheticDb } from "./helpers";

const DAY_MS = 86400_000;
const chartDay = (daysAgo: number) => utcDay(Date.now() - daysAgo * DAY_MS);

interface TypeCase {
  airline: "AS" | "HA";
  family: string;
  aircraftType: string;
  typeCode: string;
  segment: string;
  prefix: string;
}

const TYPES: TypeCase[] = [
  {
    airline: "AS",
    family: "E175",
    aircraftType: "Embraer ERJ-175LR",
    typeCode: "E175",
    segment: "express",
    prefix: "6",
  },
  {
    airline: "HA",
    family: "A321",
    aircraftType: "Airbus A321-271N",
    typeCode: "321",
    segment: "partner",
    prefix: "2",
  },
  {
    airline: "HA",
    family: "A330",
    aircraftType: "Airbus A330-243",
    typeCode: "332",
    segment: "partner",
    prefix: "3",
  },
];

const tailOf = (t: TypeCase, i: number) =>
  `N${t.prefix}${String(i).padStart(2, "0")}${t.airline === "AS" ? "QX" : "HA"}`;

function seedRoster(db: Database, t: TypeCase, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    addFleet(db, tailOf(t, i), "unknown", {
      airline: t.airline,
      aircraftType: t.aircraftType,
      verifiedAt: null,
    });
  }
}

/** Alaska's chart, stored as the tracker job stores it: every type complete
 * at `connected`, all of them under AS. */
function storeChart(db: Database, connected: Record<string, number>, asOf = chartDay(19)) {
  replaceFleetProgress(
    db,
    "AS",
    TYPES.map((t) => ({
      segment: t.segment,
      type_code: t.typeCode,
      total: connected[t.family],
      starlink_complete: connected[t.family],
      in_mod: 0,
      verification_needed: 0,
      sheet_updated: asOf,
    })),
    { wholeAirline: true }
  );
}

function listed(db: Database, t: TypeCase): string[] {
  return (
    db
      .query(
        "SELECT TailNumber AS tail FROM starlink_planes WHERE airline = ? AND aircraft = ? ORDER BY 1"
      )
      .all(t.airline, t.aircraftType) as Array<{ tail: string }>
  ).map((r) => r.tail);
}

function status(db: Database, tail: string): string | null {
  return (
    db.query("SELECT starlink_status FROM united_fleet WHERE tail_number = ?").get(tail) as {
      starlink_status: string | null;
    }
  ).starlink_status;
}

function gauges<T>(run: () => T): { result: T; over: Map<string, number> } {
  const over = new Map<string, number>();
  const original = metrics.gauge;
  metrics.gauge = (name, value, tags) => {
    if (name === GAUGES.TYPE_RULE_OVER_CHART) {
      over.set(`${tags?.airline}:${tags?.aircraft_type}`, value);
    }
  };
  try {
    return { result: run(), over };
  } finally {
    metrics.gauge = original;
  }
}

const SIZE = 4;
const AT = { E175: SIZE, A321: SIZE, A330: SIZE };

describe("type rule held to the airline's own count", () => {
  for (const t of TYPES) {
    describe(`${t.airline} ${t.family}`, () => {
      test("a roster equal to the chart is counted whole", () => {
        const db = makeSyntheticDb();
        for (const u of TYPES) seedRoster(db, u, 0, SIZE);
        storeChart(db, AT);
        const { over } = gauges(() => reconcileTypeDeterministicFleets(db));
        expect(listed(db, t)).toHaveLength(SIZE);
        expect(status(db, tailOf(t, 0))).toBe("confirmed");
        expect(over.get(`${t.airline === "AS" ? "alaska" : "hawaiian"}:${t.family}`)).toBe(0);
        db.close();
      });

      test("a roster under the chart is counted whole", () => {
        const db = makeSyntheticDb();
        for (const u of TYPES) seedRoster(db, u, 0, SIZE - 1);
        storeChart(db, AT);
        reconcileTypeDeterministicFleets(db);
        expect(listed(db, t)).toHaveLength(SIZE - 1);
        db.close();
      });

      test("a roster over the chart names no tail, and the gauge says by how many", () => {
        const db = makeSyntheticDb();
        for (const u of TYPES) seedRoster(db, u, 0, SIZE);
        seedRoster(db, t, SIZE, SIZE + 1);
        storeChart(db, AT);
        const { over } = gauges(() => reconcileTypeDeterministicFleets(db));
        expect(listed(db, t)).toEqual([]);
        expect(status(db, tailOf(t, SIZE))).toBe("unknown");
        expect(over.get(`${t.airline === "AS" ? "alaska" : "hawaiian"}:${t.family}`)).toBe(1);
        // The other types, at their chart's count, still count whole.
        for (const u of TYPES.filter((u) => u !== t)) expect(listed(db, u)).toHaveLength(SIZE);
        const count = typeRuleCounts(db, t.airline).find((c) => c.family === t.family);
        expect(count).toMatchObject({ roster: SIZE + 1, over: true, unchecked: null });
        expect(count?.chart).toMatchObject({ owner: "AS", connected: SIZE });
        db.close();
      });

      test("a tail arriving past the chart's count waits; those already counted stay", () => {
        const db = makeSyntheticDb();
        for (const u of TYPES) seedRoster(db, u, 0, SIZE);
        storeChart(db, AT);
        reconcileTypeDeterministicFleets(db);
        seedRoster(db, t, SIZE, SIZE + 1);
        reconcileTypeDeterministicFleets(db);
        expect(listed(db, t)).toHaveLength(SIZE);
        expect(listed(db, t)).not.toContain(tailOf(t, SIZE));
        expect(status(db, tailOf(t, SIZE))).toBe("unknown");
        // The chart catches up: the waiting tail is counted on the next pass.
        storeChart(db, { ...AT, [t.family]: SIZE + 1 });
        reconcileTypeDeterministicFleets(db);
        expect(listed(db, t)).toContain(tailOf(t, SIZE));
        db.close();
      });

      test("with no chart stored, the rule counts as before", () => {
        const db = makeSyntheticDb();
        seedRoster(db, t, 0, SIZE + 1);
        reconcileTypeDeterministicFleets(db);
        expect(listed(db, t)).toHaveLength(SIZE + 1);
        const count = typeRuleCounts(db, t.airline).find((c) => c.family === t.family);
        expect(count).toMatchObject({ chart: null, over: false });
        expect(count?.unchecked).toContain("no AS chart stored");
        db.close();
      });

      test("with a chart past its age bound, the rule counts as before", () => {
        const db = makeSyntheticDb();
        seedRoster(db, t, 0, SIZE + 1);
        storeChart(db, AT, chartDay(120));
        reconcileTypeDeterministicFleets(db);
        expect(listed(db, t)).toHaveLength(SIZE + 1);
        const count = typeRuleCounts(db, t.airline).find((c) => c.family === t.family);
        expect(count?.unchecked).toContain("date_old");
        db.close();
      });
    });
  }

  test("a type the chart has no line for counts as before, and says so", () => {
    const db = makeSyntheticDb();
    const [e175, a321] = TYPES;
    seedRoster(db, e175, 0, SIZE + 1);
    replaceFleetProgress(
      db,
      "AS",
      [
        {
          segment: a321.segment,
          type_code: a321.typeCode,
          total: 1,
          starlink_complete: 1,
          in_mod: 0,
          verification_needed: 0,
          sheet_updated: chartDay(19),
        },
      ],
      { wholeAirline: true }
    );
    reconcileTypeDeterministicFleets(db);
    expect(listed(db, e175)).toHaveLength(SIZE + 1);
    expect(typeRuleCounts(db, "AS")[0]?.unchecked).toBe("no E175 line on AS's chart");
    db.close();
  });

  test("Qatar's type rule has no chart to be held to", () => {
    const db = makeSyntheticDb();
    addFleet(db, "A7-BAA", "unknown", { airline: "QR", aircraftType: "Boeing 777-3DZ(ER)" });
    expect(typeRuleCounts(db, "QR")).toEqual([]);
    db.close();
  });
});

describe("alaska-verifier under the count", () => {
  const a330 = TYPES[2];
  const seen = (tail: string) =>
    (async (): Promise<AlaskaFlightStatus> => ({
      flightNumber: "HA123",
      tailNumber: tail,
      carrierCode: "HA",
      equipmentType: a330.aircraftType,
      equipmentName: null,
      operatingAirlineCode: "HA",
      isHawaiian: true,
      codeshares: [],
    })) as unknown as typeof fetchAlaskaFlightStatus;

  function verifierDb(rosterSize: number): { db: Database; tail: string } {
    const db = makeSyntheticDb();
    seedRoster(db, a330, 0, rosterSize);
    storeChart(db, AT);
    const tail = tailOf(a330, 0);
    db.query("UPDATE united_fleet SET verified_at = 1 WHERE tail_number = ?").run(tail);
    addFlight(db, tail, "HA123", "HNL", Math.floor(Date.now() / 1000) + 6 * 3600, {
      arrivalAirport: "LAX",
      airline: "HA",
    });
    return { db, tail };
  }

  test("at the chart's count, seeing the plane on its type settles it Starlink", async () => {
    const { db, tail } = verifierDb(SIZE);
    expect(await checkOne(db, "HA", seen(tail))).toBe("success");
    expect(status(db, tail)).toBe("confirmed");
    db.close();
  });

  test("over the chart's count, seeing the plane settles nothing", async () => {
    const { db, tail } = verifierDb(SIZE + 1);
    expect(await checkOne(db, "HA", seen(tail))).toBe("success");
    expect(status(db, tail)).toBe("unknown");
    const log = db
      .query(
        "SELECT wifi_provider, has_starlink FROM starlink_verification_log WHERE tail_number = ?"
      )
      .get(tail) as { wifi_provider: string | null; has_starlink: number | null };
    expect(log).toEqual({ wifi_provider: null, has_starlink: null });
    db.close();
  });
});
