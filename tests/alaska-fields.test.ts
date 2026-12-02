/**
 * The field names in Alaska's flight-status data: read as names alone from an
 * answer the verifier already fetched, kept with the time each was first
 * seen, and reported once a day from what is stored.
 *
 * No request is made: the one fetch here is answered by a stand-in. What is
 * pinned: a value never reaches the stored row, the report, a log line or a
 * gauge; a new name is told apart from a known one; and the reader's answer
 * is the one it always gave.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { KNOWN_ALASKA_FIELDS, fieldPaths } from "../src/api/alaska-fields";
import { fetchAlaskaFlightStatus } from "../src/api/alaska-status";
import { getMeta } from "../src/database/database";
import { GAUGES, metrics } from "../src/observability/metrics";
import {
  alaskaFieldReport,
  noteAlaskaFields,
  reportAlaskaFields,
  startAlaskaFieldReportJob,
} from "../src/scripts/alaska-field-report";
import { checkOne } from "../src/scripts/alaska-verifier";
import * as logger from "../src/utils/logger";
import { addFleet, addFlight, makeFreshDb } from "./helpers";

const SECRET_TAIL = "N999ZZ";
const SECRET_WIFI = "Starlink-High-Speed";

/** What the site sends today, in the shape our reader takes, plus fields it ignores. */
const today = {
  flightNumber: "12",
  searchDate: "2026-12-02",
  flights: [
    {
      tailNumber: SECRET_TAIL,
      carrierCode: "AS",
      equipmentType: "73H",
      equipmentName: "Boeing 737-800",
      operatingAirlineCode: "AS",
      isHawaiian: false,
      codeshares: [{ marketingAirlineCode: "AA", marketingFlightNumber: "7012" }],
      departure: { airportCode: "SEA", gate: "N7", times: [{ kind: "scheduled", at: "x" }] },
      status: "OnTime",
    },
  ],
};

/** The same, the day Alaska adds what a plane has on board. */
const withWifi = {
  ...today,
  flights: [{ ...today.flights[0], amenities: { wifiType: SECRET_WIFI, power: true } }],
};

/** SvelteKit's flat encoding of `value`: each object's values are indices. */
function flat(value: unknown): unknown[] {
  const out: unknown[] = [];
  const put = (v: unknown): number => {
    const at = out.length;
    out.push(null);
    if (Array.isArray(v)) out[at] = v.map(put);
    else if (v && typeof v === "object") {
      out[at] = Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, put(inner)]));
    } else out[at] = v;
    return at;
  };
  put(value);
  return out;
}

const payload = (root: unknown) =>
  new Response(JSON.stringify({ type: "data", nodes: [null, { type: "data", data: flat(root) }] }));

const NOW = 1_800_000_000;
const DAY = 86_400;

let db: Database;
beforeEach(() => {
  db = makeFreshDb();
});
afterEach(() => db.close());

describe("the names in an answer", () => {
  test("are paths, a list's items sharing one, and hold no value", () => {
    const paths = fieldPaths(today);
    expect(paths).toContain("flights[].tailNumber");
    expect(paths).toContain("flights[].codeshares[].marketingAirlineCode");
    expect(paths).toContain("flights[].departure.times[].kind");
    expect(paths).toContain("searchDate");
    const text = JSON.stringify(paths);
    for (const value of [SECRET_TAIL, "73H", "N7", "OnTime", "2026-12-02", "7012"]) {
      expect(text).not.toContain(value);
    }
  });

  test("every field our reader takes is in the known list, and nothing else of today's", () => {
    const unknown = fieldPaths(today).filter((p) => !KNOWN_ALASKA_FIELDS.has(p));
    expect(unknown).toEqual([
      "flights[].departure",
      "flights[].departure.airportCode",
      "flights[].departure.gate",
      "flights[].departure.times",
      "flights[].departure.times[].at",
      "flights[].departure.times[].kind",
      "flights[].status",
      "searchDate",
    ]);
    for (const known of KNOWN_ALASKA_FIELDS) expect(fieldPaths(today)).toContain(known);
  });

  test("a stranger's payload cannot make the list long or odd", () => {
    const wide = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`f${i}`, i]));
    expect(fieldPaths(wide).length).toBeLessThanOrEqual(5_000);
    let deep: unknown = "end";
    for (let i = 0; i < 200; i++) deep = { inner: deep };
    expect(fieldPaths(deep).length).toBeLessThanOrEqual(6);
    expect(
      fieldPaths({ "<script>": 1, "a b": 2, "": 3, "2026-12-02": 4, [`x${"y".repeat(60)}`]: 5 })
    ).toEqual([]);
    for (const none of [null, undefined, 7, "text", []]) expect(fieldPaths(none)).toEqual([]);
  });
});

