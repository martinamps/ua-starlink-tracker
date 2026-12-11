/**
 * The hangar replay's own address, /fleet/replay: the year it opens on, the
 * link preview's words and picture, and how its arrivals and plays are told
 * from the rest. Shapes, not values: the year moves with the clock.
 */
import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { SITES } from "../src/airlines/registry";
import { parseSharePicturePath, replayShareAnswer } from "../src/api/share-picture";
import {
  HANGAR_REPLAY_DATA_ID,
  type HangarReplayData,
  REPLAY_PATH,
  litThrough,
  playEnd,
  spanDays,
} from "../src/client/hangar-replay";
import { type ReplayYear, replayYear } from "../src/components/fleet/replay";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import { readViewLine } from "../src/server/view-count";
import { SHARE_CARD_HEIGHT, SHARE_CARD_WIDTH, drawHangarCard, waffleGrid } from "../src/share/card";
import { addFleet, addPlane, bodyOf, makeFreshDb, req } from "./helpers";

const replay = (from: string, to: string, days: Array<[string, number]>, undated = 0) => {
  const data: HangarReplayData = {
    from,
    to,
    days: days.map(([iso, n], i) => [
      spanDays(from, iso),
      Array.from({ length: n }, (_, k) => `N${i}${k}`).join(" "),
    ]),
    undated,
    imports: [],
  };
  return data;
};

describe("the year a replay link plays", () => {
  const days: Array<[string, number]> = [
    ["2025-03-14", 2],
    ["2025-12-03", 30],
    ["2026-01-01", 1],
    ["2026-06-01", 4],
    ["2026-12-07", 3],
  ];

  test("this year, from Jan 1 to today, in the bar's own counts", () => {
    const data = replay("2025-03-14", "2026-12-07", days, 3);
    const y = replayYear(data) as ReplayYear;
    expect(y.year).toBe(2026);
    expect(y.cue).toBe(spanDays("2025-03-14", "2026-01-01"));
    expect(y.end).toBe(spanDays("2025-03-14", "2026-12-07"));
    // Jan 1's frame holds Jan 1's listings; today's holds everyone.
    expect(y.atCue).toBe(33);
    expect(y.atEnd).toBe(40);
    expect(y.undated).toBe(3);
  });

  test("in January, the year just ended, read on Dec 31", () => {
    const data = replay("2025-03-14", "2027-01-09", [...days, ["2027-01-05", 6]], 2);
    const y = replayYear(data) as ReplayYear;
    expect(y.year).toBe(2026);
    expect(y.end).toBe(spanDays("2025-03-14", "2026-12-31"));
    expect(y.atEnd).toBe(40);
    // The undated light on today's frame, after the year's end.
    expect(y.undated).toBe(0);
  });

  test("a replay that starts inside the year opens on its first frame", () => {
    const y = replayYear(replay("2026-03-01", "2026-12-07", [["2026-03-01", 2]])) as ReplayYear;
    expect(y.cue).toBe(0);
    expect(y.atCue).toBe(2);
  });

  test("nothing to play in the year: none", () => {
    expect(replayYear(replay("2027-01-15", "2027-01-20", [["2027-01-15", 2]]))).toBeNull();
  });

  test("only the imports inside the year are its own", () => {
    const data = {
      ...replay("2025-03-14", "2026-12-07", days),
      imports: [
        [spanDays("2025-03-14", "2025-12-03"), 30],
        [spanDays("2025-03-14", "2026-06-01"), 4],
      ] as Array<[number, number]>,
    };
    expect((replayYear(data) as ReplayYear).imports).toEqual([
      [spanDays("2025-03-14", "2026-06-01"), 4],
    ]);
  });
});

