/**
 * Planes leave United's total by rule (fleet-standing.ts), so a broken source
 * could empty it, or stop it shedding retired planes, with nobody told. The
 * log names each one that goes, and says so at error level when more than ten
 * go at once, or when no sheet read could take one out for a day.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Browser } from "playwright";
import { AIRLINES } from "../src/airlines/registry";
import {
  MANY_LEAVE_LIMIT,
  SHEET_ABSENT_LIMIT,
  recordFleetStanding,
  reportLeaversBlocked,
} from "../src/database/fleet-standing";
import { LEFT_FLEET_AFTER_SEC, fleetRoster, programmeRoster } from "../src/database/roster";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { metrics } from "../src/observability/metrics";
import { syncFleetFromFR24 } from "../src/scripts/fleet-sync";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import * as logger from "../src/utils/logger";
import type { fetchAllSheets } from "../src/utils/utils";
import { makeFreshDb } from "./helpers";

const NOW = unixNow();
const ERJ = "ERJ-145XR";
const CRJ = "CRJ-200";

const tails = (n: number, first: number) => Array.from({ length: n }, (_, i) => `N${first + i}SK`);
const STAYING = tails(40, 100);
const IN_TOTAL = tails(30, 200);
const BESIDE = tails(30, 300);

let said: { info: string[]; error: string[] };
let sent: Array<{ name: string; value: number; tags: unknown }>;
const leftSent = () => sent.filter((s) => s.name === "fleet.left");
let spies: Array<{ mockRestore(): void }>;
beforeEach(() => {
  said = { info: [], error: [] };
  sent = [];
  const keep = (name: string, value: number, tags: unknown) => {
    if (name.startsWith("fleet.le")) sent.push({ name, value, tags });
  };
  spies = [
    spyOn(logger, "info").mockImplementation((m) => {
      if (m.startsWith("fleet total:")) said.info.push(m);
    }),
    spyOn(logger, "error").mockImplementation((m) => void said.error.push(m)),
    spyOn(logger, "warn").mockImplementation(() => {}),
    spyOn(metrics, "increment").mockImplementation((name, t, by = 1) => keep(name, by, t)),
    spyOn(metrics, "gauge").mockImplementation((name, value, t) => keep(name, value, t)),
  ];
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
});

function addRow(db: Database, tail: string, type: string, seenAt = NOW) {
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at,
       last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, 'express', 'unknown', 'UA')`
  ).run(tail, type, NOW - 200 * DAY_SEC, seenAt);
}

const rollOf = (list: readonly string[]) =>
  list.map((tail) => ({ tail, aircraft: CRJ, operatedBy: "SkyWest" }));

/** One hourly read of a sheet whose working tabs name STAYING alone. */
async function readSheet(db: Database) {
  const share = { total: 40, starlink: 1, unverified: 0, percentage: 2.5 };
  const sheet = (async () => ({
    totalAircraftCount: STAYING.length,
    starlinkAircraft: [
      {
        TailNumber: STAYING[0],
        Aircraft: CRJ,
        WiFi: "StrLnk",
        sheet_gid: "1",
        sheet_type: "CJ2",
        DateFound: "2026-01-01",
        OperatedBy: "SkyWest",
        fleet: "express",
      },
    ],
    fleetStats: { express: share, mainline: share },
    roll: rollOf(STAYING),
  })) as unknown as typeof fetchAllSheets;
  expect((await runSheetScrape(db, sheet, undefined, async () => {})).outcome).toBe("success");
}

/** A sheet read that lacks `gone` and `goneBeside`, planes nobody saw fly;
 * returns how many planes still count. */
async function leave(gone: number, goneBeside: number): Promise<number> {
  const db = makeFreshDb();
  for (const t of [...STAYING, ...IN_TOTAL.slice(0, gone)]) addRow(db, t, CRJ);
  for (const t of BESIDE.slice(0, goneBeside)) addRow(db, t, ERJ);
  await readSheet(db);
  const total = programmeRoster(db, "UA").length;
  db.close();
  return total;
}