describe("the reader", () => {
  test("hands over the names of the answer it fetched, with one request and the same answer", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () =>
      payload(withWifi)) as unknown as typeof fetch);
    try {
      const names: string[][] = [];
      const withNames = await fetchAlaskaFlightStatus("12", "2026-12-02", "AS", (p) =>
        names.push(p)
      );
      const without = await fetchAlaskaFlightStatus("12", "2026-12-02", "AS");
      expect(fetched).toHaveBeenCalledTimes(2);
      expect(withNames).toEqual(without);
      expect(withNames?.tailNumber).toBe(SECRET_TAIL);
      expect(names).toHaveLength(1);
      expect(names[0]).toContain("flights[].amenities.wifiType");
      expect(JSON.stringify(names)).not.toContain(SECRET_WIFI);
    } finally {
      fetched.mockRestore();
    }
  });

  test("a failure to keep the names costs no answer", async () => {
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async () =>
      payload(today)) as unknown as typeof fetch);
    try {
      const status = await fetchAlaskaFlightStatus("12", "2026-12-02", "AS", () => {
        throw new Error("disk full");
      });
      expect(status?.equipmentType).toBe("73H");
    } finally {
      fetched.mockRestore();
    }
  });
});

describe("the verifier", () => {
  test("keeps the names of the answer it was checking a plane with", async () => {
    const soon = Math.floor(Date.now() / 1000) + 6 * 3600;
    addFleet(db, "N644AS", "unknown", {
      airline: "AS",
      aircraftType: "737-800",
      verifiedAt: soon - 40 * DAY,
    });
    addFlight(db, "N644AS", "AS123", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
    let calls = 0;
    const stub = (async (
      _n: unknown,
      _d: unknown,
      _a: unknown,
      onNames?: (p: string[]) => void
    ) => {
      calls++;
      onNames?.(fieldPaths(withWifi));
      return {
        flightNumber: "123",
        tailNumber: "N644AS",
        carrierCode: "AS",
        equipmentType: "73H",
        equipmentName: null,
        operatingAirlineCode: "AS",
        isHawaiian: false,
        codeshares: [],
      };
    }) as unknown as typeof fetchAlaskaFlightStatus;
    await checkOne(db, "AS", stub);
    expect(calls).toBe(1);
    const report = alaskaFieldReport(db, Math.floor(Date.now() / 1000));
    expect(report.wifiLike).toContain("flights[].amenities.wifiType");
    expect(getMeta(db, "alaska_status_fields", "AS") ?? "").not.toContain(SECRET_WIFI);
  });
});

describe("the stored names and the daily report", () => {
  test("with nothing read yet, the report is empty and says so", () => {
    expect(alaskaFieldReport(db, NOW)).toEqual({ seen: 0, unknown: [], fresh: [], wifiLike: [] });
  });

  test("a name is kept once, with when it was first seen, and never a value", () => {
    expect(noteAlaskaFields(db, fieldPaths(today), NOW - 10 * DAY).length).toBeGreaterThan(0);
    const row = getMeta(db, "alaska_status_fields", "AS") ?? "";
    // Read again a week on: nothing new, and the row is not rewritten.
    expect(noteAlaskaFields(db, fieldPaths(today), NOW - 3 * DAY)).toEqual([]);
    expect(getMeta(db, "alaska_status_fields", "AS")).toBe(row);
    for (const value of [SECRET_TAIL, "73H", "OnTime", "Boeing"]) expect(row).not.toContain(value);
    const report = alaskaFieldReport(db, NOW);
    expect(report.unknown).toContain("flights[].status");
    expect(report.unknown).not.toContain("flights[].tailNumber");
    expect(report.fresh).toEqual([]);
    expect(report.wifiLike).toEqual([]);
  });

  test("the day Alaska adds a Wi-Fi field, the report names it as new and as Wi-Fi", () => {
    noteAlaskaFields(db, fieldPaths(today), NOW - 10 * DAY);
    expect(noteAlaskaFields(db, fieldPaths(withWifi), NOW - 3600)).toEqual([
      "flights[].amenities",
      "flights[].amenities.power",
      "flights[].amenities.wifiType",
    ]);
    const report = alaskaFieldReport(db, NOW);
    expect(report.fresh).toEqual([
      "flights[].amenities",
      "flights[].amenities.power",
      "flights[].amenities.wifiType",
    ]);
    expect(report.wifiLike).toEqual([
      "flights[].amenities",
      "flights[].amenities.power",
      "flights[].amenities.wifiType",
    ]);
    // A day later it is no longer new, and still listed.
    const later = alaskaFieldReport(db, NOW + 2 * DAY);
    expect(later.fresh).toEqual([]);
    expect(later.unknown).toContain("flights[].amenities.wifiType");
  });

  test("the report goes to the log and three gauges, names only", () => {
    noteAlaskaFields(db, fieldPaths(today), NOW - 10 * DAY);
    noteAlaskaFields(db, fieldPaths(withWifi), NOW - 3600);
    const gauge = spyOn(metrics, "gauge");
    const warned = spyOn(logger, "warn");
    const told = spyOn(logger, "info");
    try {
      reportAlaskaFields(db, NOW);
      const gauges = Object.fromEntries(gauge.mock.calls.map(([name, value]) => [name, value]));
      expect(gauges[GAUGES.ALASKA_STATUS_NEW_FIELDS]).toBe(3);
      expect(gauges[GAUGES.ALASKA_STATUS_WIFI_LIKE_FIELDS]).toBe(3);
      expect(gauges[GAUGES.ALASKA_STATUS_UNKNOWN_FIELDS]).toBe(11);
      for (const [, , tags] of gauge.mock.calls) expect(tags).toEqual({ airline: "alaska" });
      const lines = [...warned.mock.calls, ...told.mock.calls].map(([line]) => String(line));
      expect(lines.some((l) => l.includes("flights[].amenities.wifiType"))).toBe(true);
      expect(lines.some((l) => l.includes("first seen in the last day"))).toBe(true);
      for (const value of [SECRET_TAIL, SECRET_WIFI, "73H", "OnTime"]) {
        expect(lines.join("\n")).not.toContain(value);
      }
    } finally {
      gauge.mockRestore();
      warned.mockRestore();
      told.mockRestore();
    }
  });

  test("a row someone else wrote, or a broken one, reads as nothing kept", () => {
    for (const bad of ["not json", "[1,2]", '"text"', '{"a":"b"}', "null"]) {
      db.query(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('AS:alaska_status_fields', ?)"
      ).run(bad);
      expect(alaskaFieldReport(db, NOW).seen).toBe(0);
    }
  });

  test("the stored row stops growing", () => {
    const many = Array.from({ length: 2_000 }, (_, i) => `f${i}`);
    noteAlaskaFields(db, many, NOW);
    expect(alaskaFieldReport(db, NOW).seen).toBe(500);
  });

  test("the daily job reads the store and asks nobody", async () => {
    noteAlaskaFields(db, fieldPaths(today), NOW);
    const fetched = spyOn(globalThis, "fetch");
    const gauge = spyOn(metrics, "gauge");
    const job = startAlaskaFieldReportJob(db);
    try {
      await job.tick();
      expect(fetched).not.toHaveBeenCalled();
      expect(gauge.mock.calls.map(([name]) => name)).toContain(GAUGES.ALASKA_STATUS_UNKNOWN_FIELDS);
    } finally {
      job.stop();
      fetched.mockRestore();
      gauge.mockRestore();
    }
  });
});
