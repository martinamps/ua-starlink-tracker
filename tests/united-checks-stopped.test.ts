/**
 * The switch that stops our checks of united.com (src/airlines/united-checks.ts).
 *
 * While it is set: no path sends united.com a request, no plane's verdict
 * changes because its readings grew old, the work around the checks falls
 * quiet, and no page, feed or tool answer says that a check is being made.
 * Set to null, all of it is back. Nothing here opens a network socket.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { recentDays, uncheckedWords } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import {
  UNITED_CHECKS_STOP,
  checksEndedOn,
  isUnitedSite,
  setUnitedChecksStop,
  unitedReadsClock,
} from "../src/airlines/united-checks";
import {
  resolveTailVerdict,
  setAssignmentFetcher,
  setRouteFetcher,
} from "../src/api/flight-verdict";
import { type NextFlightAsk, nextFlightAnswer } from "../src/client/next-flight";
import { PROVIDER_LABEL, tailLabel } from "../src/components/fleet/providers";
import { deadlineHead } from "../src/components/install-rate-page";
import { assignedWords } from "../src/components/route-flights-copy";
import {
  passedTargetNotes,
  standingSentence,
  statedTargetsAnswer,
} from "../src/components/target-words";
import {
  computeWifiConsensus,
  countStarlinkPlanes,
  getListedNotCounted,
  reconcileConsensus,
  requeueNamedTail,
} from "../src/database/database";
import { listingsCheckedSentence } from "../src/database/listing-note";
import { createReaderFactory } from "../src/database/reader";
import { applySheetFitLabels } from "../src/database/sheet-fit-labels";
import { noteShopExit } from "../src/database/shop-exit";
import { SOURCES, capToQuietSources, recordSourceSuccess } from "../src/database/source-health";
import { buildFreshnessCoverage, buildFreshnessQueries } from "../src/scripts/data-freshness";
import { runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runVerifierTick, verifyPlaneStarlink } from "../src/scripts/starlink-verifier";
import { checkStarlinkStatus } from "../src/scripts/united-starlink-checker";
import { checkStarlinkStatusSubprocess } from "../src/scripts/united-starlink-checker-subprocess";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { makeFreshDb, mcpReq, readableText, req } from "./helpers";
import { CLOCKS, unitedAt, unitedPage } from "./target-fixture";
import { DAY, HOUR, seedFleet } from "./united-check-sim";

const STOP = { lastAnsweredAt: Date.parse("2026-12-25T17:42:11Z") / 1000 };
const ENDED = STOP.lastAnsweredAt;
const LATER = ENDED + 60 * DAY;

/** As tests/united-checks-running.ts leaves it. */
afterEach(() => {
  setUnitedChecksStop(null);
  setSystemTime();
});

const refused = /Checks of united\.com are stopped/;

describe("the switch", () => {
  test("is set in the source: null, or the time of a check that was answered", () => {
    if (UNITED_CHECKS_STOP === null) return;
    const at = UNITED_CHECKS_STOP.lastAnsweredAt;
    expect(Number.isInteger(at)).toBe(true);
    expect(at).toBeGreaterThanOrEqual(STOP.lastAnsweredAt);
    expect(at).toBeLessThan(Date.now() / 1000);
  });

  test("names the day in the words, only for united.com, and only while it is set", () => {
    setUnitedChecksStop(STOP);
    expect(checksEndedOn("united.com")).toBe("December 25, 2026");
    expect(checksEndedOn("alaskaair.com")).toBeNull();
    expect(unitedReadsClock(LATER)).toBe(ENDED);
    expect(unitedReadsClock(ENDED - DAY)).toBe(ENDED - DAY);
    setUnitedChecksStop(null);
    expect(checksEndedOn("united.com")).toBeNull();
    expect(unitedReadsClock(LATER)).toBe(LATER);
  });

  test("knows United's hosts by name, not by a likeness", () => {
    expect(isUnitedSite("https://www.united.com/en/us/flightstatus")).toBe(true);
    expect(isUnitedSite("https://united.com/")).toBe(true);
    expect(isUnitedSite("http://127.0.0.1:4000/")).toBe(false);
    expect(isUnitedSite("https://notunited.com/")).toBe(false);
  });
});

