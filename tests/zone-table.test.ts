/**
 * The clock at an airport follows the operating system's time zone table, not
 * Bun's own (src/utils/zone-table.ts). On 24 Dec 2026 every time we printed in
 * Vancouver, Calgary, Edmonton and Winnipeg was an hour early: three provinces
 * had kept summer time on 1 Nov, and the table built into Bun 1.4.5 predates
 * all three laws.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientScript, clientScriptCode, clientScriptSrc } from "../src/client/bundle";
import {
  formatPillTime,
  zonedClock,
  zonedDeparture,
  zonedIsoDate,
  zonedLongDate,
  zonedMinutes,
} from "../src/components/ui/format";
import { AIRPORT_REGISTER } from "../src/utils/airport-register-data";
import {
  AIRPORT_TZ,
  airportLocalDate,
  airportTimezone,
  localDayEndSec,
  secondsToFirstLocalMidnight,
  zonedWallTimeSec,
} from "../src/utils/airport-tz";
import { zoneOffsetSec, zoneTable, zoneTableRelease } from "../src/utils/zone-table";

const at = (iso: string) => Date.parse(iso) / 1000;

// The server and GitHub's check run Linux, whose table comes with the system's
// updates. A Mac's comes with macOS, whenever its owner takes one, and an old
// one there must not hold up a push.
const onLinux = test.skipIf(process.platform !== "linux");

describe("the rules we rely on", () => {
  // Hours east of UTC by law, each with an instant where an older table is wrong.
  const RULES: Array<[airport: string, instant: string, hours: number, since: string]> = [
    ["YVR", "2026-12-25T15:00:00Z", -7, "2026b: British Columbia keeps UTC-7"],
    ["YYC", "2026-12-25T15:00:00Z", -6, "2026c: Alberta keeps UTC-6"],
    ["YEG", "2027-12-25T15:00:00Z", -6, "2026c: Alberta keeps UTC-6"],
    ["YEV", "2026-12-25T15:00:00Z", -6, "2026d: the Northwest Territories keep UTC-6"],
    ["YWG", "2026-12-25T15:00:00Z", -5, "2026e: Manitoba keeps UTC-5"],
    ["RAK", "2026-12-25T15:00:00Z", 0, "2026c: Morocco is back on UTC"],
    ["HAV", "2026-12-25T15:00:00Z", -4, "2026f: Cuba skips one winter"],
  ];

  for (const [airport, instant, hours, since] of RULES) {
    onLinux(`${airport}: ${since}`, () => {
      const zone = airportTimezone(airport) ?? "";
      expect(
        zoneOffsetSec(zone, at(instant)) / 3600,
        `this machine's time zone table (${zoneTableRelease() ?? "none"}) is older than a rule we rely on: sudo apt-get update && sudo apt-get install tzdata`
      ).toBe(hours);
    });
  }

  onLinux("the table names its release", () => {
    expect(zoneTableRelease()).toMatch(/^20\d\d[a-z]+$/);
  });

  onLinux("every airport's zone is in the table, for two years on", () => {
    const table = zoneTable(process.env.TZDIR || "/usr/share/zoneinfo");
    const zones = new Set([
      ...Object.values(AIRPORT_TZ),
      ...Object.values(AIRPORT_REGISTER).map((row) => row[5]),
    ]);
    const inTwoYears = Date.now() / 1000 + 2 * 365 * 86_400;
    expect([...zones].filter((z) => table(z, inTwoYears) === null)).toEqual([]);
  });

  test("the image asks for the newest table below the copied files, and can't fail on it", () => {
    const lines = readFileSync(join(import.meta.dir, "..", "Dockerfile"), "utf8").split("\n");
    const refresh = lines.findIndex((l) => /^RUN .*--only-upgrade tzdata\) \|\| echo /.test(l));
    expect(refresh).toBeGreaterThan(lines.indexOf("COPY . ."));
  });
});

describe("times and dates on a page", () => {
  onLinux("a departure reads the airport's own clock, named as newer tables name it", () => {
    // UA1522 on 24 Dec 2026: Edmonton airport's own list has 07:00.
    expect(zonedDeparture(at("2026-12-24T13:00:00Z"), "America/Edmonton").full).toBe(
      "Thu, Dec 24, 7:00 AM MDT"
    );
    // UA5486 the same day: 09:40 on Winnipeg's.
    expect(zonedDeparture(at("2026-12-24T14:40:00Z"), "America/Winnipeg").time).toBe("9:40 AM CDT");
    expect(formatPillTime(at("2026-12-25T15:00:00Z"), "America/Vancouver")).toBe("FRI 8:00 AM PDT");
    expect(zonedClock(at("2026-12-25T15:00:00Z"), "America/Vancouver")).toBe("8:00 AM");
    expect(zonedMinutes(at("2026-12-25T15:00:00Z"), "America/Vancouver")).toBe(8 * 60);
  });

  onLinux("a zone whose name no table half a year away gives says its offset", () => {
    expect(zonedDeparture(at("2026-12-25T15:00:00Z"), "Africa/Casablanca").time).toMatch(
      /^3:00 PM GMT(\+0)?$/
    );
  });

  onLinux("half past midnight in Vancouver is already the new day, everywhere we date it", () => {
    const sec = at("2026-12-25T07:30:00Z");
    expect(airportLocalDate("YVR", sec)).toBe("2026-12-25");
    expect(zonedIsoDate(sec, "America/Vancouver")).toBe("2026-12-25");
    expect(zonedLongDate(sec, "America/Vancouver")).toBe("Friday, December 25, 2026");
    expect(zonedDeparture(sec, "America/Vancouver").full).toBe("Fri, Dec 25, 12:30 AM PDT");
    expect(localDayEndSec("YVR", "2026-12-24")).toBe(at("2026-12-25T07:00:00Z"));
    expect(secondsToFirstLocalMidnight(["YVR"], at("2026-12-25T06:00:00Z"))).toBe(3600);
    expect(zonedWallTimeSec("2026-12-25", 8 * 60, "America/Vancouver")).toBe(
      at("2026-12-25T15:00:00Z")
    );
  });

  test("places whose rules didn't change read as they did", () => {
    const winter = at("2026-12-25T15:00:00Z");
    const summer = at("2027-07-01T15:00:00Z");
    expect(zonedDeparture(winter, "America/Los_Angeles").full).toBe("Fri, Dec 25, 7:00 AM PST");
    expect(zonedDeparture(summer, "America/Los_Angeles").full).toBe("Thu, Jul 1, 8:00 AM PDT");
    expect(zonedDeparture(winter, "Asia/Kathmandu").time).toBe("8:45 PM GMT+5:45");
    expect(zonedDeparture(winter, "America/St_Johns").time).toBe("11:30 AM GMT-3:30");
    expect(zonedDeparture(winter, null).full).toBe("Fri, Dec 25, 3:00 PM UTC");
  });

  // The two sides of a change, a second apart, where an hour is skipped and where one repeats.
  test("a clock change falls on its second", () => {
    const time = (iso: string) => zonedDeparture(at(iso), "America/New_York").time;
    expect(time("2027-03-14T06:59:59Z")).toBe("1:59 AM EST");
    expect(time("2027-03-14T07:00:00Z")).toBe("3:00 AM EDT");
    expect(time("2027-11-07T05:59:59Z")).toBe("1:59 AM EDT");
    expect(time("2027-11-07T06:00:00Z")).toBe("1:00 AM EST");
  });
});

describe("reading the files", () => {
  const dir = mkdtempSync(join(tmpdir(), "zones-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A version 2 file: the 32-bit block empty, then these changes. */
  const file = (changes: Array<[iso: string, hours: number]>, footer: string): Buffer => {
    const head = (n: number, types: number) => {
      const h = Buffer.alloc(44);
      h.write("TZif2", 0, "latin1");
      h.writeUInt32BE(n, 32);
      h.writeUInt32BE(types, 36);
      h.writeUInt32BE(4, 40);
      return h;
    };
    const type = (hours: number) => {
      const t = Buffer.alloc(6);
      t.writeInt32BE(hours * 3600);
      return t;
    };
    const times = changes.map(([iso]) => {
      const t = Buffer.alloc(8);
      t.writeBigInt64BE(BigInt(at(iso)));
      return t;
    });
    return Buffer.concat([
      head(0, 1),
      type(-8),
      Buffer.from("ABC\0"),
      head(changes.length, changes.length + 1),
      ...times,
      Buffer.from(changes.map((_, i) => i + 1)),
      type(-8),
      ...changes.map(([, hours]) => type(hours)),
      Buffer.from("ABC\0"),
      Buffer.from(`\n${footer}\n`),
    ]);
  };

  test("before, between and after the changes", () => {
    writeFileSync(
      join(dir, "Settled"),
      file(
        [
          ["2026-03-08T10:00:00Z", -7],
          ["2026-11-01T09:00:00Z", -8],
        ],
        "PST8"
      )
    );
    const offset = zoneTable(dir);
    const hours = (iso: string) => (offset("Settled", at(iso)) ?? Number.NaN) / 3600;
    expect(hours("2020-01-01T00:00:00Z")).toBe(-8);
    expect(hours("2026-03-08T09:59:59Z")).toBe(-8);
    expect(hours("2026-03-08T10:00:00Z")).toBe(-7);
    expect(hours("2026-11-01T09:00:00Z")).toBe(-8);
    expect(hours("2040-01-01T00:00:00Z")).toBe(-8);
  });

  test("no answer past the list where the rules go on, or without a readable file", () => {
    writeFileSync(
      join(dir, "Ruled"),
      file([["2026-03-08T10:00:00Z", -7]], "PST8PDT,M3.2.0,M11.1.0")
    );
    writeFileSync(join(dir, "Broken"), "not a zone");
    writeFileSync(join(dir, "Cut"), file([["2026-03-08T10:00:00Z", -7]], "MST7").subarray(0, 90));
    const offset = zoneTable(dir);
    expect(offset("Ruled", at("2026-01-01T00:00:00Z"))).toBe(-8 * 3600);
    expect(offset("Ruled", at("2027-01-01T00:00:00Z"))).toBeNull();
    for (const zone of ["Broken", "Cut", "Missing", "../Ruled", ""]) {
      expect(offset(zone, at("2027-01-01T00:00:00Z")), zone).toBeNull();
    }
    expect(zoneTableRelease(dir)).toBeNull();
  });

  test("an unknown zone is refused, as Intl refuses it", () => {
    expect(() => zoneOffsetSec("Nowhere/Land", 0)).toThrow(RangeError);
  });
});

test("the reader of system files stays out of every browser script", () => {
  const entries = readdirSync(join(import.meta.dir, "..", "src", "client", "entries"))
    .map((f) => f.replace(/\.ts$/, ""))
    .filter((f) => clientScriptSrc(f as ClientScript) !== null) as ClientScript[];
  expect(entries).toContain("check-flight");
  expect(entries.filter((name) => clientScriptCode(name)?.includes("zoneinfo"))).toEqual([]);
});