describe("the preview's words", () => {
  const data = replay("2025-03-14", "2026-12-07", [
    ["2025-03-14", 2],
    ["2026-06-01", 4],
  ]);
  const y = replayYear(data) as ReplayYear;

  test("the year's two counts, dated, as listings", () => {
    const a = replayShareAnswer("United", data, y);
    expect(a.figure).toMatch(/^\d[\d,]* → \d[\d,]*$/);
    expect(a.context).toBe(`United, ${y.year}`);
    expect(a.caption).toMatch(/^Listed with Starlink, [A-Z][a-z]{2} \d{1,2}, \d{4} to today$/);
    expect(a.sentence).toMatch(/^United aircraft listed with Starlink: \d[\d,]* on Jan 1, 2026, /);
    expect(a.sentence).not.toMatch(/install/i);
  });

  test("an import inside the year is named as one, not as installs", () => {
    const a = replayShareAnswer("United", data, {
      ...y,
      imports: [[spanDays("2025-03-14", "2026-06-01"), 4]],
    });
    expect(a.sentence).toContain(
      "Not every listing is an install: a data import on Jun 1, 2026 added 4 aircraft at once, fitted earlier."
    );
  });

  test("the picture's address: one spelling, the year", () => {
    expect(parseSharePicturePath("/share/replay/2026.png")).toEqual({
      kind: "replay",
      id: "2026",
      date: null,
    });
    for (const bad of [
      "/share/replay/26.png",
      "/share/replay/20260.png",
      "/share/replay/2026.png/",
      "/share/replay/2026/2026-12-07.png",
      "/share/replay/../2026.png",
    ]) {
      expect(parseSharePicturePath(bad), bad).toBeNull();
    }
  });
});

describe("the picture", () => {
  test("a full-size hangar fits the squares' band at a readable size", () => {
    for (const n of [40, 1_642, 2_400]) {
      const g = waffleGrid(n, 1_072, 164);
      expect(g.cols * g.rows).toBeGreaterThanOrEqual(n);
      expect(g.rows * g.pitch - (g.pitch - g.size)).toBeLessThanOrEqual(164);
      expect(g.size).toBeGreaterThanOrEqual(n <= 1_642 ? 6 : 2);
    }
  });

  test("drawn at the share size", () => {
    const png = drawHangarCard({
      label: "United Starlink Tracker",
      domain: "unitedstarlinktracker.com",
      accent: "#0ea5e9",
      asOf: "2026-12-07",
      subject: "Hangar replay",
      context: "United, 2026",
      figure: "270 → 759",
      tone: "success",
      caption: "Listed with Starlink, Jan 1, 2026 to today",
      sentence: "",
      squares: { before: 270, during: 489, rest: 883 },
      legend: ["Listed by Jan 1, 2026", "Added later in 2026", "Rest of the fleet"],
    });
    const view = new DataView(png.buffer, png.byteOffset);
    expect(view.getUint32(16)).toBe(SHARE_CARD_WIDTH);
    expect(view.getUint32(20)).toBe(SHARE_CARD_HEIGHT);
  });
});