describe("no request reaches united.com", () => {
  test("the checker, its helper process and a forced check all refuse", async () => {
    setUnitedChecksStop(STOP);
    const flight = ["1234", "2026-12-26", "SFO", "EWR"] as const;
    await expect(checkStarlinkStatus(...flight)).rejects.toThrow(refused);
    await expect(checkStarlinkStatusSubprocess(...flight)).rejects.toThrow(refused);
    const db = makeFreshDb();
    let asked = 0;
    await expect(
      verifyPlaneStarlink(
        db,
        "N10001",
        "Boeing 737-900",
        { flight_number: "UA1234", departure_airport: "KSFO", arrival_airport: "KEWR" } as never,
        true as never,
        {
          checker: (async () => {
            asked++;
          }) as never,
        } as never
      )
    ).rejects.toThrow(refused);
    expect(asked).toBe(0);
    db.close();
  });

  test("the verifier rests; discovery makes only the flight lookup, for unsettled planes", async () => {
    setUnitedChecksStop(STOP);
    const t0 = ENDED + 10 * DAY;
    setSystemTime(new Date(t0 * 1000));
    const db = makeFreshDb();
    const fleet = seedFleet(db, t0, {
      equipped: 6,
      unequipped: 6,
      dueWithinDays: 0,
      lastReadHoursAgo: [250, 300],
    });
    const lookedUp: string[] = [];
    const deps = {
      ...fleet.discovery,
      getFlights: (async (tail: string) => {
        lookedUp.push(tail);
        return fleet.discovery.getFlights(tail);
      }) as never,
    };
    const rows = () =>
      db
        .query(
          "SELECT tail_number, starlink_status, verified_wifi, verified_at, last_check_error FROM united_fleet ORDER BY 1"
        )
        .all();
    const before = rows();
    const logged = () =>
      (db.query("SELECT COUNT(*) AS n FROM starlink_verification_log").get() as { n: number }).n;
    const logBefore = logged();

    for (let i = 0; i < 20; i++) {
      expect((await runVerifierTick(db, fleet.verifier)).checked).toBe(0);
      await runDiscoveryBatch(db, 1, deps);
    }
    expect(fleet.checks).toEqual([]);
    expect(logged()).toBe(logBefore);
    // Every unsettled plane had its turn once, and no settled Starlink plane any.
    expect(lookedUp.sort()).toEqual(fleet.unequipped);
    expect(rows()).toEqual(before);
    const due = db
      .query(
        "SELECT MIN(next_check_after) AS t FROM united_fleet WHERE starlink_status = 'negative'"
      )
      .get() as { t: number };
    expect(due.t).toBeGreaterThan(t0 + DAY);

    // The same planes are checked again once the switch is null.
    setUnitedChecksStop(null);
    await runVerifierTick(db, fleet.verifier);
    expect(fleet.checks.length).toBeGreaterThan(0);
    db.close();
  });

  test("a page view that names a plane queues no lookup", () => {
    setUnitedChecksStop(STOP);
    setSystemTime(new Date(LATER * 1000));
    const db = makeFreshDb();
    const fleet = seedFleet(db, ENDED, { equipped: 0, unequipped: 1 });
    const due = () =>
      (db.query("SELECT next_check_after AS t FROM united_fleet").get() as { t: number }).t;
    db.query("UPDATE united_fleet SET next_check_after = ?").run(LATER + 9 * DAY);
    requeueNamedTail(db, fleet.unequipped[0], "UA", LATER);
    expect(due()).toBe(LATER + 9 * DAY);
    setUnitedChecksStop(null);
    requeueNamedTail(db, fleet.unequipped[0], "UA", LATER);
    expect(due()).toBeLessThan(LATER + 9 * DAY);
    db.close();
  });
});

type Read = [daysBefore: number, provider: string];

interface Plane {
  tail: string;
  type?: string;
  settled?: ["confirmed" | "negative", string];
  reads?: Read[];
  /** On the sheet, first read there this many days before `now`. */
  listedDaysAgo?: number;
}

const S = "Starlink";
const V = "Viasat";

