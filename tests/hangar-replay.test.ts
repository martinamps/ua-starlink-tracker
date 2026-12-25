/**
 * The hangar's replay of the rollout: which day each square lights on, where
 * the page carries it, and the two words its play count sends.
 */
import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  AUTO_AGAIN_MS,
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  importBetween,
  importDateLines,
  importNote,
  litThrough,
  mayStartOnItsOwn,
  nextMonth,
  replayDate,
  spanDays,
} from "../src/client/hangar-replay";
import { hangarReplay, importClause } from "../src/components/fleet/replay";
import { COUNTERS, metrics, normalizeHangarReplayAction } from "../src/observability/metrics";
import { HANGAR_REPLAY_ACTIONS } from "../src/observability/view-words";
import { createApp } from "../src/server/app";
import { VIEW_TAP_PATH, readViewLine } from "../src/server/view-count";
import type { FleetFamily, FleetTail, WifiProvider } from "../src/types";
import { addFleet, addPlane, bodyOf, makeFreshDb, req } from "./helpers";

const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000;

const tail = (t: string, provider: WifiProvider): FleetTail => ({
  tail: t,
  type: "Boeing 737-924(ER)",
  family: "B737-900",
  provider,
  fleet: "mainline",
  verified_at: null,
});

const family = (tails: FleetTail[], outside = false): FleetFamily => ({
  family: "B737-900",
  body: "narrowbody",
  total: tails.length,
  starlink: tails.filter((t) => t.provider.startsWith("starlink")).length,
  tails,
  ...(outside ? { outsideProgramme: { label: "not in the programme" } } : {}),
});

describe("the days the squares light on", () => {
  const families = [
    family([
      tail("N1", "starlink"),
      tail("N2", "starlink_listed"),
      tail("N3", "viasat"),
      tail("N4", "starlink"),
      tail("N5", "starlink"),
      tail("N6", "starlink"),
    ]),
    family([tail("N9", "starlink")], true),
  ];
  const listed = new Map<string, number | null>([
    ["N1", at("2025-03-14")],
    ["N2", at("2025-03-14") + 3600],
    ["N3", at("2025-01-01")],
    ["N4", at("2025-12-03")],
    ["N5", null],
    ["N6", at("2027-01-01")],
    ["N9", at("2024-01-01")],
  ]);
  const now = at("2026-12-07") + 15 * 3600;
  const data = hangarReplay(families, listed, now) as HangarReplayData;

  test("from the first lit square's listing day to today", () => {
    expect(data.from).toBe("2025-03-14");
    expect(data.to).toBe("2026-12-07");
    expect(spanDays(data.from, data.to)).toBe(633);
  });

  test("each lit square on its listing day; undated and future ones on today's", () => {
    expect(data.days).toEqual([
      [0, "N1 N2"],
      [spanDays("2025-03-14", "2025-12-03"), "N4"],
      [633, "N5 N6"],
    ]);
    expect(data.undated).toBe(1);
  });

  test("a square that never lights, or sits outside the programme, is not in it", () => {
    const all = data.days.flatMap(([, t]) => t.split(" "));
    expect(all).not.toContain("N3");
    expect(all).not.toContain("N9");
    // Ends on the hangar's own lit count.
    expect(all).toHaveLength(5);
  });

  test("no replay without a span to play", () => {
    expect(hangarReplay(families, new Map(), now)).toBeNull();
    const today = new Map([...listed].map(([t]) => [t, now] as const));
    expect(hangarReplay(families, today, now)).toBeNull();
    expect(hangarReplay([family([tail("N1", "starlink")])], listed, now)).toBeNull();
  });

  test("the running count and the steps", () => {
    const days = [0, 0, 5, 9, 9, 9, 20];
    expect(litThrough(days, -1)).toBe(0);
    expect(litThrough(days, 0)).toBe(2);
    expect(litThrough(days, 8)).toBe(3);
    expect(litThrough(days, 9)).toBe(6);
    expect(litThrough(days, 100)).toBe(7);
    expect(nextMonth("2025-03-14", 0, 633)).toBe(spanDays("2025-03-14", "2025-04-01"));
    expect(nextMonth("2025-03-14", 18, 633)).toBe(spanDays("2025-03-14", "2025-05-01"));
    expect(nextMonth("2025-03-14", 620, 633)).toBe(spanDays("2025-03-14", "2026-12-01"));
    expect(nextMonth("2025-03-14", 628, 633)).toBe(633);
    expect(replayDate("2025-03-14", 0)).toBe("Mar 14, 2025");
    expect(replayDate("2025-03-14", spanDays("2025-03-14", "2025-12-03"))).toBe("Dec 3, 2025");
  });
});