describe("planes that leave at once", () => {
  test("the day this rule began, 7 from the total and 4 beside it, is named and quiet", async () => {
    expect(await leave(7, 4)).toBe(STAYING.length);
    expect(said.error).toEqual([]);
    const lines = said.info.filter((l) => l.includes(" no longer "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(IN_TOTAL.slice(0, 7).join(", "));
    expect(lines[1]).toContain(BESIDE.slice(0, 4).join(", "));
    expect(said.info).toContain("fleet total: UA now 40, 0 joined, 7 left");
    expect(leftSent()).toEqual([
      { name: "fleet.left", value: 7, tags: { airline: "united", in_total: "yes" } },
      { name: "fleet.left", value: 4, tags: { airline: "united", in_total: "no" } },
    ]);
  });

  test("a read that moves nobody says and sends nothing", async () => {
    await leave(0, 0);
    expect(said).toEqual({ info: [], error: [] });
    expect(leftSent()).toEqual([]);
  });

  test("every sheet read sends how long none could take a plane out", async () => {
    await leave(0, 0);
    const [gauge] = sent.filter((s) => s.name === "fleet.leavers_blocked_hours");
    expect(gauge.tags).toEqual({ airline: "united" });
    expect(gauge.value).toBeLessThan(0.1);
  });

  test.each([
    ["from the total", MANY_LEAVE_LIMIT, 0, IN_TOTAL],
    ["beside it", 0, MANY_LEAVE_LIMIT, BESIDE],
  ])(
    "one more than the limit %s is an error that names them all",
    async (_where, n, beside, from) => {
      await leave(n, beside);
      expect(said.error).toEqual([]);
      await leave(n && n + 1, beside && beside + 1);
      expect(said.error).toHaveLength(1);
      expect(said.error[0]).toContain(from.slice(0, MANY_LEAVE_LIMIT + 1).join(", "));
    }
  );

  test("a plane that stood on its Starlink listing alone is named when the listing ends", async () => {
    const db = makeFreshDb();
    for (const t of STAYING) addRow(db, t, CRJ);
    // FR24 dropped it long ago, and the sheet's row has been gone for two days.
    const gone = IN_TOTAL[0];
    addRow(db, gone, CRJ, NOW - LEFT_FLEET_AFTER_SEC - DAY_SEC);
    db.query(
      `INSERT INTO starlink_planes (TailNumber, aircraft, wifi, sheet_gid, sheet_type, DateFound,
         OperatedBy, fleet, airline, missing_since, row_missing_since)
       VALUES (?, ?, 'StrLnk', '1', 'CJ2', '2026-01-01', 'SkyWest', 'express', 'UA', ?3, ?3)`
    ).run(gone, CRJ, NOW - 2 * DAY_SEC);
    expect(fleetRoster(db, "UA")).toHaveLength(STAYING.length + 1);
    await readSheet(db);
    expect(fleetRoster(db, "UA")).toHaveLength(STAYING.length);
    expect(said.info.join("\n")).toContain(`${gone} no longer counted`);
    expect(leftSent()[0]).toMatchObject({ name: "fleet.left", value: 1 });
    db.close();
  });
});

describe("the fleet sync", () => {
  /** FR24's page for `list`, read as the scrape reads a whole list. */
  function fleetPage(list: readonly string[]): Browser {
    const rows = list.map((t) => ({
      links: [
        { text: t, href: `/data/aircraft/${t.toLowerCase()}` },
        { text: CRJ, href: "/data/aircraft/crj2" },
      ],
      cells: [t, CRJ],
    }));
    const page = {
      goto: async () => ({ status: () => 200, ok: () => true, headers: () => ({}) }),
      title: async () => "fleet",
      waitForTimeout: async () => {},
      locator: () => ({ isVisible: async () => false }),
      evaluate: async () => ({ text: `Number of aircraft${list.length}`, rows }),
      mainFrame: () => ({}),
      on: () => {},
      close: async () => {},
    };
    const context = { newPage: async () => page, close: async () => {} };
    return { newContext: async () => context } as unknown as Browser;
  }

  test("names the planes its list dropped two weeks before, loudly when they are many", async () => {
    const cfg = { ...AIRLINES.UA, regionalCarriers: [], minFleetSanity: 1 };
    for (const n of [3, MANY_LEAVE_LIMIT + 1]) {
      const db = makeFreshDb();
      // The last sync was a day ago, when these were still inside two weeks.
      for (const t of STAYING) addRow(db, t, CRJ, NOW - DAY_SEC);
      const gone = IN_TOTAL.slice(0, n);
      for (const t of gone) addRow(db, t, CRJ, NOW - LEFT_FLEET_AFTER_SEC - 60);
      expect(fleetRoster(db, "UA")).toHaveLength(STAYING.length + n);
      const result = await syncFleetFromFR24(db, cfg, fleetPage(STAYING));
      expect(result).toMatchObject({ success: true, total: STAYING.length });
      expect(fleetRoster(db, "UA")).toHaveLength(STAYING.length);
      const many = n > MANY_LEAVE_LIMIT;
      expect(said.error).toHaveLength(many ? 1 : 0);
      expect((many ? said.error : said.info).join("\n")).toContain(gone.join(", "));
      expect(sent.at(-1)).toMatchObject({ name: "fleet.left", value: n });
      db.close();
    }
  });
});

describe("no read able to take a plane out", () => {
  const ALL = [...STAYING, ...IN_TOTAL];
  /** Hourly reads from hour 1 on, each with `roll`; the hours that were loud. */
  function loudHours(roll: string[], whole: boolean, hours: number): number[] {
    const db = makeFreshDb();
    for (const t of ALL) addRow(db, t, CRJ);
    recordFleetStanding(db, "UA", rollOf(ALL), { whole: true }, NOW);
    const loud: number[] = [];
    for (let h = 1; h <= hours; h++) {
      const at = NOW + h * 3600;
      recordFleetStanding(db, "UA", rollOf(roll), { whole }, at);
      said.error = [];
      reportLeaversBlocked(db, "UA", at);
      if (said.error.length > 0) loud.push(h);
    }
    db.close();
    return loud;
  }

  test.each([
    ["too many planes missing", ALL.slice(SHEET_ABSENT_LIMIT + 1), true],
    ["a tab held", ALL, false],
    ["an empty roll", [], true],
  ])("is loud from a day on: %s", (_why, roll, whole) => {
    expect(loudHours(roll, whole, 26)).toEqual([24, 25, 26]);
    expect(sent.at(-1)).toEqual({
      name: "fleet.leavers_blocked_hours",
      value: 26,
      tags: { airline: "united" },
    });
  });

  test("a good read keeps it at 0", () => {
    expect(loudHours(ALL, true, 48)).toEqual([]);
    expect(new Set(sent.map((s) => s.value))).toEqual(new Set([0]));
  });

  test("before any sheet read is stored there is nothing to say", () => {
    const db = makeFreshDb();
    addRow(db, STAYING[0], CRJ);
    reportLeaversBlocked(db, "UA", NOW);
    expect(sent).toEqual([]);
    expect(said.error).toEqual([]);
    db.close();
  });
});
