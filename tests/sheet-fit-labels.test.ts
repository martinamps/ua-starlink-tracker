/**
 * The sheet's two "not yet" Wi-Fi labels, "SL MOD" and "SL unvrfd" (22 Dec
 * 2026), through the real sheet reader. A labelled tail is never listed,
 * counted or held back as a listing; the label only sets how soon our own
 * checks look again, under the united.com ceiling. No test here reaches the
 * sheet, united.com, FR24 or any other host.
 */
import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { buildTailPage } from "../src/api/tail-page";
import {
  getListedNotCounted,
  getTotalCount,
  getWifiMismatches,
  recordAirborneSightings,
  updateFleetVerificationResult,
} from "../src/database/database";
import {
  FIT_LABEL_MOVES_PER_DAY,
  FIT_LABEL_RECHECK_SECS,
  SHEET_FIT_LABELS_MAX,
} from "../src/database/discovery-cadence";
import { createReaderFactory } from "../src/database/reader";
import { applySheetFitLabels, getSheetFitLabels } from "../src/database/sheet-fit-labels";
import { equippedSql } from "../src/database/sql/equipped";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runSheetScrape } from "../src/scripts/sheet-scrape";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import { UNITED_DAILY_CHECK_BUDGET } from "../src/scripts/united-check-budget";
import { parseSheetFitLabel } from "../src/utils/sheet-fit-label";
import { FLEET_SHEETS, fetchAllSheets, looksLikeStarlinkTypo } from "../src/utils/utils";
import { makeFreshDb, utc } from "./helpers";
import { DAY, HOUR, busiestDay, runClock, seedFleet } from "./united-check-sim";

const T0 = utc("2026-12-23T12:00:00Z");
const MAX8 = "Boeing 737 MAX 8";
const MAINLINE = FLEET_SHEETS[1];
const TAB = MAINLINE.gids[0];
/** Listed throughout, so a read is never one that lists nothing. */
const LISTED = "N37500";

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  setSystemTime(new Date(T0 * 1000));
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});
afterAll(() => setSystemTime());

/** One hourly read of a mainline tab whose Wi-Fi cells are these. */
async function readSheet(db: Database, cells: Record<string, string>, failing = false) {
  const csv = [
    "Aircraft,Reg #,AC #,WiFi",
    ...Object.entries({ [LISTED]: "Starlink", ...cells }).map(
      ([tail, wifi], i) => `737-8,${tail},${7000 + i},${wifi}`
    ),
  ].join("\n");
  const second = MAINLINE.gids[1];
  const read: typeof fetchAllSheets = (opts = {}) =>
    fetchAllSheets({
      ...opts,
      fetchTabs: async (doc) =>
        FLEET_SHEETS.find((s) => s.docId === doc)?.gids.map((gid) => ({ gid, name: `${gid}` })) ??
        null,
      fetchCsv: async (doc, gid) => {
        if (doc === MAINLINE.docId && gid === TAB) {
          if (failing) throw new Error("HTTP error! Status: 503");
          return csv;
        }
        if (failing && doc === MAINLINE.docId && gid === second) {
          return "Aircraft,Reg #,AC #,WiFi\n737-8,N37599,7099,Starlink";
        }
        return "Aircraft,Reg #,WiFi";
      },
    });
  const result = await runSheetScrape(db, read, undefined, async () => {});
  expect(result.outcome).toBe("success");
  return result;
}

function addNegative(
  db: Database,
  tail: string,
  opts: { readAt?: number; next?: number; attempts?: number } = {}
): void {
  const readAt = opts.readAt ?? T0 - 2 * HOUR;
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, next_check_after, check_attempts, airline)
     VALUES (?, ?, 'fr24', 1, ?, 'mainline', 'United Airlines', 'negative', 'Viasat', ?, ?, ?, 'UA')`
  ).run(tail, MAX8, T0, readAt, opts.next ?? T0 + 8 * DAY, opts.attempts ?? 0);
  for (const at of [readAt - 9 * DAY, readAt - 5 * DAY, readAt]) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
       VALUES (?, 'united', ?, 0, 'Viasat', ?, 'UA99', NULL, 1, 'UA')`
    ).run(tail, at, MAX8);
  }
}

const nextCheck = (db: Database, tail: string) =>
  (
    db.query("SELECT next_check_after AS at FROM united_fleet WHERE tail_number = ?").get(tail) as {
      at: number;
    }
  ).at;