test("an import's day on the date's line, longest first", () => {
  const lines = importDateLines("2025-03-14", spanDays("2025-03-14", "2026-05-31"));
  expect(lines).toEqual(["May 31, 2026 · data import", "May 31, 2026 · import", "May 31 · import"]);
  for (let i = 1; i < lines.length; i++) expect(lines[i].length).toBeLessThan(lines[i - 1].length);
});

describe("a data import's day", () => {
  const families = [
    family([
      tail("N1", "starlink"),
      tail("N2", "starlink"),
      tail("N3", "starlink"),
      tail("N4", "starlink"),
      tail("N5", "starlink"),
    ]),
  ];
  const listed = new Map<string, number | null>([
    ["N1", at("2025-03-14")],
    ["N2", at("2025-12-03")],
    ["N3", at("2025-12-03") + 7200],
    ["N4", at("2025-12-03")],
    ["N5", at("2026-02-01")],
  ]);
  const now = at("2026-12-07") + 15 * 3600;
  const imp = spanDays("2025-03-14", "2025-12-03");

  test("marked with how many of the replay's aircraft it listed", () => {
    const data = hangarReplay(families, listed, now, ["2025-12-03"]) as HangarReplayData;
    expect(data.imports).toEqual([[imp, 3]]);
    // Still played from the first listing to today, ending on every lit square.
    expect(data.days.flatMap(([, t]) => t.split(" "))).toHaveLength(5);
    expect(importClause(data)).toBe("a data import on Dec 3, 2025 added 3 aircraft at once");
  });

  test("a day the replay holds no aircraft for, or outside its span, is not marked", () => {
    const data = hangarReplay(families, listed, now, [
      "2024-06-01",
      "2025-12-04",
      "2026-12-07",
      "2027-01-01",
    ]) as HangarReplayData;
    expect(data.imports).toEqual([]);
    expect(importClause(data)).toBe("");
    expect((hangarReplay(families, listed, now) as HangarReplayData).imports).toEqual([]);
  });

  test("the bar's note: still to come before it, what it is on its day, nothing after", () => {
    const imports: HangarReplayData["imports"] = [[imp, 121]];
    expect(importNote("2025-03-14", imports, 0)).toBe(
      "121 more come in a data import on Dec 3, 2025"
    );
    expect(importNote("2025-03-14", imports, imp - 1)).toBe(
      "121 more come in a data import on Dec 3, 2025"
    );
    expect(importNote("2025-03-14", imports, imp)).toBe(
      "Data import: 121 listed at once, fitted earlier"
    );
    expect(importNote("2025-03-14", imports, imp + 1)).toBe("");
    expect(importNote("2025-03-14", [], 0)).toBe("");
  });

  test("Play stops on its day, never runs through it in one frame", () => {
    const imports: HangarReplayData["imports"] = [
      [10, 30],
      [40, 25],
    ];
    expect(importBetween(imports, 5, 9)).toBeNull();
    expect(importBetween(imports, 5, 10)).toBe(10);
    expect(importBetween(imports, 5, 60)).toBe(10);
    // Standing on it, Play moves on.
    expect(importBetween(imports, 10, 12)).toBeNull();
    expect(importBetween(imports, 10, 40)).toBe(40);
    expect(importBetween(imports, 40, 99)).toBeNull();
  });
});

describe("the page", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    db = makeFreshDb();
    for (const [t, day] of [
      ["N10001", "2025-03-14"],
      ["N10002", "2025-09-01"],
      ["N10003", "2026-06-01"],
    ] as const) {
      addPlane(db, t, "Starlink");
      db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(day, t);
      addFleet(db, t, "confirmed", {
        aircraftType: "Boeing 737-924(ER)",
        verifiedWifi: "Starlink",
      });
    }
    // A data import: 30 listed on one day, as /install-rate counts one.
    for (let i = 0; i < 30; i++) {
      const t = `N2${String(i).padStart(4, "0")}`;
      addPlane(db, t, "Starlink");
      db.query("UPDATE starlink_planes SET DateFound = '2025-12-03' WHERE TailNumber = ?").run(t);
      addFleet(db, t, "confirmed", {
        aircraftType: "Boeing 737-924(ER)",
        verifiedWifi: "Starlink",
      });
    }
    addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-900" });
    addFleet(db, "N644AS", "confirmed", { airline: "AS", aircraftType: "737-900" });
    app = createApp(db);
  });
  afterAll(() => db.close());

  test("United's /fleet carries the control hidden and its days", async () => {
    const { status, text } = await bodyOf(app, "/fleet", SITES.united.canonicalHost);
    expect(status).toBe(200);
    const block = text.match(
      new RegExp(`<script type="application/json" id="${HANGAR_REPLAY_DATA_ID}">([^<]*)</script>`)
    );
    expect(block).not.toBeNull();
    const data = JSON.parse(block?.[1] ?? "{}") as HangarReplayData;
    expect(data.from).toBe("2025-03-14");
    const tails = data.days.flatMap(([, t]) => t.split(" "));
    expect(tails).toHaveLength(33);
    expect(tails).toContain("N10001");
    // The import day is the one /install-rate draws as one, marked with its 30.
    expect(data.imports).toEqual([[spanDays("2025-03-14", "2025-12-03"), 30]]);
    expect(text).toContain("a data import on Dec 3, 2025 added 30 aircraft at once");
    expect(text).toContain('class="hangar-replay-mark"');
    // Shown only by the page's script: no button that does nothing without it.
    expect(text).toMatch(/<div class="js-replay [^"]*"[^>]* hidden=""/);
    expect(text).toMatch(/<p class="js-replay-note [^"]*" hidden=""/);
  });

  test("a site whose listing days were never backtested has none", async () => {
    for (const host of [SITES.alaska.canonicalHost, SITES.airline.canonicalHost]) {
      const { status, text } = await bodyOf(app, "/fleet", host);
      if (status !== 200) continue;
      expect(text).not.toContain(HANGAR_REPLAY_DATA_ID);
      expect(text).not.toContain("js-replay");
    }
  });
});