/** `ended`: the hour of the last check, from which a read's days count back. */
function seed(db: Database, planes: readonly Plane[], now: number, ended = ENDED): void {
  for (const [i, p] of planes.entries()) {
    const type = p.type ?? "Boeing 737-900";
    const last = p.reads?.at(-1)?.[0];
    const fleet = type === "Embraer E175" ? "express" : "mainline";
    const operator = fleet === "express" ? "SkyWest Airlines" : "United Airlines";
    const listedAt = p.listedDaysAgo === undefined ? null : now - p.listedDaysAgo * DAY;
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
         fleet, operated_by, starlink_status, verified_wifi, verified_at, next_check_after,
         discovery_priority, airline, sheet_listed_at)
       VALUES (?, ?, 'test', 1, ?, ?, ?, ?, ?, ?, 1, 0.5, 'UA', ?)`
    ).run(
      p.tail,
      type,
      now,
      fleet,
      operator,
      p.settled?.[0] ?? "unknown",
      p.settled?.[1] ?? null,
      last === undefined ? null : Math.floor(ended - last * DAY),
      listedAt
    );
    for (const [before, provider] of p.reads ?? []) {
      db.query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
         VALUES (?, 'united', ?, ?, ?, ?, 'UA99', NULL, 1, 'UA')`
      ).run(p.tail, Math.floor(ended - before * DAY), provider === S ? 1 : 0, provider, type);
    }
    if (listedAt !== null) {
      db.query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
         VALUES (?, 'StrLnk', '100', '739', ?, ?, ?, ?, ?, ?, 'UA')`
      ).run(
        type,
        new Date(listedAt * 1000).toISOString().slice(0, 10),
        p.tail,
        operator,
        fleet,
        p.settled?.[1] ?? null,
        p.settled ? ended : null
      );
    }
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
    ).run(p.tail, `UA${1000 + i}`, "KSFO", "KEWR", now + 20 * HOUR, now + 25 * HOUR, now);
  }
}

describe("no verdict changes because the readings grew old", () => {
  // The second would settle another way once its oldest readings left a 30-day
  // window that moved on. The first, listed and read otherwise, is one that
  // time alone never settles (contradictedSentence), stop or no stop.
  const PLANES: Plane[] = [
    {
      tail: "N20001",
      listedDaysAgo: 80,
      reads: [
        [28, S],
        [3, V],
        [2, V],
      ],
    },
    {
      tail: "N20002",
      settled: ["negative", V],
      reads: [
        [29, V],
        [28, V],
        [27.5, V],
        [27, V],
        [2, S],
        [1.5, S],
      ],
    },
  ];
  const verdicts = (db: Database, now: number) =>
    PLANES.map((p) => computeWifiConsensus(db, p.tail, { airline: "UA", now }).verdict);

  test("the last answered check closes the window", () => {
    const db = makeFreshDb();
    seed(db, PLANES, ENDED);
    setUnitedChecksStop(STOP);
    const atTheStop = verdicts(db, ENDED);
    expect(atTheStop).toEqual([null, null]);
    for (const days of [1, 15, 28, 29, 31, 60, 400]) {
      expect(verdicts(db, ENDED + days * DAY)).toEqual(atTheStop);
    }
    // Without the stop the same readings settle the second to a yes on day 15.
    setUnitedChecksStop(null);
    expect(verdicts(db, ENDED + 15 * DAY)).toEqual([null, S]);
    db.close();
  });

  test("the hourly sweep leaves every plane's count as it was", () => {
    setUnitedChecksStop(STOP);
    const db = makeFreshDb();
    seed(db, PLANES, ENDED);
    const counted = () => countStarlinkPlanes(db, "UA");
    expect(counted()).toBe(1);
    for (let d = 0; d <= 60; d++) {
      reconcileConsensus(db, ENDED + d * DAY);
      expect(counted()).toBe(1);
    }
    db.close();
  });
});

describe("a live lookup of a flight says what the count says", () => {
  const lookup = (db: Database, tail: string, now: number) =>
    resolveTailVerdict(createReaderFactory(db)("UA"), tail, now, false).hasStarlink;

  test("two last Starlink reads on a listed plane stay a yes, however long ago they were", () => {
    setUnitedChecksStop(STOP);
    const db = makeFreshDb();
    const reads: Read[] = [
      [20, V],
      [15, V],
      [10, V],
      [6, V],
      [4, V],
      [1, S],
      [0.5, S],
    ];
    seed(db, [{ tail: "N20003", listedDaysAgo: 2, reads }], ENDED);
    recordSourceSuccess(db, "sheet_scrape", "UA", LATER * 1000);
    for (const days of [0, 2, 3, 4, 30, 60]) {
      setSystemTime(new Date((ENDED + days * DAY) * 1000));
      expect(lookup(db, "N20003", ENDED + days * DAY)).toBe(true);
    }
    reconcileConsensus(db, LATER);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    // An outage of the sheet import takes no yes away either.
    setSystemTime(new Date((LATER + 20 * DAY) * 1000));
    expect(lookup(db, "N20003", LATER + 20 * DAY)).toBe(true);
    db.close();
  });

  test("the sheet's listing counts a plane whose last read was its first Starlink one", () => {
    const now = ENDED + 5 * DAY;
    setSystemTime(new Date(now * 1000));
    const db = makeFreshDb();
    const reads: Read[] = [
      [20, V],
      [15, V],
      [10, V],
      [1, S],
    ];
    seed(db, [{ tail: "N20009", settled: ["negative", V], reads }], ENDED);
    seed(db, [{ tail: "N20010", settled: ["negative", V], listedDaysAgo: 0, reads }], now);
    recordSourceSuccess(db, "sheet_scrape", "UA", now * 1000);
    // While checks run, a read that old is one we failed to follow up.
    reconcileConsensus(db, now);
    expect(countStarlinkPlanes(db, "UA")).toBe(0);
    setUnitedChecksStop(STOP);
    reconcileConsensus(db, now);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(lookup(db, "N20010", now)).toBe(true);
    expect(lookup(db, "N20009", now)).toBe(false);
    db.close();
  });

  test("a yes that rests on one Starlink read doesn't end when that read is three days old", () => {
    setUnitedChecksStop(STOP);
    const db = makeFreshDb();
    const reads: Read[] = [
      [14, V],
      [12, V],
      [6, V],
      [2.8, S],
    ];
    seed(db, [{ tail: "N20013", listedDaysAgo: 40, reads }], ENDED);
    for (const days of [0, 1, 3, 30, 60]) {
      const now = ENDED + days * DAY;
      setSystemTime(new Date(now * 1000));
      recordSourceSuccess(db, "sheet_scrape", "UA", now * 1000);
      reconcileConsensus(db, now);
      expect(countStarlinkPlanes(db, "UA")).toBe(1);
      expect(lookup(db, "N20013", now)).toBe(true);
    }
    db.close();
  });

  test("a jet listed as rebuilt is not a no on reads from before the rebuild was announced", () => {
    setUnitedChecksStop(STOP);
    const db = makeFreshDb();
    const none: Read[] = [
      [26, "None"],
      [20, "None"],
      [14, "None"],
    ];
    seed(
      db,
      [
        { tail: "N20004", type: "CRJ-450", listedDaysAgo: 0, reads: none },
        { tail: "N20005", type: "CRJ-450", listedDaysAgo: 0, reads: [...none, [3, V], [2, V]] },
      ],
      LATER
    );
    setSystemTime(new Date(LATER * 1000));
    reconcileConsensus(db, LATER);
    expect(lookup(db, "N20004", LATER)).toBe(true);
    // Read as the new type, and on another provider: our own reads decide.
    expect(lookup(db, "N20005", LATER)).toBe(false);
    db.close();
  });
});

test("a listing we hold a reading against is dated by the check, not by the hour we sorted it", () => {
  setUnitedChecksStop(STOP);
  const db = makeFreshDb();
  const reads: Read[] = [
    [9, V],
    [4, V],
  ];
  seed(db, [{ tail: "N20006", settled: ["negative", V], reads }], ENDED);
  seed(db, [{ tail: "N20007", listedDaysAgo: 1, reads }], LATER);
  setSystemTime(new Date(LATER * 1000));
  reconcileConsensus(db, LATER);
  const [row] = getListedNotCounted(db, "UA", { now: LATER });
  expect(row).toMatchObject({ TailNumber: "N20007", last_read_at: ENDED - 4 * DAY });
  db.close();
});

test("a type page's flights are of the 30 days before the checks ended", () => {
  expect(recentDays("UA")).toBe("last 30 days");
  setUnitedChecksStop(STOP);
  expect(recentDays("UA")).toBe("30 days to December 25, 2026");
  expect(recentDays("AS")).toBe("last 30 days");
});

test("a plane nobody will check is not one we haven't checked yet", () => {
  const read = { wifi: V, starlink: false, checks: 1 } as never;
  const labels = () => [
    PROVIDER_LABEL.unknown,
    uncheckedWords(2, 1),
    tailLabel({ provider: "unknown", read }),
  ];
  expect(labels()).toEqual([
    "Not checked yet",
    "1 not checked yet, 1 checked but not settled",
    "No Starlink read yet: our one check read Viasat Wi-Fi",
  ]);
  setUnitedChecksStop(STOP);
  expect(labels()).toEqual([
    "Not checked",
    "1 not checked, 1 checked but not settled",
    "No Starlink read: our one check read Viasat Wi-Fi",
  ]);
  // The browser's scripts don't carry the switch, so their word fits both.
  expect(assignedWords({ tail_number: "N20011", starlink: "unknown" } as never)).toBe(
    "Not checked"
  );
});

describe("our count beside United's own figure says that our checks have ended", () => {
  const ENDED_ASIDE = "(our last check of united.com was on December 25, 2026)";
  const said = () => {
    const stats = unitedAt(CLOCKS.jan1);
    const head = deadlineHead({
      code: "UA",
      name: "United Airlines",
      shortName: "United",
      noun: "United Airlines aircraft",
      stats,
    } as never);
    const passed = stats.projections.find((p) => p.target.countWords);
    if (!head || !passed) throw new Error("no count for the day");
    return {
      description: head.description,
      timeline: standingSentence(passed, "United") ?? "",
      home: statedTargetsAnswer(stats.projections, "United") ?? "",
      type: passedTargetNotes(stats.projections, "United").join(" "),
      cite: head.cite,
    };
  };

  test("wherever the sentence stands alone", () => {
    for (const words of Object.values(said())) expect(words).not.toContain("last check");
    setUnitedChecksStop(STOP);
    const { cite, ...sentences } = said();
    expect(sentences.timeline).toBe(
      `Our count stood at 802 on Dec 31, 2026 ${ENDED_ASIDE}, 78 short of United's more than 880.`
    );
    for (const words of Object.values(sentences)) {
      expect(words).toContain(`stood at 802 on Dec 31, 2026 ${ENDED_ASIDE}, 78 short`);
    }
    expect(cite).toContain("UTC; our last check of united.com was on December 25, 2026), 78 short");
  });

  test("and once under the install pace page's own count, before the day and after", () => {
    const note =
      "Our last check of united.com was on December 25, 2026, so a newer Starlink install may not show.";
    expect(unitedPage(CLOCKS.jan1)).not.toContain("Our last check");
    setUnitedChecksStop(STOP);
    for (const clock of [CLOCKS.dec28, CLOCKS.jan1, CLOCKS.feb1]) {
      expect(unitedPage(clock).split(note).length).toBe(2);
    }
  });
});

