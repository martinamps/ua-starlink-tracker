/**
 * A year that is over, told once: its own page, its months' pages, the monthly
 * bars of /install-rate and the hangar's replay all read the copy stored as it
 * closed (src/utils/closed-years.ts). Built on United's 2026 as it ended: 815
 * planes, and the twelve month ends below. Whatever is listed, counted or
 * dropped afterwards may move today's pages, never those.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  REPLAY_PATH,
  litThrough,
  spanDays,
} from "../src/client/hangar-replay";
import { settleCountedDates } from "../src/database/counted-dates";
import { migrate, setMeta } from "../src/database/database";
import { recordDayCounts } from "../src/database/day-counts";
import { createReaderFactory } from "../src/database/reader";
import { recordYearClose } from "../src/database/year-close";
import { createApp } from "../src/server/app";
import {
  type ClosedYear,
  countedDay,
  dailyAsClosed,
  missedClose,
  planesOfClosed,
} from "../src/utils/closed-years";
import { monthsFromDays } from "../src/utils/install-rate";
import { type YearPlane, buildYearAccount, sum } from "../src/utils/year-account";
import { START, START_TAILS, YEAR, listPlane } from "./fixtures/year";
import { bodyOf, jsonIsland, makeFreshDb, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const CLOSED = 815;
const MONTH_ENDS = [309, 333, 349, 365, 393, 435, 501, 557, 610, 666, 745, CLOSED];
const added = (m: number) => (MONTH_ENDS[m] as number) - (MONTH_ENDS[m - 1] ?? START_TAILS.length);
const day = (m: number, d: number) => new Date(Date.UTC(YEAR, m, d)).toISOString().slice(0, 10);
const tailOf = (m: number, i: number) => `N${(m + 1) * 100 + i}M`;

/** Listed in the year and not counted when it closed: the month, the plane. */
const LATE: Array<[day: string, tail: string]> = [
  ["2026-11-17", "N751LT"],
  ["2026-12-03", "N753LT"],
  ["2026-12-14", "N756LT"],
];
const LEFT = tailOf(10, 5);

afterEach(() => setSystemTime());

/** The year as it closed, then a new year's traffic on top of it. */
function closedYear(): Database {
  setSystemTime(new Date("2026-12-31T23:55:00Z"));
  const db = makeFreshDb();
  db.transaction(() => {
    for (const tail of START_TAILS) listPlane(db, [tail, "Boeing 737-824", "2025-10-01"]);
    for (let m = 0; m < 12; m++) {
      for (let i = 0; i < added(m); i++) {
        listPlane(db, [tailOf(m, i), "Boeing 737-824", day(m, 2 + (i % 26))]);
      }
    }
    for (const [listed, tail] of LATE) listPlane(db, [tail, "Boeing 737-824", listed]);
    uncount(
      db,
      LATE.map(([, tail]) => tail),
      "Viasat"
    );
  })();
  setMeta(db, "totalAircraftCount", 1639, "UA");
  setMeta(db, "lastUpdated", "2026-12-31T23:50:00Z", "UA");
  startRecord(db);
  settleCountedDates(db);
  recordDayCounts(db);
  recordYearClose(db);
  return db;
}

function uncount(db: Database, tails: string[], wifi: string): void {
  db.query(
    "UPDATE starlink_planes SET verified_wifi = ? WHERE TailNumber IN (SELECT value FROM json_each(?))"
  ).run(wifi, JSON.stringify(tails));
}

/** The record of counted planes begins on a database whose planes all have dates. */
function startRecord(db: Database): void {
  db.exec("DROP TABLE counted_planes; DELETE FROM meta WHERE key LIKE '%note_counted_planes'");
  migrate(db);
}

/** What 2027 brings: the three late planes counted under their old dates, as on
 * 1 January 2027; new planes; one of November's gone; one relisted. */
function newYear(db: Database): void {
  setSystemTime(new Date("2027-01-01T02:00:00Z"));
  uncount(
    db,
    LATE.map(([, tail]) => tail),
    "Starlink"
  );
  startRecord(db);
  setSystemTime(new Date("2027-01-15T23:00:00Z"));
  for (let i = 0; i < 12; i++) {
    listPlane(db, [`N${100 + i}NY`, "Boeing 737-824", `2027-01-${13 + (i % 3)}`]);
  }
  settleCountedDates(db);
  db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(LEFT);
  db.query("UPDATE starlink_planes SET DateFound = '2027-01-20' WHERE TailNumber = ?").run(
    tailOf(3, 2)
  );
  setSystemTime(new Date("2027-02-10T09:00:00Z"));
  setMeta(db, "lastUpdated", "2027-02-10T08:30:00Z", "UA");
  settleCountedDates(db);
  recordDayCounts(db);
  recordYearClose(db);
}

