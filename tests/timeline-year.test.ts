/**
 * /timeline/{YYYY}: a year of the rollout, plane by plane. Its first frame is
 * the list saved on 1 January, never a read-back; its last is the home page's
 * count while the year runs, and the copy stored in the year's last minutes
 * once it is over, which a later listing never moves.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { parseSharePicturePath, sharePicturePath } from "../src/api/share-picture";
import {
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  REPLAY_PATH,
} from "../src/client/hangar-replay";
import {
  STAND,
  YEAR_DATA_ID,
  type YearViewData,
  heldBetween,
  nextMonthDay,
  noteOn,
  standsPath,
  yearFrame,
  yearLine,
} from "../src/client/year-view";
import { getMeta, setMeta } from "../src/database/database";
import { recordDayCounts } from "../src/database/day-counts";
import { getYearClose, recordYearClose, yearPlanes } from "../src/database/year-close";
import { createApp } from "../src/server/app";
import { DAY_CLOSE_WINDOW_SEC } from "../src/utils/day-counts";
import {
  type YearClose,
  type YearPlane,
  buildYearAccount,
  closesYear,
  dayAt,
  dayIndex,
  sum,
} from "../src/utils/year-account";
import {
  START,
  START_TAILS,
  YEAR,
  isRegional,
  listPlane,
  seedYear,
  yearRows,
} from "./fixtures/year";
import { bodyOf, jsonIsland, makeFreshDb, readableText } from "./helpers";
import { beforeUnitedAnswers } from "./target-fixture";

beforeUnitedAnswers();

const UA = SITES.united.canonicalHost;
const PATH = `/timeline/${YEAR}`;
const at = (iso: string) => Date.parse(iso);
const clock = (iso: string) => setSystemTime(new Date(iso));
afterEach(() => setSystemTime());
/** What a reader sees between the page's first heading and its footer. */
const words = (html: string) =>
  readableText(
    html
      .slice(html.indexOf("<h1"), html.lastIndexOf("<footer"))
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<[^>]+>/g, "")
  ).replace(/\s+/g, " ");

const planes = (): YearPlane[] =>
  yearRows().map(([tail, aircraft, day]) => ({
    tail,
    aircraft,
    regional: isRegional(aircraft),
    day,
  }));
const base = {
  year: YEAR,
  start: START,
  families: [
    { family: "B777", body: "widebody" as const, total: 21 },
    { family: "A320", body: "narrowbody" as const, total: 60 },
  ],
  fleet: 900,
  close: null,
  dayCounts: [],
};

describe("the year, from its planes", () => {
  const live = buildYearAccount({ ...base, planes: planes(), nowMs: at("2026-12-26T04:00:00Z") });

  test("1 January is the saved list, a plane relisted since included", () => {
    expect(START_TAILS.length).toBe(273);
    expect(new Set(START_TAILS).size).toBe(273);
    expect(live.start).toEqual({ regional: 272, mainline: 1 });
    expect(live.left).toBe(0);
  });

  test("the last frame holds every plane on the list, and the months add up to it", () => {
    expect(live.basis).toBe("live");
    expect(live.drawn).toBe(planes().length);
    expect(live.count).toBe(live.drawn);
    expect(sum(live.start) + live.months.reduce((n, m) => n + sum(m.added), 0)).toBe(live.drawn);
    expect(live.months.at(-1)).toMatchObject({ month: "2026-12", over: false, atEnd: live.end });
    expect(live.months.length).toBe(12);
  });

  test("the crossing, the busiest month and the firsts are read from the days", () => {
    expect(live.crossed).toBe(dayIndex(YEAR, "2026-11-17"));
    expect(live.busiest?.month).toBe("2026-08");
    expect(live.firsts.map((f) => [f.name, dayAt(YEAR, f.at)])).toEqual([
      ["737-900", "2026-02-16"],
      ["777-200", "2026-06-23"],
      ["737 MAX 9", "2026-08-07"],
    ]);
    expect(live.gaps).toEqual([
      { from: dayIndex(YEAR, "2026-10-27"), to: live.crossed as number, listed: 70 },
    ]);
  });

  test("a plane of January's list that left it is counted as gone, not drawn", () => {
    const without = planes().filter((p) => p.tail !== START_TAILS[5]);
    const a = buildYearAccount({ ...base, planes: without, nowMs: at("2026-12-26T04:00:00Z") });
    expect(a.left).toBe(1);
    expect(sum(a.start)).toBe(272);
  });

  test("a plane with no date lights last while the year runs, and is left out of a read-back", () => {
    const more = [...planes(), { tail: "N1ND", aircraft: "ERJ-175", regional: true, day: null }];
    const a = buildYearAccount({ ...base, planes: more, nowMs: at("2026-12-26T04:00:00Z") });
    expect(a.undated).toBe(1);
    expect(a.drawn).toBe(more.length);
    const b = buildYearAccount({ ...base, planes: more, nowMs: at("2027-01-02T04:00:00Z") });
    expect(b.basis).toBe("readback");
    expect(b.drawn).toBe(more.length - 1);
  });

  test("a type's planes never outnumber its fleet", () => {
    for (const t of live.types) expect(t.total).toBeGreaterThanOrEqual(t.planes.length);
  });
});