describe("the play count", () => {
  const BROWSER =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(makeFreshDb());
  });
  const spy = spyOn(metrics, "increment");
  afterEach(() => spy.mockClear());
  afterAll(() => spy.mockRestore());
  const counted = () =>
    spy.mock.calls.filter(([n]) => n === COUNTERS.HANGAR_REPLAY).map(([, tags]) => tags);
  const tap = (body: string, headers: Record<string, string> = {}) =>
    app.dispatch(
      req(VIEW_TAP_PATH, SITES.united.canonicalHost, {
        method: "POST",
        body,
        headers: { "sec-fetch-site": "same-origin", "user-agent": BROWSER, ...headers },
      })
    );

  test("two words, each fitting the beacon", () => {
    for (const action of HANGAR_REPLAY_ACTIONS) {
      expect(readViewLine(`replay ${action}`)).toEqual({
        counter: COUNTERS.HANGAR_REPLAY,
        tags: { action },
      });
      expect(`replay ${action}`.length).toBeLessThanOrEqual(16);
    }
    for (const bad of ["replay", "replay paused", "replay  started", "Replay started", "started"]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "Started", "constructor"]) {
      expect(normalizeHangarReplayAction(bad)).toBeNull();
    }
  });

  test("counted with the site's airline; not from our page, not counted", async () => {
    expect((await tap("replay started")).status).toBe(202);
    expect((await tap("replay finished")).status).toBe(202);
    expect(counted()).toEqual([
      { airline: "united", action: "started" },
      { airline: "united", action: "finished" },
    ]);
    spy.mockClear();
    // A replay that began on its own, and how it ended: words of their own.
    for (const word of ["auto", "autoend", "autostop"]) await tap(`replay ${word}`);
    expect(counted()).toEqual([
      { airline: "united", action: "auto" },
      { airline: "united", action: "autoend" },
      { airline: "united", action: "autostop" },
    ]);
    spy.mockClear();
    await tap("replay started", { "sec-fetch-site": "cross-site" });
    await tap("replay started", { "user-agent": "curl/8.5.0" });
    expect(counted()).toHaveLength(0);
  });
});

describe("the replay's start on its own", () => {
  const now = Date.parse("2026-12-16T15:40:00Z");
  const base = { reducedMotion: false, cue: null, lastPlayed: null, now };

  test("on /fleet, in a browser that never played it", () => {
    expect(mayStartOnItsOwn(base)).toBe(true);
  });

  test("never with reduced motion, or on the replay's own address", () => {
    expect(mayStartOnItsOwn({ ...base, reducedMotion: true })).toBe(false);
    expect(mayStartOnItsOwn({ ...base, cue: 0 })).toBe(false);
    expect(mayStartOnItsOwn({ ...base, cue: 300 })).toBe(false);
  });

  test("not again within AUTO_AGAIN_MS of a play in this browser", () => {
    expect(mayStartOnItsOwn({ ...base, lastPlayed: now - 1_000 })).toBe(false);
    expect(mayStartOnItsOwn({ ...base, lastPlayed: now - AUTO_AGAIN_MS + 1 })).toBe(false);
    expect(mayStartOnItsOwn({ ...base, lastPlayed: now - AUTO_AGAIN_MS })).toBe(true);
  });

  test("a stored time that is no time, or one ahead of the clock, holds nothing off", () => {
    expect(mayStartOnItsOwn({ ...base, lastPlayed: Number.NaN })).toBe(true);
    expect(mayStartOnItsOwn({ ...base, lastPlayed: now + 86_400_000 })).toBe(true);
  });
});