const words = (html: string) =>
  readableText(
    html
      .slice(html.indexOf("<h1"), html.lastIndexOf("<footer"))
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<[^>]+>/g, "")
  ).replace(/\s+/g, " ");

describe("2026, once it is over", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const pageOf = async (path: string) => {
    const res = await bodyOf(app, path, UA);
    expect(res.status, path).toBe(200);
    return res.text;
  };
  beforeEach(() => {
    db = closedYear();
    newYear(db);
    app = createApp(db);
  });
  afterEach(() => db.close());

  test("the year keeps its 815 planes and its twelve month ends", async () => {
    const reader = createReaderFactory(db)("UA");
    const account = buildYearAccount({
      year: YEAR,
      nowMs: Date.now(),
      start: START,
      planes: reader.getYearPlanes(),
      families: [],
      fleet: reader.getTotalCount(),
      close: reader.getYearClose(YEAR),
      dayCounts: reader.getDayCounts(),
    });
    expect(account.basis).toBe("closed");
    expect(account.count).toBe(CLOSED);
    expect(account.drawn).toBe(CLOSED);
    expect(sum(account.start)).toBe(START_TAILS.length);
    expect(account.months.map((m) => sum(m.atEnd))).toEqual(MONTH_ENDS);
    const page = words(await pageOf(`/timeline/${YEAR}`));
    expect(page).toContain(`${CLOSED} of the 1,639 United planes in the rollout`);
    expect(page).toContain("which can be weeks before or after the day its antenna went on");
  });

  test("the monthly bars add what the year's page adds", () => {
    const daily = createReaderFactory(db)("UA").getDailyInstalls();
    const bars = new Map(monthsFromDays(daily).map((m) => [m.month, m.installs]));
    for (let m = 0; m < 12; m++) {
      expect(bars.get(day(m, 1).slice(0, 7)), day(m, 1)).toBe(added(m));
    }
    // The late planes joined in January; April's, listed anew then, did not.
    expect(daily.find((d) => d.day === "2027-01-01")?.installs).toBe(LATE.length);
    expect(bars.get("2027-01")).toBe(12 + LATE.length);
    expect(daily.some((d) => d.day === "2027-01-20")).toBe(false);
  });

  test.each([
    [10, "2026-11", "November 2026", "October 2026"],
    [11, "2026-12", "December 2026", "November 2026"],
  ])("month %i's page says the year page's figures", async (m, month, name, before) => {
    const html = await pageOf(`/timeline/${month}`);
    const page = words(html);
    expect(page).toContain(
      `${added(m)} United aircraft we listed with Starlink in ${name} were counted when 2026 closed, against ${added(m - 1)} in ${before}.`
    );
    expect(page).toMatch(new RegExp(`listed by \\w+ \\d+\\s*${MONTH_ENDS[m]}\\b`));
    expect(html).toMatch(/<meta name="description" content="[^"…]+"/);
    expect(page).not.toContain("in our count today");
    expect(page).not.toContain("dated by the day it entered");
    const rows = html.match(/<tr id="/g) ?? [];
    expect(rows).toHaveLength(added(m));
    for (const [listed, tail] of LATE) {
      expect(html).not.toContain(`<tr id="${tail}"`);
      expect(page.includes(tail)).toBe(listed.startsWith(month));
    }
    expect(page).toContain("but not in our count when 2026 closed");
    expect(html.includes(`<tr id="${LEFT}"`)).toBe(m === 10);
    expect(page.includes(`1 of the ${added(m)} has left our count since`)).toBe(m === 10);
  });

  test.each([
    ["United's site", UA],
    ["the all-airlines site", SITES.airline.canonicalHost],
  ])("%s: the pace chart ends on the count, one plane fewer than its months", async (_, host) => {
    const count = CLOSED - 1 + LATE.length + 12;
    const note = "A finished year keeps the aircraft that have left our count since.";
    const pace = async () => (await bodyOf(createApp(db), "/install-rate", host)).text;
    const agrees = (html: string, n: number) => {
      expect(words(html)).toContain(`${n} of 1,639 United Airlines aircraft`);
      expect(words(html)).toContain(`${n} now`);
      expect(html).toContain(`${n} as of Feb 2027.`);
      // What the year page says of November stays, with or without the plane.
      expect(html).toContain(`Nov 2026 ${added(10)}, Dec 2026 ${added(11)}, Jan 2027 15,`);
    };
    const gone = await pace();
    agrees(gone, count);
    expect(words(gone)).toContain(note);
    // It comes back in February: counted again, and still in November.
    db.query("DELETE FROM united_fleet WHERE tail_number = ?").run(LEFT);
    listPlane(db, [LEFT, "Boeing 737-824", "2027-02-10"]);
    const back = await pace();
    agrees(back, count + 1);
    expect(words(back)).not.toContain(note);
  });

  test("January takes the late planes in, and names them", async () => {
    const html = await pageOf("/timeline/2027-01");
    const page = words(html);
    // Twelve new ones and the late three. One of April's, listed anew in
    // January, is in April's figures already.
    expect(page).toContain("15 United aircraft we listed with Starlink in January 2027");
    expect(html).not.toContain(`<tr id="${tailOf(3, 2)}"`);
    expect(page).toMatch(/listed by January 31\s*829\b/);
    expect(page).toContain("against 70 in December 2026");
    expect(page).toContain("after more than three days, it is dated by the day it entered");
    expect(page).toContain(
      "N751LT, N753LT and N756LT were listed before 2026 closed but not in our count then, so they are dated January 1 here."
    );
  });

  test("the replay stands at the year's count on its last day, less what left since", async () => {
    const data = jsonIsland<HangarReplayData>(await pageOf("/fleet"), HANGAR_REPLAY_DATA_ID);
    const days = data.days.flatMap(([d, tails]) => tails.split(" ").map(() => d));
    const on = (iso: string) => litThrough(days, spanDays(data.from, iso));
    expect(on("2026-12-31")).toBe(CLOSED - 1);
    expect(on("2027-01-01")).toBe(CLOSED - 1 + LATE.length);
  });

  test("a link to 2027's replay opens on 2026's last day, before January 1's planes", async () => {
    const html = await pageOf(REPLAY_PATH);
    const data = jsonIsland<HangarReplayData>(html, HANGAR_REPLAY_DATA_ID);
    expect(data.cue).toBe(spanDays(data.from, "2026-12-31"));
    const today = CLOSED - 1 + LATE.length + 12;
    expect(html).toContain(`${CLOSED - 1} → ${today} in 2027`);
    expect(html).toContain(`${CLOSED - 1} on Dec 31, 2026, ${today} today, Feb 10, 2027.`);
  });

  test("in January the link still tells 2026 from its saved list", async () => {
    setSystemTime(new Date("2027-01-31T12:00:00Z"));
    const html = await bodyOf(createApp(db), REPLAY_PATH, UA);
    expect(html.text).toContain(`${START_TAILS.length} → ${CLOSED - 1} in 2026`);
    expect(html.text).toContain(`${START_TAILS.length} on Jan 1, 2026,`);
    // One of the 815 has left since, and isn't drawn: the preview says so.
    expect(html.text).toMatch(
      /<meta name="description" content="[^"…]+ Only planes still counted are shown, each from the day we listed it\."/
    );
  });

  test("a late plane's own page keeps its stored date and says it missed the close", async () => {
    const page = words(await pageOf("/fleet/N751LT"));
    expect(page).toContain(
      "Nov 17, 2026, from the community fleet sheet; not in our count when 2026 closed"
    );
    expect(words(await pageOf(`/fleet/${tailOf(10, 6)}`))).not.toContain("when 2026 closed");
    const csv = await bodyOf(app, "/data/starlink-tails.csv", UA);
    expect(csv.text).toMatch(/N751LT,.*2026-11-17/);
  });
});