const listing = (db: Database, tail: string) =>
  db.query("SELECT wifi, DateFound FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
    wifi: string;
    DateFound: string;
  } | null;

const counted = (db: Database, tail: string) =>
  db
    .query(`SELECT 1 FROM starlink_planes sp WHERE sp.TailNumber = ? AND ${equippedSql("sp")}`)
    .get(tail) !== null;

const heldBack = (db: Database) =>
  JSON.stringify([getWifiMismatches(db, "UA"), getListedNotCounted(db, "UA")]);

describe("reading the label", () => {
  test("the two labels, however typed; nothing else", () => {
    for (const v of ["SL MOD", "SL Mod", "sl mod", "SLMOD", "SL\u00a0MOD "]) {
      expect(parseSheetFitLabel(v)).toBe("in_shop");
    }
    for (const v of ["SL unvrfd", "SL unverified", "SL Unvfd", " sl  UNVRFD"]) {
      expect(parseSheetFitLabel(v)).toBe("unverified");
    }
    for (const v of ["Starlink", "StrLnk", "SL", "ViaSatKA", "MOD", "unvrfd", "", null]) {
      expect(parseSheetFitLabel(v)).toBeNull();
    }
  });

  test("another SL wording is reported as a cell worth a look, the two known ones are not", () => {
    expect(looksLikeStarlinkTypo("SL done")).toBe(true);
    expect(looksLikeStarlinkTypo("SL MOD")).toBe(false);
    expect(looksLikeStarlinkTypo("SL unvrfd")).toBe(false);
  });
});

describe("a labelled tail through the hourly read", () => {
  for (const label of ["SL MOD", "SL unvrfd"]) {
    test(`"${label}" lists, counts and holds back nothing, exactly like another provider`, async () => {
      const [db, other] = [makeFreshDb(), makeFreshDb()];
      for (const d of [db, other]) addNegative(d, "N17358");
      await readSheet(db, { N17358: label });
      await readSheet(other, { N17358: "ViaSatKA" });

      expect(listing(db, "N17358")).toBeNull();
      expect(counted(db, "N17358")).toBe(false);
      expect(heldBack(db)).toBe(heldBack(other));
      expect(heldBack(db)).not.toContain("N17358");
      expect(getTotalCount(db, "UA")).toBe(getTotalCount(other, "UA"));
      const status = (d: Database) =>
        d
          .query(
            "SELECT starlink_status, verified_wifi, verified_at FROM united_fleet WHERE tail_number = 'N17358'"
          )
          .get();
      expect(status(db)).toEqual(status(other));
      const page = (d: Database) =>
        buildTailPage(AIRLINES.UA, createReaderFactory(d)("UA"), "N17358");
      expect(page(db)).not.toBeNull();
      expect(page(db)).toEqual(page(other));
      db.close();
      other.close();
    });

    test(`"${label}" turning to Starlink is a new listing at the next hourly read`, async () => {
      const db = makeFreshDb();
      addNegative(db, "N17358", { next: T0 + 20 * HOUR });
      await readSheet(db, { N17358: label });
      expect(listing(db, "N17358")).toBeNull();

      const later = T0 + 3 * DAY;
      setSystemTime(new Date(later * 1000));
      db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = 'N17358'").run(
        later + 6 * DAY
      );
      await readSheet(db, { N17358: "Starlink" });
      expect(listing(db, "N17358")).toEqual({ wifi: "Starlink", DateFound: "2026-12-26" });
      // Still a listing our Viasat reads dispute, so not counted on the sheet's
      // word, but looked at now instead of in six days.
      expect(counted(db, "N17358")).toBe(false);
      expect(nextCheck(db, "N17358")).toBeLessThanOrEqual(later);
      expect(getSheetFitLabels(db, "UA").has("N17358")).toBe(false);
      db.close();
    });
  }

  test("a listing relabelled and listed again within the week is listed again at once", async () => {
    const db = makeFreshDb();
    addNegative(db, "N38446");
    await readSheet(db, { N38446: "Starlink" });
    expect(listing(db, "N38446")).not.toBeNull();
    setSystemTime(new Date((T0 + HOUR) * 1000));
    await readSheet(db, { N38446: "SL unvrfd" });
    expect(listing(db, "N38446")).toBeNull();
    setSystemTime(new Date((T0 + 2 * HOUR) * 1000));
    await readSheet(db, { N38446: "Starlink" });
    expect(listing(db, "N38446")?.wifi).toBe("Starlink");
    db.close();
  });
});