describe("the address on a site", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const host = SITES.united.canonicalHost;
  const spy = spyOn(metrics, "increment");
  afterEach(() => spy.mockClear());

  beforeAll(() => {
    db = makeFreshDb();
    db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
      new Date().toISOString()
    );
    const day = (back: number) =>
      new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    // Spread over the 400 days to today, so every clock has a year to play.
    for (let i = 0; i < 12; i++) {
      const t = `N1${String(i).padStart(4, "0")}`;
      addPlane(db, t, "Starlink");
      db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(
        day(400 - i * 33),
        t
      );
      addFleet(db, t, "confirmed", {
        aircraftType: "Boeing 737-924(ER)",
        verifiedWifi: "Starlink",
      });
    }
    addFleet(db, "N19999", "negative", {
      aircraftType: "Boeing 737-924(ER)",
      verifiedWifi: "Viasat",
    });
    addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-900" });
    addFleet(db, "N644AS", "confirmed", { airline: "AS", aircraftType: "737-900" });
    app = createApp(db);
  });
  afterAll(() => {
    spy.mockRestore();
    db.close();
  });

  const tag = (html: string, re: RegExp) => html.match(re)?.[1] ?? null;

  test("United's: the fleet page on the year's first frame, with its own preview", async () => {
    const { status, text } = await bodyOf(app, REPLAY_PATH, host);
    expect(status).toBe(200);
    const block = text.match(
      new RegExp(`<script type="application/json" id="${HANGAR_REPLAY_DATA_ID}">([^<]*)</script>`)
    );
    const data = JSON.parse(block?.[1] ?? "{}") as HangarReplayData;
    const y = replayYear(data) as ReplayYear;
    expect(y).not.toBeNull();
    expect(data.cue).toBe(y.cue);
    // Its own address for sharing and counting; out of the index, which has /fleet.
    expect(tag(text, /<link rel="canonical" href="([^"]+)"/)).toBe(`https://${host}${REPLAY_PATH}`);
    expect(tag(text, /<meta property="og:url" content="([^"]+)"/)).toBe(
      `https://${host}${REPLAY_PATH}`
    );
    expect(tag(text, /<meta name="robots" content="([^"]+)"/)).toBe("noindex, follow");
    const image = tag(text, /<meta property="og:image" content="([^"]+)"/);
    expect(image).toMatch(
      new RegExp(`^https://${host}/static/share/replay/${y.year}\\.png\\?d=\\d{4}-\\d{2}-\\d{2}$`)
    );
    expect(tag(text, /<meta name="twitter:image" content="([^"]+)"/)).toBe(image);
    const title = tag(text, /<meta property="og:title" content="([^"]+)"/) ?? "";
    expect(title).toContain(`${y.atCue} → ${y.atEnd}`);
    expect(title).toContain(String(y.year));
    expect(tag(text, /<meta property="og:description" content="([^"]+)"/)).toMatch(
      /^United aircraft listed with Starlink: \d[\d,]* on [A-Z][a-z]{2} \d{1,2}, \d{4}, /
    );
    // The replay's link on /fleet points here.
    const fleet = await bodyOf(app, "/fleet", host);
    expect(fleet.text).toContain(`href="${REPLAY_PATH}"`);
    expect(tag(fleet.text, /<link rel="canonical" href="([^"]+)"/)).toBe(`https://${host}/fleet`);
    expect(fleet.text).not.toContain("/static/share/replay/");
  });

  test("its picture: drawn once, then held; any other year moves to this one", async () => {
    const { text } = await bodyOf(app, REPLAY_PATH, host);
    const path = tag(text, /<meta property="og:image" content="https:\/\/[^/]+([^"?]+)/) ?? "";
    const r = await app.dispatch(req(path, host));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("image/png");
    const png = new Uint8Array(await r.arrayBuffer());
    const view = new DataView(png.buffer);
    expect(view.getUint32(16)).toBe(SHARE_CARD_WIDTH);
    expect(view.getUint32(20)).toBe(SHARE_CARD_HEIGHT);
    await app.dispatch(req(path, host));
    const other = await app.dispatch(req("/static/share/replay/1999.png", host));
    expect(other.status).toBe(302);
    expect(other.headers.get("location")).toBe(path);
    const outcomes = spy.mock.calls
      .filter(([n]) => n === COUNTERS.SHARE_PICTURE)
      .map(([, tags]) => tags as Record<string, string>);
    expect(outcomes.map((t) => t.kind)).toEqual(["replay", "replay", "replay"]);
    expect(outcomes.map((t) => t.outcome)).toEqual(["drawn", "cached", "moved"]);
  });

  test("a site with no replay: the address goes to its fleet page, the picture to its card", async () => {
    const alaska = SITES.alaska.canonicalHost;
    const page = await app.dispatch(req(REPLAY_PATH, alaska));
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(`https://${alaska}/fleet`);
    const picture = await app.dispatch(req("/static/share/replay/2026.png", alaska));
    expect(picture.status).toBe(302);
    expect(picture.headers.get("location")).not.toContain("/share/replay/");
  });

  test("a trailing slash: United's opens the replay, another site its fleet page", async () => {
    const slash = await app.dispatch(req(`${REPLAY_PATH}/?utm_source=x`, host));
    expect(slash.status).toBe(301);
    expect(slash.headers.get("location")).toBe(`https://${host}${REPLAY_PATH}?utm_source=x`);
    const alaska = SITES.alaska.canonicalHost;
    const other = await app.dispatch(req(`${REPLAY_PATH}/`, alaska));
    expect(other.status).toBe(302);
    expect(other.headers.get("location")).toBe(`https://${alaska}/fleet`);
  });

  test("a play from the link is its own word on the beacon", () => {
    expect(readViewLine("replay linked")).toEqual({
      counter: COUNTERS.HANGAR_REPLAY,
      tags: { action: "linked" },
    });
  });
});