describe("the copy that closes the year", () => {
  const end = at("2027-01-01T00:00:00Z") / 1000;
  const copy = (recordedAt: number): YearClose => ({
    recordedAt,
    planes: planes(),
    families: base.families,
    fleet: 900,
  });

  test("stands only when written in the last minutes, with the day's own count", () => {
    const day = (equipped: number) => [{ day: "2026-12-31", equipped, recordedAt: end - 60 }];
    expect(closesYear(copy(end - 60), YEAR, [])).toBe(true);
    expect(closesYear(copy(end - 60), YEAR, day(planes().length))).toBe(true);
    expect(closesYear(copy(end - 60), YEAR, day(planes().length + 1))).toBe(false);
    expect(closesYear(copy(end - DAY_CLOSE_WINDOW_SEC - 1), YEAR, [])).toBe(false);
    expect(closesYear(copy(end), YEAR, [])).toBe(false);
    expect(closesYear(null, YEAR, [])).toBe(false);
  });

  test("is written in those minutes alone, and never across midnight", () => {
    const db = makeFreshDb();
    seedYear(db);
    expect(recordYearClose(db, () => at("2026-12-31T23:29:00Z"))).toEqual([]);
    const crossing = [at("2026-12-31T23:59:59Z"), at("2027-01-01T00:00:01Z")];
    expect(recordYearClose(db, () => crossing.shift() as number)).toEqual([]);
    expect(getYearClose(db, "UA", YEAR)).toBeNull();
    expect(recordYearClose(db, () => at("2026-12-31T23:55:00Z"))).toEqual(["UA"]);
    const stored = getYearClose(db, "UA", YEAR) as YearClose;
    expect(stored.planes).toEqual(yearPlanes(db, "UA"));
    expect(stored.fleet).toBe(900);
    const row = getMeta(db, `yearClose:${YEAR}`, "UA");
    expect(recordYearClose(db, () => at("2027-01-01T00:04:00Z"))).toEqual([]);
    expect(getMeta(db, `yearClose:${YEAR}`, "UA")).toBe(row);
    db.close();
  });

  test("a row that doesn't read as a copy is no copy", () => {
    const db = makeFreshDb();
    for (const raw of ["{", "{}", '{"recordedAt":1}']) {
      setMeta(db, `yearClose:${YEAR}`, raw, "UA");
      expect(getYearClose(db, "UA", YEAR)).toBeNull();
    }
    db.close();
  });
});