describe("how soon a labelled tail is looked at again", () => {
  test("unverified: a day after its newest reading, not on the family's interval", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358");
    addNegative(db, "N17359");
    await readSheet(db, { N17358: "SL unvrfd", N17359: "ViaSatKA" });
    expect(nextCheck(db, "N17358")).toBe(T0 - 2 * HOUR + DAY);
    expect(nextCheck(db, "N17359")).toBe(T0 + 8 * DAY);
    db.close();
  });

  test("a turn already sooner is never put off", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358", { next: T0 + 3 * HOUR });
    await readSheet(db, { N17358: "SL unvrfd" });
    expect(nextCheck(db, "N17358")).toBe(T0 + 3 * HOUR);
    db.close();
  });

  test("a tail with no flights keeps its backoff through every hourly read", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358", { readAt: T0 - 9 * DAY, next: T0 + 20 * HOUR, attempts: 7 });
    for (let h = 0; h < 3; h++) {
      setSystemTime(new Date((T0 + h * HOUR) * 1000));
      await readSheet(db, { N17358: "SL unvrfd" });
    }
    expect(nextCheck(db, "N17358")).toBe(T0 + 20 * HOUR);
    db.close();
  });

  test("a check that read no provider does not make the tail due again within the hour", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358", { readAt: T0 - 9 * DAY });
    updateFleetVerificationResult(db, "N17358", {
      starlinkStatus: "negative",
      verifiedWifi: "Viasat",
    });
    db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = 'N17358'").run(
      T0 + 8 * DAY
    );
    await readSheet(db, { N17358: "SL unvrfd" });
    expect(nextCheck(db, "N17358")).toBe(T0 + DAY);
    db.close();
  });

  test("in the shop: the turn is left alone, and each reading after it sets a daily one", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358");
    await readSheet(db, { N17358: "SL MOD" });
    expect(nextCheck(db, "N17358")).toBe(T0 + 8 * DAY);
    updateFleetVerificationResult(db, "N17358", {
      starlinkStatus: "negative",
      verifiedWifi: "Viasat",
    });
    // The spread is a tenth either way.
    expect(nextCheck(db, "N17358") - T0).toBeLessThanOrEqual(1.1 * FIT_LABEL_RECHECK_SECS);
    expect(nextCheck(db, "N17358") - T0).toBeGreaterThanOrEqual(0.9 * FIT_LABEL_RECHECK_SECS);
    db.close();
  });

  test("once the label is gone, the next reading is back on the family's interval", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358");
    await readSheet(db, { N17358: "SL MOD" });
    await readSheet(db, { N17358: "ViaSatKA" });
    updateFleetVerificationResult(db, "N17358", {
      starlinkStatus: "negative",
      verifiedWifi: "Viasat",
    });
    expect(nextCheck(db, "N17358") - T0).toBeGreaterThan(2 * DAY);
    db.close();
  });

  test("a tab that fails to load keeps its labels", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358");
    await readSheet(db, { N17358: "SL unvrfd" });
    const result = await readSheet(db, {}, true);
    expect(result.held).toBe(1);
    expect(getSheetFitLabels(db, "UA").get("N17358")).toBe("unverified");
    db.close();
  });

  test("more labels than the cap move nothing", () => {
    const db = makeFreshDb();
    const tails = Array.from({ length: SHEET_FIT_LABELS_MAX + 1 }, (_, i) => `N${20000 + i}`);
    for (const t of tails) addNegative(db, t);
    const labels = tails.map((tail) => ({ tail, label: "unverified" as const }));
    expect(applySheetFitLabels(db, "UA", labels)).toEqual([]);
    expect(getSheetFitLabels(db, "UA").size).toBe(0);
    expect(applySheetFitLabels(db, "UA", labels.slice(1)).length).toBeGreaterThan(0);
    expect(getSheetFitLabels(db, "UA").size).toBe(SHEET_FIT_LABELS_MAX);
    db.close();
  });

  test("labels put on other tails every hour move no more than a day's allowance", () => {
    const db = makeFreshDb();
    const moved: string[] = [];
    for (let h = 0; h < 25; h++) {
      const tails = Array.from({ length: 20 }, (_, i) => `N${20000 + 100 * h + i}`);
      for (const t of tails) addNegative(db, t, { readAt: T0 - 3 * DAY, next: T0 + 9 * DAY });
      const now = T0 + h * HOUR;
      const labels = tails.map((tail) => ({ tail, label: "unverified" as const }));
      moved.push(...applySheetFitLabels(db, "UA", labels, undefined, now));
      expect(moved).toHaveLength(h < 24 ? FIT_LABEL_MOVES_PER_DAY : 2 * FIT_LABEL_MOVES_PER_DAY);
    }
    db.close();
  });
});