test("a plane that joins the count after the close is named by the month it was listed in", async () => {
  const db = closedYear();
  const joins = (at: string, ...tails: string[]) => {
    setSystemTime(new Date(at));
    uncount(db, tails, "Starlink");
    settleCountedDates(db);
  };
  const pageOf = async (month: string) =>
    (await bodyOf(createApp(db), `/timeline/${month}`, UA)).text;
  const dated = (tail: string) =>
    db.query("SELECT DateFound AS day FROM starlink_planes WHERE TailNumber = ?").get(tail);
  // Dated by the day each joined, which is no day of the month it was listed in.
  joins("2027-01-01T23:45:00Z", "N756LT");
  joins("2027-01-20T12:00:00Z", "N751LT");
  expect([dated("N756LT"), dated("N751LT")]).toEqual([
    { day: "2027-01-01" },
    { day: "2027-01-20" },
  ]);
  setSystemTime(new Date("2027-02-10T09:00:00Z"));
  setMeta(db, "lastUpdated", "2027-02-10T08:30:00Z", "UA");

  const december = words(await pageOf("2026-12"));
  // N753LT is listed in December too, and still isn't counted.
  expect(december).toContain(
    "Not in the figures: N756LT, listed in December 2026 but not in our count when 2026 closed."
  );
  expect(december).toContain(
    `${added(11)} United aircraft we listed with Starlink in December 2026 were counted`
  );
  expect(december).toMatch(new RegExp(`listed by December 31\\s*${CLOSED}\\b`));
  expect(words(await pageOf("2026-11"))).toContain(
    "Not in the figures: N751LT, listed in November"
  );

  // January has both, once each, and says whose listing is older than its date.
  const january = await pageOf("2027-01");
  expect(words(january)).toContain(
    "N756LT was listed before 2026 closed but not in our count then, so it is dated January 1 here."
  );
  expect(january.match(/<tr id="[^"]+"/g)?.sort()).toEqual(['<tr id="N751LT"', '<tr id="N756LT"']);
  db.close();
});

test("a month read on a listing that one plane stands on says so in the singular", async () => {
  const db = closedYear();
  newYear(db);
  const one = tailOf(10, 7);
  db.query("UPDATE starlink_planes SET verified_wifi = NULL WHERE TailNumber = ?").run(one);
  db.query(
    "UPDATE united_fleet SET verified_wifi = NULL, starlink_status = 'unknown' WHERE tail_number = ?"
  ).run(one);
  const page = words((await bodyOf(createApp(db), "/timeline/2026-11", UA)).text);
  expect(page).toContain("the other 1 is counted on its listing and marked below");
  db.close();
});

test("with no copy of the year, the month pages read today's list as its page does", async () => {
  const db = closedYear();
  db.query("DELETE FROM meta WHERE key LIKE '%yearClose%'").run();
  newYear(db);
  const page = words((await bodyOf(createApp(db), "/timeline/2026-11", UA)).text);
  expect(page).toContain(
    "79 United aircraft we listed with Starlink in November 2026 are in our count today"
  );
  db.close();
});

describe("years that closed one after another", () => {
  const plane = (tail: string, d: string | null): YearPlane => ({
    tail,
    aircraft: null,
    regional: false,
    day: d,
  });
  const close = (year: number, planes: YearPlane[]): ClosedYear => ({
    year,
    planes,
    days: new Map(planes.map((p) => [p.tail, p.day])),
  });
  const a = plane("A", "2026-05-01");
  const late = plane("B", "2026-06-01");
  const later = plane("C", "2026-07-01");
  const closed = [close(2026, [a]), close(2027, [a, late, plane("D", "2027-03-01")])];

  test("a plane counts from the first of January after the last close it missed", () => {
    expect(missedClose(a, closed)).toBeNull();
    expect(countedDay(a, closed)).toBe("2026-05-01");
    expect(countedDay(late, closed)).toBe("2027-01-01");
    expect(countedDay(later, closed)).toBe("2028-01-01");
    expect(countedDay(plane("E", null), closed)).toBeNull();
    expect(planesOfClosed(closed, 1).map((p) => [p.tail, p.day])).toEqual([
      ["B", "2027-01-01"],
      ["D", "2027-03-01"],
    ]);
  });

  test("a plane a copy holds stays on its day there, whatever comes after", () => {
    // A had left by 2027's close. B is in 2027's copy, and both are listed anew since.
    const copies = [close(2026, [a]), close(2027, [late])];
    const again = [plane("A", "2028-03-03"), plane("B", "2028-03-03")];
    expect(countedDay(a, copies)).toBe("2026-05-01");
    expect(again.map((p) => countedDay(p, copies))).toEqual(["2026-05-01", "2027-01-01"]);
    const told = [
      { day: "2026-05-01", installs: 1 },
      { day: "2027-01-01", installs: 1 },
    ];
    for (const today of [[], [a], again]) expect(dailyAsClosed(today, copies)).toEqual(told);
  });

  test("every plane is in the daily series once", () => {
    const today = [a, late, later, plane("D", "2027-03-01"), plane("F", "2028-02-02")];
    const daily = today.map((p) => ({ day: p.day as string, installs: 1 }));
    expect(dailyAsClosed(today, closed)).toEqual([
      { day: "2026-05-01", installs: 1 },
      { day: "2027-01-01", installs: 1 },
      { day: "2027-03-01", installs: 1 },
      { day: "2028-01-01", installs: 1 },
      { day: "2028-02-02", installs: 1 },
    ]);
    expect(dailyAsClosed(today, [])).toEqual(daily);
  });
});