describe("the frames", () => {
  test("a block of stands is whole rows and the two ends", () => {
    const area = (d: string) =>
      [...d.matchAll(/h(\d+)v(\d+)/g)].reduce((n, m) => n + Number(m[1]) * Number(m[2]), 0) /
      (STAND * STAND);
    for (const [from, to] of [
      [0, 0],
      [0, 5],
      [3, 9],
      [3, 47],
      [0, 80],
      [39, 41],
      [7, 7],
    ] as const) {
      const d = standsPath(from, to, 8);
      expect(area(d), `${from}-${to}`).toBe(to - from);
      expect(d.split("M").length - 1).toBeLessThanOrEqual(3);
    }
  });

  const view: Pick<YearViewData, "types"> = {
    types: [
      { name: "E175", body: "regional", start: 2, tails: "A B C", at: [4] },
      { name: "777", body: "widebody", start: 0, tails: "D E", at: [4, 9] },
    ],
  };
  test("a day lights what was listed by it", () => {
    expect(yearFrame(view, 0)).toEqual({ lit: [2, 0], regional: 2, mainline: 0 });
    expect(yearFrame(view, 4)).toEqual({ lit: [3, 1], regional: 3, mainline: 1 });
    expect(yearFrame(view, 300)).toEqual({ lit: [3, 2], regional: 3, mainline: 2 });
  });

  test("the lines step on the days that listed a plane", () => {
    expect(yearLine(view.types, 10, 5)).toBe("M0 60H4V20H9V0H10");
  });

  test("a note past its day says so, and Play stands on each in turn", () => {
    const notes: YearViewData["notes"] = [
      [0, "a", 0],
      [5, "b", 1],
      [9, "c", 1],
    ];
    expect([0, 4, 5, 6, 9, 20].map((d) => noteOn(notes, d))).toEqual([
      "a",
      "a",
      "b",
      "Latest, b",
      "c",
      "Latest, c",
    ]);
    expect(heldBetween(notes, 4, 12)).toBe(5);
    expect(heldBetween(notes, 9, 12)).toBeNull();
    expect(nextMonthDay(YEAR, 0, 364)).toBe(31);
    expect(nextMonthDay(YEAR, 340, 359)).toBe(359);
  });
});