test("the page's own look-up of the next flight says that a no may be old, never a yes", () => {
  const next = {
    origin: "SFO",
    destination: "EWR",
    expected: LATER + 5 * HOUR,
    zone: "America/Los_Angeles",
    date: new Date(LATER * 1000).toISOString().slice(0, 10),
    scheduled: true,
    named: false,
  };
  const ask = { flightNumber: "UA99", airlineName: "United Airlines", daysOut: 0, next };
  const seg = (starlink: boolean) => ({
    tail_number: "N20012",
    aircraft_model: "Boeing 737-900",
    origin: "SFO",
    destination: "EWR",
    departure_time: next.expected,
    hasStarlink: starlink,
    verified_wifi: V,
  });
  const found = (yes: boolean, noMayBeOld?: string) =>
    nextFlightAnswer(
      { ...ask, noMayBeOld } as NextFlightAsk,
      (yes
        ? {
            hasStarlink: true,
            confidence: "verified",
            flights: [
              { ...seg(true), departure_airport: "SFO", arrival_airport: "EWR", aircraft_type: V },
            ],
          }
        : { hasStarlink: false, fallback: { segments: [seg(false)] } }) as never,
      LATER
    );
  expect(found(false, "It may be old.")).toEqual({
    ...found(false),
    old: "It may be old.",
  } as never);
  expect(found(true, "It may be old.")).toEqual(found(true) as never);
  expect(found(false)?.old).toBeUndefined();
});