describe("where Play ends, by the clock", () => {
  // Listings through 2026 and into January 2027, read at the year's turn and
  // through January: in January the address plays 2026 and Play stops on its
  // last day, on the count the preview states; outside January, on today's.
  const LISTED: Array<[string, number]> = [
    ["2025-11-02", 3],
    ["2026-03-01", 2],
    ["2026-06-01", 4],
    ["2026-12-31", 1],
    ["2027-01-01", 2],
  ];
  const host = SITES.united.canonicalHost;
  let db: Database;
  beforeAll(() => {
    db = makeFreshDb();
    db.query(
      "INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', '2027-01-01T00:00:00Z')"
    ).run();
    let n = 0;
    for (const [day, count] of LISTED) {
      for (let k = 0; k < count; k++) {
        const t = `N2${String(n++).padStart(3, "0")}U`;
        addPlane(db, t, "Starlink");
        db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(day, t);
        addFleet(db, t, "confirmed", {
          aircraftType: "Boeing 737-924(ER)",
          verifiedWifi: "Starlink",
        });
      }
    }
  });
  afterAll(() => {
    setSystemTime();
    db.close();
  });

  const at = async (clock: string) => {
    setSystemTime(new Date(clock));
    const { status, text } = await bodyOf(createApp(db), REPLAY_PATH, host);
    expect(status).toBe(200);
    const block = text.match(
      new RegExp(`<script type="application/json" id="${HANGAR_REPLAY_DATA_ID}">([^<]*)</script>`)
    );
    const data = JSON.parse(block?.[1] ?? "{}") as HangarReplayData;
    const y = replayYear(data) as ReplayYear;
    const title = text.match(/<meta property="og:title" content="([^"]+)"/)?.[1] ?? "";
    const dayAt = data.days.flatMap(([d, tails]) => tails.split(" ").map(() => d));
    return { data, y, title, text, endCount: litThrough(dayAt, playEnd(data)) };
  };

  for (const clock of ["2027-01-01T00:00:00Z", "2027-01-15T12:00:00Z", "2027-01-31T23:59:00Z"]) {
    test(`${clock}: the year just ended, Play stops on Dec 31's count`, async () => {
      const { data, y, title, text, endCount } = await at(clock);
      expect(y.year).toBe(2026);
      expect(data.stop).toBe(spanDays(data.from, "2026-12-31"));
      expect(playEnd(data)).toBe(y.end);
      // The bar's last count is the preview's: Jan 1's two come after it.
      expect(endCount).toBe(y.atEnd);
      expect(endCount).toBe(10);
      expect(title).toContain(`${y.atCue} → ${y.atEnd} in 2026`);
      expect(text).toContain("Play ends on Dec 31, 2026, the year&#x27;s last day");
    });
  }

  for (const [clock, year] of [
    ["2026-12-31T23:59:00Z", 2026],
    ["2027-02-01T00:00:00Z", 2027],
  ] as const) {
    test(`${clock}: this year, Play runs to today`, async () => {
      const { data, y, title, text, endCount } = await at(clock);
      expect(y.year).toBe(year);
      expect(data.stop).toBeUndefined();
      expect(playEnd(data)).toBe(spanDays(data.from, data.to));
      expect(endCount).toBe(y.atEnd);
      expect(title).toContain(`${y.atCue} → ${y.atEnd} in ${year}`);
      expect(text).not.toContain("Play ends on");
    });
  }

  test("a stop outside the span is no stop", () => {
    const data = replay("2026-03-01", "2027-01-15", [["2026-03-01", 2]]);
    const last = spanDays(data.from, data.to);
    for (const stop of [-1, 0, last, last + 3, 1.5]) {
      expect(playEnd({ ...data, stop }), String(stop)).toBe(last);
    }
    expect(playEnd({ ...data, stop: 30 })).toBe(30);
  });
});