describe("the page", () => {
  const openAt = (iso: string, prepare?: (db: Database) => void) => {
    clock(iso);
    const db = makeFreshDb();
    seedYear(db);
    setMeta(db, "lastUpdated", iso, "UA");
    prepare?.(db);
    return { db, app: createApp(db) };
  };
  const data = (html: string) => jsonIsland<YearViewData>(html, YEAR_DATA_ID);

  test("while the year runs it states the home page's count", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const page = await bodyOf(app, PATH, UA);
    expect(page.status).toBe(200);
    const count = planes().length;
    expect((await bodyOf(app, "/", UA)).text).toContain(`${count} of 900`);
    expect(words(page.text)).toContain(`${count} of the 900 United planes in the rollout`);
    expect(yearFrame(data(page.text), 364).lit.reduce((n, x) => n + x, 0)).toBe(count);
    expect(yearFrame(data(page.text), 0)).toMatchObject({ regional: 272, mainline: 1 });
    expect(page.text).toContain(`/static/share/year/${YEAR}.png?d=2026-12-26`);
    db.close();
  });

  test("its total is the rollout's, never called United's fleet", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const page = (await bodyOf(app, PATH, UA)).text;
    const notes = data(page).notes.map(([, text]) => text);
    expect(notes.at(-1)).toContain(`${planes().length} of the 900 United planes in the rollout.`);
    expect(notes).toContain("Jun 23: the first widebody on our list, a 777-200.");
    for (const text of [words(page), ...notes]) expect(text).not.toMatch(/United's (900|fleet)/);
    expect(words(page)).toContain(
      "The ERJ-145s are not expected to get Starlink, so the count leaves them out."
    );
    expect(words(page)).toContain("A few count because the community spreadsheet lists them.");
    db.close();
  });

  test("the count carries the day it is of, though a quiet source holds the data's stamp", async () => {
    const { db, app } = openAt("2026-12-28T15:00:00Z", (d) => {
      listPlane(d, ["N897YR", "Boeing 737-824", "2026-12-27"]);
      setMeta(d, "lastUpdated", "2026-12-25T17:42:00Z", "UA");
    });
    const page = (await bodyOf(app, PATH, UA)).text;
    const n = planes().length + 1;
    expect(words(page)).toContain(`By Dec 28, 2026 it was on ${n}`);
    expect(words(page)).toContain(`${n} planes, Dec 28, 2026`);
    expect(page).toContain(`had ${n} by Dec 28, 2026`);
    expect(page).toContain(`/static/share/year/${YEAR}.png?d=2026-12-28`);
    expect(words(page)).not.toContain("Dec 25");
    db.close();
  });

  test("closed, it stands still whatever is listed or dropped after", async () => {
    const { db, app } = openAt("2026-12-31T23:56:00Z", (d) => {
      recordDayCounts(d);
      recordYearClose(d);
    });
    clock("2027-01-01T00:05:00Z");
    const before = (await bodyOf(app, PATH, UA)).text;
    for (let i = 0; i < 9; i++) listPlane(db, [`N${800 + i}YR`, "Boeing 737-824", "2027-01-12"]);
    listPlane(db, ["N899YR", "Boeing 737-824", "2026-12-30"]);
    db.query("DELETE FROM starlink_planes WHERE TailNumber = 'N101YR'").run();
    clock("2027-02-10T09:00:00Z");
    const after = (await bodyOf(createApp(db), PATH, UA)).text;
    // January's page is new on 1 February: its months' links are all that move.
    expect(words(after)).toBe(words(before));
    expect(data(after)).toEqual(data(before));
    expect(words(after)).toContain(`${planes().length} of the 900 United planes in the rollout`);
    expect(words(after)).toContain(`Our count stood at ${planes().length} on Dec 31, 2026`);
    expect(words(after)).not.toMatch(/missed|so far|is today/);
    db.close();
  });

  test("with no copy it is read back, and says so beside the stored count", async () => {
    const { db, app } = openAt("2026-12-31T23:56:00Z", (d) => void recordDayCounts(d));
    listPlane(db, ["N899YR", "Boeing 737-824", "2026-12-30"]);
    listPlane(db, ["N898YR", "Boeing 737-824", "2027-01-12"]);
    clock("2027-02-10T09:00:00Z");
    const text = words((await bodyOf(app, PATH, UA)).text);
    const n = planes().length;
    expect(text).toContain(
      `Our count stood at ${n} on Dec 31. The planes are drawn from today's list`
    );
    expect(text).toContain(`comes to ${n + 1}`);
    db.close();
  });

  test("no other year and no other site has one", async () => {
    const { db, app } = openAt("2027-02-10T09:00:00Z");
    for (const path of ["/timeline/2025", "/timeline/2027", "/timeline/20266", "/timeline/0000"]) {
      expect((await bodyOf(app, path, UA)).status, path).toBe(404);
    }
    for (const site of [SITES.airline, SITES.alaska, SITES.hawaiian]) {
      expect((await bodyOf(app, PATH, site.canonicalHost)).status, site.canonicalHost).toBe(404);
    }
    db.close();
  });

  test("linked from the timeline and its months, listed in the sitemap, never from the home page", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const link = `href="${PATH}"`;
    expect((await bodyOf(app, "/timeline", UA)).text).toContain(link);
    expect((await bodyOf(app, "/timeline/2026-11", UA)).text).toContain(link);
    expect((await bodyOf(app, "/", UA)).text).not.toContain(link);
    const sitemap = (await bodyOf(app, "/sitemap.xml", UA)).text;
    expect(sitemap).toContain(`<loc>https://${UA}${PATH}</loc>`);
    const other = (await bodyOf(app, "/sitemap.xml", SITES.alaska.canonicalHost)).text;
    expect(other).not.toContain(PATH);
    db.close();
  });

  test("the fleet replay's 1 January is the same saved list", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const replay = jsonIsland<HangarReplayData>(
      (await bodyOf(app, REPLAY_PATH, UA)).text,
      HANGAR_REPLAY_DATA_ID
    );
    const first = (at("2026-01-01T00:00:00Z") - at(`${replay.from}T00:00:00Z`)) / 86_400_000;
    const later = replay.days.filter(([d]) => d > first).flatMap(([, tails]) => tails.split(" "));
    expect(new Set(later).size).toBe(planes().length - START_TAILS.length);
    for (const tail of START_TAILS) expect(later).not.toContain(tail);
    db.close();
  });

  test("its share picture is drawn, and only for a year with a page", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const address = sharePicturePath("year", String(YEAR));
    expect(parseSharePicturePath(address)).toEqual({ kind: "year", id: String(YEAR), date: null });
    const get = (path: string) =>
      app.dispatch(new Request(`http://x${path}`, { headers: { Host: UA } }));
    const png = await get(`/static${address}`);
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    const bytes = new DataView(await png.arrayBuffer());
    expect([bytes.getUint32(16), bytes.getUint32(20)]).toEqual([1200, 630]);
    expect((await get("/static/share/year/2024.png")).status).toBe(302);
    db.close();
  });

  test("with no script the slider's figures are in the page as text", async () => {
    const { db, app } = openAt("2026-12-26T04:00:00Z");
    const text = words((await bodyOf(app, PATH, UA)).text);
    expect(text).toMatch(/January ?30 ?0 ?303.*December so far ?0 ?5 ?619/);
    expect(text).toContain("0 of 60");
    db.close();
  });
});