describe("what stands in for a check falls quiet", () => {
  test("the sheet's unverified label moves no plane's flight lookup up", () => {
    const db = makeFreshDb();
    seed(db, [{ tail: "N20008", settled: ["negative", V], reads: [[2, V]] }], ENDED);
    const now = ENDED + 10 * DAY;
    const due = now + 5 * DAY;
    db.query("UPDATE united_fleet SET next_check_after = ?").run(due);
    const label = [{ tail: "N20008", label: "unverified" as const }];
    setUnitedChecksStop(STOP);
    expect(applySheetFitLabels(db, "UA", label, undefined, now)).toEqual([]);
    setUnitedChecksStop(null);
    expect(applySheetFitLabels(db, "UA", label, undefined, now)).toEqual(["N20008"]);
    db.close();
  });

  test("no alarm for the site, no hold on the pages' date, no age that climbs", () => {
    const db = makeFreshDb();
    recordSourceSuccess(db, "united_site", "UA", ENDED);
    const stamp = new Date(LATER * 1000).toISOString();
    setSystemTime(new Date(LATER * 1000));
    for (const source of ["sheet_scrape", "flight_schedule", "fleet_roster"] as const) {
      recordSourceSuccess(db, source, "UA", LATER);
    }
    setUnitedChecksStop(STOP);
    expect(SOURCES.united_site.scopes()).toEqual([]);
    expect(capToQuietSources(db, "UA", stamp)).toBe(stamp);
    seed(db, [{ tail: "N10001", reads: [[1, S]] }], LATER);
    const ages = () =>
      (db.query(buildFreshnessQueries().verifier).all() as { airline: string }[]).map(
        (r) => r.airline
      );
    expect(ages()).toEqual([]);
    expect(buildFreshnessCoverage().verifier).not.toContain("UA");
    setUnitedChecksStop(null);
    expect(SOURCES.united_site.scopes()).toEqual(["UA"]);
    expect(ages()).toEqual(["UA"]);
    expect(buildFreshnessCoverage().verifier).toContain("UA");
    db.close();
  });
});

