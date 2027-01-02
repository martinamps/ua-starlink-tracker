/**
 * /timeline/{YYYY-MM}: a finished month of an airline's rollout, from the
 * install log's stored rows. Only finished months from FIRST_ACCOUNT_MONTH
 * answer; a month too thin to say anything answers noindexed and unlinked;
 * the page rides /timeline's route tag. The firsts never call a kind "new"
 * that an earlier listing already holds under another spelling.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { aircraftVariantName } from "../src/airlines/aircraft-families";
import { SITES } from "../src/airlines/registry";
import type { RolloutTargetDef } from "../src/airlines/targets";
import { getDailyInstalls, getInstallsBetween } from "../src/database/database";
import { createApp } from "../src/server/app";
import type { RecentInstall } from "../src/types";
import { computeInstallRate } from "../src/utils/install-rate";
import {
  FIRST_ACCOUNT_MONTH,
  MIN_ACCOUNT_LISTINGS,
  addMonths,
  computeMonthAccount,
  finishedMonths,
  isFinishedMonth,
  lastDayOf,
  monthFirsts,
} from "../src/utils/month-account";
import { addFleet, bodyOf, makeFreshDb, readableText } from "./helpers";
import { beforeUnitedAnswers } from "./target-fixture";

beforeUnitedAnswers();

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const MONTH = FIRST_ACCOUNT_MONTH;

describe("which months have an account", () => {
  test("finished months from the first, never the one in progress", () => {
    const now = Date.parse("2027-02-10T00:00:00Z");
    expect(finishedMonths(now)).toEqual(["2026-11", "2026-12", "2027-01"]);
    expect(finishedMonths(Date.parse("2026-11-30T23:59:59Z"))).toEqual([]);
    expect(finishedMonths(Date.parse("2026-12-01T00:00:00Z"))).toEqual(["2026-11"]);
    expect(isFinishedMonth("2026-10", now)).toBe(false);
    expect(isFinishedMonth("2027-02", now)).toBe(false);
    expect(isFinishedMonth("2026-13", now)).toBe(false);
    expect(isFinishedMonth("2026-1", now)).toBe(false);
  });

  test("month arithmetic", () => {
    expect(lastDayOf("2026-11")).toBe("2026-11-30");
    expect(lastDayOf("2028-02")).toBe("2028-02-29");
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
  });
});

describe("firsts", () => {
  test("a variant is named only where the string names it", () => {
    expect(aircraftVariantName("Boeing 777-300ER")).toBe("777-300ER");
    expect(aircraftVariantName("Boeing 777-322(ER)")).toBe("777-300ER");
    expect(aircraftVariantName("Boeing 777-224(ER)")).toBe("777-200");
    expect(aircraftVariantName("Boeing 787-8 Dreamliner")).toBe("787-8");
    expect(aircraftVariantName("Boeing 787")).toBeNull();
    expect(aircraftVariantName("Airbus A321XLR")).toBeNull();
    expect(aircraftVariantName("Boeing 777F")).toBeNull();
  });

  const plane = (TailNumber: string, Aircraft: string | null, DateFound: string | null) => ({
    TailNumber,
    Aircraft,
    DateFound,
  });

  test("a family or a named variant whose first listing is in the month", () => {
    const planes = [
      plane("N37018", "Boeing 777-224(ER)", "2026-06-23"),
      plane("N24542", "Airbus A321-271NX", "2026-03-05"),
      plane("N28912", "Boeing 787-8 Dreamliner", "2026-09-17"),
      plane("N2747U", "Boeing 777-300ER", "2026-11-04"),
      plane("N2748U", "Boeing 777-300ER", "2026-11-20"),
      // Another spelling of a kind already listed: no first.
      plane("N64324", "Airbus A321XLR", "2026-11-09"),
      plane("N29907", "Boeing 787-8 Dreamliner", "2026-11-17"),
      plane("N12345", "Boeing 787", "2026-11-18"),
      plane("N66001", "Boeing 767-322(ER)", "2026-11-25"),
      plane("N99999", null, "2026-11-02"),
      plane("N88888", "Boeing 767-300", "unknown"),
      // Listed after the month: never a first of it.
      plane("N76001", "Boeing 757-224", "2026-12-01"),
    ];
    const firsts = monthFirsts(planes, "2026-11-01", "2026-11-30");
    expect(firsts).toEqual([
      { name: "777-300ER", tail: "N2747U", day: "2026-11-04", count: 2 },
      { name: "767", tail: "N66001", day: "2026-11-25", count: 1 },
    ]);
  });

  test("a family first is not named again as its variant", () => {
    const firsts = monthFirsts(
      [plane("N1", "Boeing 787-9", "2026-11-03"), plane("N2", "Boeing 787-9", "2026-11-04")],
      "2026-11-01",
      "2026-11-30"
    );
    expect(firsts.map((f) => f.name)).toEqual(["787"]);
  });
});

describe("the month's account", () => {
  const TARGETS: RolloutTargetDef[] = [
    {
      label: "More than 880 aircraft equipped",
      deadline: "2026-12-31",
      count: 880,
      statedOn: "2026-10-03",
      source: { title: "t", url: "https://example.com" },
    },
    {
      label: "Entire fleet equipped",
      deadline: "2027-12-31",
      fractionOfTracked: 1,
      statedOn: "2026-04-21",
      source: { title: "t", url: "https://example.com" },
    },
  ];
  const row = (tail: string, day: string, aircraft: string, tier: "verified" | "listed") =>
    ({
      airline: "UA",
      TailNumber: tail,
      Aircraft: aircraft,
      OperatedBy: "United Airlines",
      DateFound: day,
      tier,
    }) as RecentInstall;

  // 600 on the list before November, two a day, 30 listed in it: 22 on one day.
  const before = Array.from({ length: 600 }, (_, i) => ({
    TailNumber: `N${1000 + i}`,
    Aircraft: "Boeing 737-824",
    DateFound: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 2) * 86_400_000)
      .toISOString()
      .slice(0, 10),
  }));
  const october = before.filter((p) => p.DateFound.startsWith("2026-10")).length;
  const nov = [
    ...Array.from({ length: 22 }, (_, i) =>
      row(`N${3000 + i}`, "2026-11-17", "Boeing 737 MAX 9", "verified")
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      row(`N${4000 + i}`, `2026-11-${String(2 + i).padStart(2, "0")}`, "Boeing 737-824", "listed")
    ),
    row("N2747U", "2026-11-04", "Boeing 777-300ER", "verified"),
    row("N94750", "2026-11-28", "", "listed"),
  ];
  const dailyOf = (rows: Array<{ DateFound: string }>) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.DateFound, (m.get(r.DateFound) ?? 0) + 1);
    return [...m.entries()]
      .map(([day, installs]) => ({ day, installs }))
      .sort((a, b) => a.day.localeCompare(b.day));
  };
  const account = computeMonthAccount({
    month: "2026-11",
    listings: nov,
    planes: [...before, ...nov],
    daily: dailyOf([...before, ...nov]),
    targets: TARGETS,
    rosterTotal: 1639,
    firstFlights: [
      ...["N3000", "N3001", "N3002"].map((t) => ({
        tail_number: t,
        airline: "UA",
        flight_number: "UA1",
        origin: "EWR",
        destination: "SFO",
        departed_at: 1,
        recorded_at: 1,
      })),
      {
        tail_number: "N2747U",
        airline: "UA",
        flight_number: "UA872",
        origin: "TPE",
        destination: "SFO",
        departed_at: 1,
        recorded_at: 1,
      },
      {
        tail_number: "N9OTHER",
        airline: "UA",
        flight_number: "UA2",
        origin: "DEN",
        destination: "SFO",
        departed_at: 1,
        recorded_at: 1,
      },
    ],
    milestones: [
      {
        date: "2026-11-12",
        title: "Half",
        fact: "More than half.",
        source: { label: "U", url: "https://example.com", published: "2026-11-12" },
      },
      {
        date: "2026-10-20",
        title: "640",
        fact: "640.",
        source: { label: "U", url: "https://example.com", published: "2026-10-20" },
      },
    ],
  });

  test("counts are the month's rows, the list before it and at its end", () => {
    expect(account.listings).toHaveLength(30);
    expect(account.verified).toBe(23);
    expect(account.onListAtStart).toBe(600);
    expect(account.onListAtEnd).toBe(630);
    expect(account.untyped).toBe(1);
    expect(october).toBeGreaterThan(0);
    expect(account.previous).toEqual({ month: "2026-10", listed: october });
    expect(account.indexable).toBe(true);
  });

  test("types, biggest first, with the family's list at the month's end", () => {
    expect(account.byType).toEqual([
      { name: "737 MAX 9", listed: 22, onListAtEnd: 22 },
      { name: "737-800", listed: 6, onListAtEnd: 606 },
      { name: "777", listed: 1, onListAtEnd: 1 },
    ]);
    expect(account.firsts.map((f) => f.name)).toEqual(["777", "737 MAX 9"]);
  });

  test("a day of one batch of listings is named", () => {
    expect(account.batchDays).toEqual([{ day: "2026-11-17", installs: 22 }]);
  });

  test("a batch no bigger than a month before it is a late listing, as /install-rate counts it", () => {
    const daily = dailyOf([...before, ...nov]);
    const stats = computeInstallRate({
      daily,
      equipped: 630,
      total: 1639,
      targets: [],
      nowMs: Date.UTC(2026, 11, 3),
    });
    expect(account.lateDays).toEqual([{ day: "2026-11-17", installs: 22 }]);
    expect(stats.lateDays).toEqual(account.lateDays);
    expect(stats.excludedDays).toEqual([]);
  });

  test("an import far bigger than the months before it stays left out", () => {
    const early = Array.from({ length: 30 }, (_, i) => ({
      DateFound: new Date(Date.UTC(2026, 7, 1) + i * 86_400_000).toISOString().slice(0, 10),
    }));
    const batch = Array.from({ length: 121 }, () => ({ DateFound: "2026-11-17" }));
    const imported = computeMonthAccount({
      month: "2026-11",
      listings: [],
      planes: [],
      daily: dailyOf([...early, ...batch]),
      targets: [],
      rosterTotal: 1639,
      firstFlights: [],
      milestones: [],
    });
    expect(imported.batchDays).toEqual([{ day: "2026-11-17", installs: 121 }]);
    expect(imported.lateDays).toEqual([]);
  });

  test("pace: what each target needed a month from the month's first day", () => {
    const [count, fleet] = account.pace;
    expect(count.targetCount).toBe(880);
    expect(count.derived).toBe(false);
    expect(count.monthsLeft).toBe(2);
    expect(count.neededPerMonth).toBe(140);
    expect(count.remainingAtEnd).toBe(250);
    expect(fleet.derived).toBe(true);
    expect(fleet.targetCount).toBe(1639);
    expect(fleet.monthsLeft).toBe(14);
    expect(fleet.neededPerMonth).toBe(Math.ceil((1639 - 600) / 14));
  });

  test("first flights of the month's planes only, airports with one summed", () => {
    expect(account.firstFlightsKnown).toBe(4);
    expect(account.firstFlightAirports).toEqual([{ code: "EWR", count: 3 }]);
    expect(account.firstFlightOther).toBe(1);
  });

  test("the airline's own words from the month only", () => {
    expect(account.milestones.map((m) => m.date)).toEqual(["2026-11-12"]);
  });

  test("a month under the floor is not worth indexing", () => {
    const thin = computeMonthAccount({
      month: "2026-11",
      listings: nov.slice(0, MIN_ACCOUNT_LISTINGS - 1),
      planes: before,
      daily: dailyOf(before),
      targets: [],
      rosterTotal: 1639,
      firstFlights: [],
      milestones: [],
    });
    expect(thin.indexable).toBe(false);
  });
});

describe("the page", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  function list(tail: string, found: string, aircraft: string, gid: string | null = "4") {
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
       VALUES (?, 'Starlink', ?, '', ?, ?, 'United Airlines', 'mainline', 'Starlink', 1, 'UA')`
    ).run(aircraft, gid, found, tail);
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", aircraftType: aircraft });
  }

  beforeAll(() => {
    db = makeFreshDb();
    for (let i = 0; i < 40; i++)
      list(`N${100 + i}OC`, `2026-10-${String(1 + (i % 28)).padStart(2, "0")}`, "Boeing 737-824");
    for (let i = 0; i < 12; i++)
      list(`N${200 + i}NV`, `2026-11-${String(3 + i).padStart(2, "0")}`, "Boeing 737 MAX 9");
    list("N2747U", "2026-11-04", "Boeing 777-300ER");
    // A seed row dated in the month is no listing of ours.
    list("N9SEED", "2026-11-20", "Boeing 737 MAX 9", "ua_seed");
    // A month with too little to say.
    for (let i = 0; i < 3; i++)
      list(`N${300 + i}DC`, `2026-12-${String(2 + i).padStart(2, "0")}`, "Boeing 737-824");
    app = createApp(db);
  });

  afterEach(() => setSystemTime());

  test("the reader's rows are the daily series' rows", () => {
    const rows = getInstallsBetween(db, "UA", "2026-11-01", "2026-11-30");
    const daily = getDailyInstalls(db, "UA").filter((d) => d.day.startsWith("2026-11"));
    expect(rows).toHaveLength(13);
    expect(daily.reduce((n, d) => n + d.installs, 0)).toBe(rows.length);
    expect(rows.map((r) => r.TailNumber)).not.toContain("N9SEED");
    expect(rows[0].DateFound <= rows[rows.length - 1].DateFound).toBe(true);
  });

  test("a finished month answers with every plane, its firsts and its targets", async () => {
    const res = await bodyOf(app, `/timeline/${MONTH}`, UA);
    expect(res.status).toBe(200);
    const page = readableText(res.text).replace(/<!-- -->/g, "");
    expect(page).toContain("United Starlink rollout: November 2026");
    expect(page).toContain(
      "13 United aircraft we listed with Starlink in November 2026 are in our count today, against 40 in October 2026. Each is dated by the day we listed it."
    );
    for (let i = 0; i < 12; i++) expect(page).toContain(`N${200 + i}NV`);
    expect(page).not.toContain("N9SEED");
    // The 777 family is new to this list, so it is named, not its variant.
    expect(page).toContain("The first United 777 on our list");
    expect(page).toContain("The first United 737 MAX 9 on our list");
    expect(page).toContain("More than 880 aircraft equipped");
    expect(res.text).not.toContain('name="robots" content="noindex');
    expect(res.text).not.toMatch(/<meta name="keywords"/);
  });

  /**
   * December 2026's page as `served` answers it at the clock's reading.
   * `over`: that month has ended by that clock.
   */
  async function decemberAt(served: ReturnType<typeof createApp>, over: boolean) {
    const res = await bodyOf(served, "/timeline/2026-12", UA);
    if (!over) {
      expect(res.status).toBe(404);
      return;
    }
    expect(res.status).toBe(200);
    const page = readableText(res.text).replace(/<!-- -->/g, "");
    // This database stored no day's count: a read-back, said as one.
    expect(page).toMatch(
      /We stored no count for Dec 31, 2026; read back from today's list by listing date, it comes to [\d,]+, [\d,]+ short of United's more than 880\./
    );
    expect(page).not.toMatch(/stood at/i);
    expect(page).not.toMatch(/a month for 1 month/);
  }

  // The clock is read once and held there. Left running, a start in
  // December's last second could ask for the page on one side of midnight
  // and read whether the month was over on the other.
  test("the month a target fell due in answers with its result, once that month is over", async () => {
    const now = Date.now();
    setSystemTime(new Date(now));
    await decemberAt(app, isFinishedMonth("2026-12", now));
  });

  // Both sides of that month's turn on any day the suite runs, a millisecond
  // apart: what is over is given here, never worked out from the clock. Each
  // asks an app of its own, so none answers from what another kept at its clock.
  test.each([
    ["2026-12-31T23:59:59.999Z", "in progress, so 404", false],
    ["2027-01-01T00:00:00.000Z", "over, so its result", true],
  ])("December 2026 asked at %s: %s", async (clock, _said, over) => {
    setSystemTime(new Date(clock));
    await decemberAt(createApp(db), over);
  });

  test("the headline strings name their basis and state no month-end total", async () => {
    // The title and snippet travel without the page: "added" or a bare sum by
    // listing date reads as the month's gain and the count on its last day,
    // which no stored row gives.
    const res = await bodyOf(app, `/timeline/${MONTH}`, UA);
    const meta = (attr: string) =>
      res.text.match(new RegExp(`<meta (?:name|property)="${attr}" content="([^"]*)"`))?.[1];
    const title = res.text.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
    expect(title).toBe("United Starlink, November 2026: 13 Listed and Counted");
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).not.toMatch(/\badded\b/i);
    const lead =
      "13 United aircraft we listed with Starlink in November 2026 are in our count today, against 40 in October 2026. Each is dated by the day we listed it.";
    expect(meta("description")).toBe(lead);
    expect(meta("og:description")).toBe(lead);
    for (const s of [title, lead]) {
      expect(s).not.toContain("54");
      expect(s).not.toMatch(/\bby November 30\b/);
    }
  });

  test("the month in progress, a month before the first and a bad key answer 404", async () => {
    // The month in progress is read from the clock here and the clock held.
    // Read when the file loaded, it was a finished month to a page asked
    // after the month's turn: December 2026, which has listings, answered 200.
    const now = Date.now();
    setSystemTime(new Date(now));
    for (const path of [
      `/timeline/${new Date(now).toISOString().slice(0, 7)}`,
      `/timeline/${addMonths(FIRST_ACCOUNT_MONTH, -1)}`,
      "/timeline/2026-13",
      "/timeline/nov",
    ]) {
      expect((await bodyOf(app, path, UA)).status, path).toBe(404);
    }
    expect(
      (await app.dispatch(new Request("http://x/timeline/", { headers: { Host: UA } }))).status
    ).toBe(301);
    expect((await bodyOf(app, `/timeline/${MONTH}`, HUB)).status).toBe(404);
  });

  test("a thin finished month answers noindexed, and nothing lists it", async () => {
    const thinDb = db;
    db = makeFreshDb();
    for (let i = 0; i < MIN_ACCOUNT_LISTINGS - 1; i++) {
      list(`N${400 + i}TH`, `2026-11-${String(3 + i).padStart(2, "0")}`, "Boeing 737-824");
    }
    const thin = createApp(db);
    db = thinDb;
    const res = await bodyOf(thin, `/timeline/${MONTH}`, UA);
    expect(res.status).toBe(200);
    expect(res.text).toContain('content="noindex, follow"');
    expect((await bodyOf(thin, "/sitemap.xml", UA)).text).not.toContain(`/timeline/${MONTH}`);
    for (const path of ["/timeline", "/install-rate", "/newly-equipped"]) {
      expect((await bodyOf(thin, path, UA)).text, path).not.toContain(`/timeline/${MONTH}`);
    }
  });

  test("the sitemap and the rollout pages link the finished month", async () => {
    const sitemap = (await bodyOf(app, "/sitemap.xml", UA)).text;
    expect(sitemap).toContain(`/timeline/${MONTH}</loc>`);
    for (const path of ["/timeline", "/install-rate", "/newly-equipped"]) {
      const res = await bodyOf(app, path, UA);
      expect(res.status, path).toBe(200);
      expect(res.text, path).toContain(`href="/timeline/${MONTH}"`);
    }
  });

  test("it rides /timeline's route tag", () => {
    expect(app.routeTags.filter((t) => t.startsWith("/timeline"))).toEqual(["/timeline"]);
  });
});