describe("a tail coming back from the shop", () => {
  /** Swept every five minutes all along; `tail` last seen airborne 40 h ago. */
  function groundedFor40h(db: Database, tail: string): void {
    for (let t = T0 - 41 * HOUR; t < T0; t += 300) {
      db.query(
        `INSERT INTO adsb_sweeps
           (swept_at, provider, requests, latency_ms, tails_queried, observed, airborne,
            matched, mismatched, no_assignment, no_callsign, non_revenue, low_speed)
         VALUES (?, 'test', 1, 1, 900, 500, 400, 0, 0, 0, 0, 0, 0)`
      ).run(t);
    }
    db.query("UPDATE united_fleet SET adsb_last_airborne = ? WHERE tail_number = ?").run(
      T0 - 40 * HOUR,
      tail
    );
    // The family is being fitted: that is what lets a return be pulled at all.
    db.query(
      `INSERT INTO fleet_progress_tails (airline, tail, segment, type_code, state, fetched_at)
       VALUES ('UA', ?, 'mainline', '738M', 'in_mod', ?)`
    ).run(tail, T0);
    // The allowance is a share of the negative tails.
    for (let i = 0; i < 300; i++) addNegative(db, `N${30000 + i}`);
  }

  test("is looked at when it first flies, though its daily turn was hours away", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358", { next: T0 + 20 * HOUR });
    groundedFor40h(db, "N17358");
    await readSheet(db, { N17358: "SL MOD" });
    expect(recordAirborneSightings(db, "UA", ["N17358"], T0, 300)).toEqual(["N17358"]);
    expect(nextCheck(db, "N17358")).toBe(T0);
    db.close();
  });

  test("without the label the same turn stands, as before", async () => {
    const db = makeFreshDb();
    addNegative(db, "N17358", { next: T0 + 20 * HOUR });
    groundedFor40h(db, "N17358");
    await readSheet(db, { N17358: "ViaSatKA" });
    expect(recordAirborneSightings(db, "UA", ["N17358"], T0, 300)).toEqual([]);
    db.close();
  });
});

describe("under the united.com ceiling", () => {
  // The real jobs over a fleet that already asks for the whole ceiling.
  test("labelled tails are read daily, the rest as before, and no day passes the ceiling", async () => {
    const db = makeFreshDb();
    const start = utc("2026-12-01T00:00:00Z");
    const days = 3;
    setSystemTime(new Date(start * 1000));
    const fleet = seedFleet(db, start, { equipped: 1300, unequipped: 200 });
    const labelled = new Set(fleet.unequipped.slice(0, 34));
    applySheetFitLabels(
      db,
      "UA",
      [...labelled].map((tail) => ({ tail, label: "unverified" as const })),
      undefined,
      start
    );
    // All of them due, past the day's allowance of moves: the pace is the point.
    for (const tail of labelled) {
      db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = ?").run(
        start,
        tail
      );
    }
    await runClock({
      db,
      fleet,
      fromSec: start,
      toSec: start + days * DAY,
      verifierEverySec: 240,
      discoveryEverySec: 240,
      verifierTick: () => runVerifierTick(db, fleet.verifier),
      discoveryTick: () => runDiscoveryBatch(db, 1, fleet.discovery),
    });
    const busiest = busiestDay(fleet.checks.map((c) => c.at));
    expect(busiest).toBeLessThanOrEqual(UNITED_DAILY_CHECK_BUDGET);
    // The ceiling was in reach, or the line above would say nothing.
    expect(busiest).toBeGreaterThan(UNITED_DAILY_CHECK_BUDGET - 30);
    const looks = (mine: boolean) => {
      const tails = fleet.unequipped.filter((t) => labelled.has(t) === mine);
      const own = new Set(tails);
      return fleet.checks.filter((c) => own.has(c.tail)).length / tails.length / days;
    };
    expect(looks(true)).toBeGreaterThan(0.8);
    expect(looks(true)).toBeLessThan(1.4);
    expect(looks(false)).toBeLessThan(0.4);
    db.close();
  }, 60_000);
});