describe("no page, feed or tool answer says that we check united.com", () => {
  const many = (n: number, from: number, p: Omit<Plane, "tail">): Plane[] =>
    Array.from({ length: n }, (_, i) => ({ tail: `N${from + i}`, ...p }));
  const old: Read[] = [
    [24, V],
    [12, V],
    [5, V],
  ];
  const good: Read[] = [
    [12, S],
    [6, S],
    [2, S],
  ];
  const MAX9 = "Boeing 737 MAX 9";
  const PLANES: Plane[] = [
    ...many(4, 10000, { settled: ["confirmed", S], listedDaysAgo: 40, reads: good }),
    ...many(1, 10010, { listedDaysAgo: 9 }),
    ...many(1, 10011, { listedDaysAgo: 9, reads: [[3, S]] }),
    ...many(1, 10012, {
      settled: ["negative", V],
      listedDaysAgo: 40,
      reads: [
        [20, V],
        [9, V],
        [0.5, S],
      ],
    }),
    ...many(2, 10013, { settled: ["negative", V], listedDaysAgo: 9, reads: old }),
    ...many(2, 10015, { settled: ["negative", V], reads: old }),
    ...many(2, 10017, {}),
    ...many(1, 10020, {
      type: MAX9,
      settled: ["negative", "Thales"],
      listedDaysAgo: 1,
      reads: [
        [9, "Thales"],
        [4, "Thales"],
      ],
    }),
    ...many(5, 10021, {
      type: MAX9,
      settled: ["negative", "Thales"],
      reads: [
        [9, "Thales"],
        [4, "Thales"],
      ],
    }),
    ...many(5, 10030, {
      type: "Boeing 777-200",
      settled: ["negative", "Panasonic"],
      reads: [
        [9, "Panasonic"],
        [4, "Panasonic"],
      ],
    }),
    ...many(5, 10040, { type: "Boeing 787-10" }),
    ...many(5, 10050, { type: "Boeing 757-200", listedDaysAgo: 9 }),
    ...many(5, 10060, {
      type: "Embraer E175",
      settled: ["confirmed", S],
      listedDaysAgo: 40,
      reads: good,
    }),
  ];
  const HOSTS = [SITES.united.canonicalHost, SITES.airline.canonicalHost];
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let now: number;
  let calls = 0;

  const fleet = (ended = ENDED) => {
    const db = makeFreshDb();
    seed(db, PLANES, now, ended);
    noteShopExit(
      db,
      "N10020",
      "UA",
      [
        {
          flight_number: "UA3875",
          departure_airport: "KMLB",
          arrival_airport: "KIAH",
          departure_time: now - DAY,
        } as never,
      ],
      now - DAY - HOUR
    );
    return db;
  };

  beforeAll(() => {
    // SQLite's clock can't be moved, so the fleet is seeded around the real one.
    now = Math.floor(Date.now() / 1000);
    db = fleet();
    app = createApp(db);
  });

  // The day on the boarding pass, which is San Francisco's and not UTC's.
  const flightDay = () => airportLocalDate("SFO", now + 20 * HOUR) ?? "";
  /** The finished month that the planes listed 40 days ago fall in, by UTC as listings are. */
  const listedMonth = () => new Date((now - 40 * DAY) * 1000).toISOString().slice(0, 7);
  /** Flightradar24's part: it names the route and the plane for every flight. */
  const nameEveryPlane = () => {
    setRouteFetcher(async () => [
      {
        origin: "SFO",
        destination: "EWR",
        departure_time: now + 20 * HOUR,
        duration_sec: 5 * HOUR,
      },
    ]);
    setAssignmentFetcher(async (flight) => {
      const i = Number(flight.replace(/\D/g, "")) - 1000;
      const plane = PLANES[i];
      if (!plane) return [];
      return [
        {
          tail_number: plane.tail,
          aircraft_model: plane.type ?? "Boeing 737-900",
          origin: "SFO",
          destination: "EWR",
          departure_time: now + 20 * HOUR,
          arrival_time: now + 25 * HOUR,
        } as never,
      ];
    });
  };
  afterAll(() => {
    setAssignmentFetcher(null);
    setRouteFetcher(null);
  });

  // A caller of its own each time, with the look-up budget whole again, so no
  // rate limit answers in a page's place and no answer goes without its plane.
  const from = () => {
    calls++;
    nameEveryPlane();
    return { "cf-connecting-ip": `10.${(calls >> 8) & 255}.${calls & 255}.7` };
  };
  /** A body's sentences: markup out, JSON strings and calendar folds undone. */
  const sentences = (body: string) =>
    readableText(body.replace(/\r?\n[ \t]/g, "").replace(/\\n/g, "\n"))
      .replace(/<script(?![^>]*json)[\s\S]*?<\/script>/g, " ")
      .replace(/<\/(p|li|h\d|div|td|dt|dd|title|summary)>|<br\/?>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/\\,/g, ",")
      .split(/\n|(?<=[.!?]"?)\s+(?=[A-Z"])|"[:,]"?/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);

  async function everythingSaid(): Promise<Map<string, string>> {
    const said = new Map<string, string>();
    const keep = (where: string, body: string) => {
      for (const s of sentences(body)) if (!said.has(s)) said.set(s, where);
    };
    for (const host of HOSTS) {
      const map = await (await app.dispatch(req("/sitemap.xml", host, { headers: from() }))).text();
      const paths = new Set(
        [...map.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)]
          .map((m) => m[1] || "/")
          // The facts pages of airlines we don't track name no check of ours.
          .filter((p) => !/^\/(airlines|compare)\/(?!united)/.test(p))
      );
      for (const p of [
        "/",
        "/fleet",
        "/llms.txt",
        "/feed.xml",
        "/openapi.json",
        "/api/mismatches",
        "/api/fleet-discovery",
        "/newly-equipped",
        "/methodology",
        "/how-to-check",
        "/airlines/united",
        ...(host === HOSTS[0] ? [`/timeline/${listedMonth()}`] : []),
      ])
        paths.add(p);
      const tomorrow = flightDay();
      for (const [i, p] of PLANES.entries()) {
        const fn = `UA${1000 + i}`;
        paths.add(`/api/check-any-flight?flight_number=${fn}&date=${tomorrow}`);
        if (host !== HOSTS[0]) continue;
        paths.add(`/fleet/${p.tail}`);
        paths.add(`/check-flight/${fn}`);
        paths.add(`/check-flight/${fn}/${tomorrow}`);
        paths.add(`/cal/${fn}/${tomorrow}.ics`);
        paths.add(`/api/check-flight?flight_number=${fn}&date=${tomorrow}`);
      }
      for (const path of paths) {
        const res = await app.dispatch(req(path, host, { headers: from() }));
        expect(`${path} ${res.status === 429 || res.status >= 500 ? res.status : "ok"}`).toBe(
          `${path} ok`
        );
        keep(`${host}${path}`, await res.text());
      }
      const mcp = async (method: string, params: object) => {
        const res = await app.dispatch(
          req("/mcp", host, {
            method: "POST",
            headers: {
              ...from(),
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          })
        );
        keep(`${host} ${method} ${JSON.stringify(params)}`, await res.text());
      };
      await mcp("tools/list", {});
      await mcp("tools/call", { name: "get_fleet_stats", arguments: {} });
      await mcp("tools/call", { name: "list_starlink_aircraft", arguments: {} });
      await mcp("tools/call", {
        name: "get_airline_starlink_status",
        arguments: { airline: "United" },
      });
      for (const i of PLANES.keys()) {
        await mcp("tools/call", {
          name: "check_flight",
          arguments: { flight_number: `UA${1000 + i}`, date: tomorrow },
        });
      }
    }
    return said;
  }

  /** A check of the site said as going on, or promised. */
  const CLAIM = [
    /\bwe check (?!the aircraft scheduled)(?!in from)[^.]*(aircraft|plane|united\.com|Wi-Fi)/i,
    /\b(checked|verified) (one aircraft at a time |plane by plane )?(on|against) united\.com(?! (until|up to|by) )/i,
    /not (yet )?(verified|checked)( yet)? (on|against) united\.com(?! by )/i,
    /on united\.com yet/i,
    /\bnot (checked|verified|settled|confirmed) yet\b|\bnot yet (checked|confirmed)\b|\b(verified( by us)?|Starlink read) yet\b/i,
    /\b(our|this tracker's) (own )?checks?\b[^.]*\b(still reads?|has not confirmed it yet|have not (settled|confirmed|read)( [a-z]+){0,3} yet|reads it|agrees|run all day)\b/i,
    /united\.com continuously|every few days|\bchecks a day\b/i,
    /when our (own )?check (reads|agrees)|until our check(?!s of united\.com ended)|after our check/i,
  ];
  /** False in either position: a listed plane counts without a check of ours. */
  const NEVER_SAID = [/only once our checks settle/i];

  /** The day of the last check, in the forms the sentences give it. */
  const LAST_CHECK = /\b(until|up to|by|was on) December 25, 2026/;

  const claims = (said: Map<string, string>) =>
    [...said]
      .filter(([s]) => [...CLAIM, ...NEVER_SAID].some((c) => c.test(s)))
      .map(([s, where]) => `${where}: ${s}`);

  test("while the checks are stopped, and the last check is dated wherever a no rests on one", async () => {
    setUnitedChecksStop(STOP);
    const said = await everythingSaid();
    expect(claims(said)).toEqual([]);
    const dated = [...said].filter(([s]) => LAST_CHECK.test(s));
    const pages = new Set(dated.map(([, where]) => where.replace(/UA\d+.*|N\d+/, "*")));
    expect(pages.size).toBeGreaterThan(12);
    const tomorrow = flightDay();
    const mayBeOld = "so a newer Starlink install may not show";
    for (const [host, path, words] of [
      [HOSTS[0], `/check-flight/UA1009/${tomorrow}`, mayBeOld],
      [HOSTS[0], "/check-flight/UA1009", mayBeOld],
      [HOSTS[0], "/install-rate", mayBeOld],
      [HOSTS[0], "/route-planner", mayBeOld],
      [HOSTS[0], "/check-trip", mayBeOld],
      [HOSTS[1], "/check-trip", mayBeOld],
      [HOSTS[0], `/cal/UA1009/${tomorrow}.ics`, mayBeOld],
      [HOSTS[1], `/api/check-any-flight?flight_number=UA1009&date=${tomorrow}`, mayBeOld],
      // The sheet's day counts a plane here, so no day of a check is needed.
      [HOSTS[0], `/timeline/${listedMonth()}`, "can enter the count a day later or more"],
      [HOSTS[0], "/fleet/N10015", "did not have Starlink when we last checked"],
    ]) {
      const res = await app.dispatch(req(path, host, { headers: from() }));
      expect((await res.text()).replace(/\r?\n[ \t]/g, "").replace(/\\,/g, ",")).toContain(words);
    }
  }, 60_000);

  test("while they run, the same sweep finds the claims it looks for", async () => {
    setUnitedChecksStop(null);
    const said = await everythingSaid();
    const found = claims(said);
    expect(found.filter((s) => NEVER_SAID.some((c) => c.test(s)))).toEqual([]);
    for (const c of CLAIM) expect(`${c} ${found.some((s) => c.test(s))}`).toBe(`${c} true`);
    // The share of listings our checks bore out is dated in either position.
    const share = listingsCheckedSentence(now);
    expect([...said.keys()].filter((s) => LAST_CHECK.test(s) && s !== share)).toEqual([]);
  }, 60_000);

  /** A JSON value with every text and number taken out: its names and types. */
  const shape = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(shape)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
        : v === null || typeof v === "boolean"
          ? v
          : typeof v;

  test("the three contracts keep their names, types and yes or no in both positions", async () => {
    const date = flightDay();
    // Read up to now, whatever today is: with the checks running, readings
    // from before the stop expire, and then the two positions rightly differ.
    const db = fleet(now);
    const answers = async () => {
      const app = createApp(db);
      const out: unknown[] = [];
      for (const i of PLANES.keys()) {
        const ask = `flight_number=UA${1000 + i}&date=${date}`;
        for (const [host, path] of [
          [HOSTS[0], `/api/check-flight?${ask}`],
          [HOSTS[1], `/api/check-any-flight?${ask}`],
        ]) {
          const res = await app.dispatch(req(path, host, { headers: from() }));
          out.push(shape(await res.json()));
        }
      }
      const tools = await app.dispatch(mcpReq(HOSTS[0], "tools/list", {}));
      const listed = (await tools.json()) as { result: { tools: { name: string }[] } };
      return [...out, listed.result.tools.map((t) => [t.name, shape(t)])];
    };
    setUnitedChecksStop(null);
    const running = await answers();
    setUnitedChecksStop({ lastAnsweredAt: now });
    expect(await answers()).toEqual(running);
    db.close();
  }, 60_000);
});
