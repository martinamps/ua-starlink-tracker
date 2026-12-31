/**
 * While united.com refuses us, both jobs together ask it once a day, and the
 * first answer brings the ordinary pace back without a rush
 * (src/scripts/united-check-budget.ts, unitedRefusesUs in
 * src/database/source-health.ts). Every answer and refusal here is made up:
 * the jobs run against a stand-in checker and a fake clock, and no test
 * reaches united.com or any other host.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requeueNamedTail } from "../src/database/database";
import {
  STEADY_REFUSAL_FAILURES,
  readSourceState,
  recordSourceFailure,
  recordSourceSuccess,
  unitedRefusesUs,
} from "../src/database/source-health";
import { metrics } from "../src/observability/metrics";
import { emitDataFreshness } from "../src/scripts/data-freshness";
import { type VerifyPlaneDeps, runDiscoveryBatch } from "../src/scripts/fleet-discovery";
import { runVerifierTick } from "../src/scripts/starlink-verifier";
import {
  UNITED_DAILY_CHECK_BUDGET,
  UNITED_RECONFIRM_HOURLY_PACE,
  claimUnitedCheck,
  unitedBudgetState,
} from "../src/scripts/united-check-budget";
import { makeFreshDb, openFileDb, utc } from "./helpers";
import { DAY, HOUR, type SimFleet, busiestDay, runClock, seedFleet } from "./united-check-sim";

const VERIFIER_BEAT = 60;
const DISCOVERY_BEAT = 90;
const T0 = utc("2026-12-01T00:00:00Z");
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
  setSystemTime();
});

/** `n` failed checks, the last at `endMs`, `gapMs` apart. */
function failChecks(db: Database, n: number, endMs: number, gapMs: number): void {
  for (let i = n - 1; i >= 0; i--) {
    recordSourceFailure(db, "united_site", "UA", "error", endMs - i * gapMs);
  }
}

/** The state after a day and more of refusals, the last just before `nowMs`. */
function refusedSince(db: Database, nowMs: number): void {
  recordSourceSuccess(db, "united_site", "UA", nowMs - 30 * HOUR_MS);
  failChecks(db, 100, nowMs - MIN_MS, 10 * MIN_MS);
}

/** What emitDataFreshness sends for the verifier: airline to hours of age. */
function verifierAges(db: Database): Record<string, number> {
  const sent: Record<string, number> = {};
  const spy = spyOn(metrics, "gauge").mockImplementation((name, value, tags) => {
    if (name === "data.freshness_seconds" && tags?.job === "verifier") {
      sent[String(tags.airline)] = value / HOUR;
    }
  });
  try {
    emitDataFreshness(db);
  } finally {
    spy.mockRestore();
  }
  return sent;
}

describe("telling a steady refusal from a short fault", () => {
  const NOW = T0 * 1000;

  test("many failures in a row, over more than six hours, are a refusal", () => {
    const db = makeFreshDb();
    recordSourceSuccess(db, "united_site", "UA", NOW - 7 * HOUR_MS);
    failChecks(db, STEADY_REFUSAL_FAILURES - 1, NOW, 20 * MIN_MS);
    expect(unitedRefusesUs(db, NOW)).toBe(false);
    recordSourceFailure(db, "united_site", "UA", "error", NOW);
    expect(unitedRefusesUs(db, NOW)).toBe(true);
  });

  test("a burst of failures inside six hours is not", () => {
    const db = makeFreshDb();
    recordSourceSuccess(db, "united_site", "UA", NOW - 5 * HOUR_MS);
    failChecks(db, 75, NOW, 4 * MIN_MS);
    expect(unitedRefusesUs(db, NOW)).toBe(false);
  });

  test("a server that was away, and fails its first checks back, is not refused", () => {
    const db = makeFreshDb();
    recordSourceSuccess(db, "united_site", "UA", NOW - 3 * DAY * 1000);
    failChecks(db, 5, NOW, MIN_MS);
    expect(unitedRefusesUs(db, NOW)).toBe(false);
  });

  test("one reading ends a refusal of any length", () => {
    const db = makeFreshDb();
    refusedSince(db, NOW);
    expect(unitedRefusesUs(db, NOW)).toBe(true);
    recordSourceSuccess(db, "united_site", "UA", NOW);
    recordSourceFailure(db, "united_site", "UA", "error", NOW + MIN_MS);
    expect(unitedRefusesUs(db, NOW + 8 * HOUR_MS)).toBe(false);
  });

  test("a database no check has reported to is not refused", () => {
    expect(unitedRefusesUs(makeFreshDb(), NOW)).toBe(false);
  });
});

describe("both jobs together", () => {
  /** A fleet whose stand-in site can be made to refuse, and every try at it. */
  function siteFor(fleet: SimFleet) {
    const site = { refuses: false, tries: [] as number[] };
    const gate = (deps: Required<VerifyPlaneDeps>): Required<VerifyPlaneDeps> => ({
      ...deps,
      checker: async (...args) => {
        site.tries.push(Math.floor(Date.now() / 1000));
        const answer = await deps.checker(...args);
        if (!site.refuses) return answer;
        return {
          ...answer,
          hasStarlink: null,
          tailNumber: null,
          aircraftType: null,
          wifiProvider: null,
          error: "Access denied",
        };
      },
    });
    return { site, verifier: gate(fleet.verifier), discovery: gate(fleet.discovery) };
  }

  /** What pages read of a plane: no refusal may move any of it. */
  const verdicts = (db: Database) =>
    db
      .query(
        `SELECT uf.tail_number, uf.starlink_status, uf.verified_wifi, uf.verified_at,
                sp.verified_wifi AS listed_wifi, sp.verified_at AS listed_at
         FROM united_fleet uf LEFT JOIN starlink_planes sp ON sp.TailNumber = uf.tail_number
         ORDER BY uf.tail_number`
      )
      .all();

  const within = (tries: readonly number[], from: number, to: number) =>
    tries.filter((t) => t >= from && t < to);

  /** The most of `tries` in any rolling `span` seconds. */
  const most = (tries: readonly number[], span: number) =>
    Math.max(0, ...tries.map((t) => within(tries, t, t + span).length));

  test("days of refusals, hourly restarts, then an answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "united-back-off-"));
    const path = join(dir, "db.sqlite");
    let db = openFileDb(path);
    try {
      setSystemTime(new Date(T0 * 1000));
      const fleet = seedFleet(db, T0, {
        equipped: 160,
        unequipped: 60,
        dueWithinDays: 3,
        noFlightEvery: 0,
      });
      const { site, verifier, discovery } = siteFor(fleet);
      const ages: number[] = [];
      // `slower` stretches both beats, for the days on which next to nothing happens.
      const run = async (fromSec: number, toSec: number, restartEverySec: number, slower = 1) => {
        for (let at = fromSec; at < toSec; at += restartEverySec) {
          await runClock({
            db,
            fleet,
            fromSec: at,
            toSec: at + restartEverySec,
            verifierEverySec: VERIFIER_BEAT * slower,
            discoveryEverySec: DISCOVERY_BEAT * slower,
            verifierTick: () => runVerifierTick(db, verifier),
            discoveryTick: () => runDiscoveryBatch(db, 1, discovery),
          });
          db.close();
          db = openFileDb(path);
          fleet.reopen(db);
          ages.push(verifierAges(db).united);
        }
      };

      const refusedAt = T0 + 6 * HOUR;
      await run(T0, refusedAt, 6 * HOUR);
      const before = verdicts(db);
      const lastReading = readSourceState(db, "united_site", "UA")?.lastSuccessAt as number;

      site.refuses = true;
      const answersAt = refusedAt + 4 * DAY;
      await run(refusedAt, refusedAt + 9 * HOUR, HOUR);
      await run(refusedAt + 9 * HOUR, answersAt, HOUR, 4);

      // At most the first six hours go at the ordinary pace, and from then on
      // it is one try in any 24 hours, over both jobs and every restart.
      const slowed = Math.ceil(lastReading / 1000) + 7 * HOUR;
      const later = within(site.tries, slowed, answersAt);
      expect(later.length).toBeGreaterThanOrEqual(2);
      expect(busiestDay(later)).toBe(1);
      expect(verdicts(db)).toEqual(before);

      // The daily pace itself never makes the verifier look stopped. Both jobs
      // stopped for a day and a half do.
      expect(ages.length).toBeGreaterThan(90);
      expect(Math.max(...ages)).toBeLessThan(1);
      setSystemTime(new Date((later[later.length - 1] + 36 * HOUR) * 1000));
      expect(verifierAges(db).united).toBeGreaterThan(11);

      // The site answers again: the next daily try finds out by itself.
      site.refuses = false;
      const doneAt = answersAt + 2.5 * DAY;
      await run(answersAt, doneAt, 6 * HOUR);
      const after = within(site.tries, answersAt, doneAt);
      expect(after[0] - later[later.length - 1]).toBeLessThanOrEqual(DAY + 5 * 60);
      expect(unitedRefusesUs(db, doneAt * 1000)).toBe(false);

      // Many came due in the meantime, and none of them starts a rush.
      expect(after.length).toBeGreaterThan(100);
      expect(most(within(after, answersAt, after[0] + DAY), HOUR)).toBeLessThanOrEqual(
        UNITED_RECONFIRM_HOURLY_PACE
      );
      const firstDay = within(after, answersAt, after[0] + DAY);
      const gaps = firstDay.slice(1).map((t, i) => t - firstDay[i]);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(DAY / UNITED_DAILY_CHECK_BUDGET - 1);
      expect(busiestDay(after)).toBeLessThanOrEqual(UNITED_DAILY_CHECK_BUDGET);
      // By the end every listed plane has been read again, but for the ones the
      // daily tries failed on: a failed check waits its usual two to four days.
      const unread = db
        .query(
          `SELECT COUNT(*) AS n FROM starlink_planes sp WHERE NOT EXISTS (
             SELECT 1 FROM starlink_verification_log v
             WHERE v.tail_number = sp.TailNumber AND v.has_starlink = 1 AND v.checked_at >= ?)`
        )
        .get(answersAt) as { n: number };
      expect(unread.n).toBeLessThanOrEqual(later.length);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a disputed tail does not take the daily check day after day", async () => {
    const db = makeFreshDb();
    setSystemTime(new Date(T0 * 1000));
    const fleet = seedFleet(db, T0, {
      equipped: 20,
      unequipped: 0,
      noFlightEvery: 0,
      lastReadHoursAgo: [100, 160],
    });
    const disputed = fleet.equipped[7];
    db.query("UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = ?").run(
      disputed
    );
    const { site, verifier } = siteFor(fleet);
    site.refuses = true;
    refusedSince(db, T0 * 1000);
    await runClock({
      db,
      fleet,
      fromSec: T0,
      toSec: T0 + 5 * DAY,
      verifierEverySec: 10 * 60,
      discoveryEverySec: DAY,
      verifierTick: () => runVerifierTick(db, verifier),
      discoveryTick: async () => {},
    });
    const asked = fleet.checks.map((c) => c.tail);
    expect(asked.length).toBeGreaterThanOrEqual(4);
    expect(new Set(asked).size).toBe(asked.length);
  }, 30_000);

  test("a fault of a few hours slows nothing", async () => {
    const runs: number[][] = [];
    for (const fault of [false, true]) {
      const db = makeFreshDb();
      setSystemTime(new Date(T0 * 1000));
      const fleet = seedFleet(db, T0, { equipped: 100, unequipped: 40, dueWithinDays: 2 });
      const { site, verifier, discovery } = siteFor(fleet);
      for (let h = 0; h < 18; h++) {
        site.refuses = fault && h >= 6 && h < 9;
        await runClock({
          db,
          fleet,
          fromSec: T0 + h * HOUR,
          toSec: T0 + (h + 1) * HOUR,
          verifierEverySec: VERIFIER_BEAT,
          discoveryEverySec: DISCOVERY_BEAT,
          verifierTick: () => runVerifierTick(db, verifier),
          discoveryTick: () => runDiscoveryBatch(db, 1, discovery),
        });
        expect(unitedRefusesUs(db)).toBe(false);
      }
      runs.push(site.tries);
    }
    const [calm, faulty] = runs;
    // The failed checks are made again, so there are never fewer.
    expect(faulty.length).toBeGreaterThanOrEqual(calm.length);
  }, 30_000);
});

describe("the budget while united.com refuses us", () => {
  const NOW = T0 * 1000;

  test("the checks of the day before the refusal was recognised count", () => {
    const db = makeFreshDb();
    for (let i = 0; i < 90; i++) {
      expect(claimUnitedCheck(db, "settle", NOW - 6 * HOUR_MS + i * 4 * MIN_MS)).toBe(true);
    }
    refusedSince(db, NOW);
    for (const cls of ["settle", "reconfirm", "sighted"] as const) {
      expect(claimUnitedCheck(db, cls, NOW)).toBe(false);
      expect(claimUnitedCheck(db, cls, NOW + 17 * HOUR_MS)).toBe(false);
    }
    const free = NOW + 24 * HOUR_MS;
    expect(unitedBudgetState(db, free).open).toEqual({ settle: true, reconfirm: true });
    expect(claimUnitedCheck(db, "reconfirm", free)).toBe(true);
    expect(unitedBudgetState(db, free).open).toEqual({ settle: false, reconfirm: false });
  });

  test("a run a person forces is still made, and takes the day's try", () => {
    const db = makeFreshDb();
    refusedSince(db, NOW);
    expect(claimUnitedCheck(db, "manual", NOW)).toBe(true);
    expect(claimUnitedCheck(db, "settle", NOW + 23 * HOUR_MS)).toBe(false);
    expect(claimUnitedCheck(db, "manual", NOW + 23 * HOUR_MS)).toBe(true);
  });

  test("the day after an answer keeps an even pace, and then the ordinary gates do", () => {
    const db = makeFreshDb();
    refusedSince(db, NOW);
    expect(claimUnitedCheck(db, "settle", NOW)).toBe(true);
    recordSourceSuccess(db, "united_site", "UA", NOW + 5000);

    const open = (ms: number) => unitedBudgetState(db, NOW + ms).open;
    expect(open(3 * MIN_MS)).toEqual({ settle: false, reconfirm: false });
    expect(open(5 * MIN_MS)).toEqual({ settle: true, reconfirm: false });
    expect(open(8 * MIN_MS)).toEqual({ settle: true, reconfirm: true });

    const nextDay = 24 * HOUR_MS;
    expect(claimUnitedCheck(db, "settle", NOW + nextDay)).toBe(true);
    expect(open(nextDay + 1000)).toEqual({ settle: true, reconfirm: true });
  });

  test("the limit gauge says which ceiling is in force", () => {
    const db = makeFreshDb();
    const limits: number[] = [];
    const spy = spyOn(metrics, "gauge").mockImplementation((name, value) => {
      if (name === "united_check.budget_limit") limits.push(value);
    });
    try {
      unitedBudgetState(db, NOW);
      refusedSince(db, NOW);
      unitedBudgetState(db, NOW);
    } finally {
      spy.mockRestore();
    }
    expect(limits).toEqual([UNITED_DAILY_CHECK_BUDGET, 1]);
  });
});

describe("what a failed check counts as", () => {
  const NOW = T0 * 1000;
  // How a refused page load is reported, but for the flight and the call log.
  const TURNED_AWAY =
    "goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://www.united.com/en/us/flightstatus/details/1/2026-12-01/IAH/DEN/UA";
  const JOBS = ["verifier", "discovery"] as const;

  type Answer = Partial<Awaited<ReturnType<Required<VerifyPlaneDeps>["checker"]>>>;

  /** One check by `job` of a site that answers `answer`, and every counter it sent. */
  async function oneCheck(db: Database, job: (typeof JOBS)[number], answer: Answer | Error) {
    setSystemTime(new Date(NOW));
    const fleet = seedFleet(db, T0, {
      equipped: job === "verifier" ? 5 : 0,
      unequipped: job === "discovery" ? 5 : 0,
      noFlightEvery: 0,
      lastReadHoursAgo: [100, 160],
    });
    db.query("UPDATE united_fleet SET next_check_after = ?").run(T0 - 60);
    let asked = 0;
    const deps: Required<VerifyPlaneDeps> = {
      ...fleet[job],
      checker: async (flightNumber, date, origin, destination) => {
        asked++;
        if (answer instanceof Error) throw answer;
        return {
          hasStarlink: null,
          tailNumber: null,
          shipNumber: null,
          aircraftType: null,
          wifiProvider: null,
          flightNumber,
          date,
          origin,
          destination,
          ...answer,
        };
      },
    };
    const sent: Array<{ name: string; tags: Record<string, unknown> }> = [];
    const spy = spyOn(metrics, "increment").mockImplementation((name, tags) => {
      sent.push({ name, tags: { ...tags } });
    });
    try {
      if (job === "verifier") await runVerifierTick(db, deps);
      else await runDiscoveryBatch(db, 1, deps);
    } finally {
      spy.mockRestore();
    }
    expect(asked).toBe(1);
    return {
      checks: sent.filter((s) => s.name === "verification.check").map((s) => s.tags.result),
      refused: sent.filter((s) => s.name === "united_check.refused").map((s) => s.tags),
    };
  }

  /** Refused for a day and more, with the day's one check free again. */
  function refusedForLong(): Database {
    const db = makeFreshDb();
    refusedSince(db, NOW);
    return db;
  }

  for (const job of JOBS) {
    describe(job, () => {
      test("a refusal we know of is counted under its own name, and nowhere as a check", async () => {
        const db = refusedForLong();
        const before = readSourceState(db, "united_site", "UA");
        const { checks, refused } = await oneCheck(db, job, { error: TURNED_AWAY });
        expect(checks).toEqual([]);
        expect(refused).toEqual([{ job, airline: "united" }]);

        // To everything else it is the failed check it always was: the day's
        // one try is spent, the run of failures grows, the log has its row.
        expect(unitedBudgetState(db, NOW + 23 * HOUR_MS).open.settle).toBe(false);
        expect(readSourceState(db, "united_site", "UA")).toMatchObject({
          failuresSinceSuccess: (before?.failuresSinceSuccess ?? 0) + 1,
          lastSuccessAt: before?.lastSuccessAt ?? null,
          lastFailureAt: NOW,
        });
        expect(
          db
            .query(
              "SELECT error, has_starlink FROM starlink_verification_log WHERE error IS NOT NULL"
            )
            .all()
        ).toEqual([{ error: TURNED_AWAY, has_starlink: null }]);
      });

      test("the refusals that begin a spell are failed checks, to the last one", async () => {
        const db = makeFreshDb();
        recordSourceSuccess(db, "united_site", "UA", NOW - 7 * HOUR_MS);
        failChecks(db, STEADY_REFUSAL_FAILURES - 1, NOW - MIN_MS, 20 * MIN_MS);
        expect(await oneCheck(db, job, { error: TURNED_AWAY })).toEqual({
          checks: ["error"],
          refused: [],
        });
        expect(unitedRefusesUs(db, NOW)).toBe(true);
      });

      test("so is a refusal after an answer", async () => {
        const db = refusedForLong();
        recordSourceSuccess(db, "united_site", "UA", NOW - 10 * MIN_MS);
        expect(await oneCheck(db, job, { error: TURNED_AWAY })).toEqual({
          checks: ["error"],
          refused: [],
        });
      });

      const others: Array<[string, Answer | Error]> = [
        ["a page that loads and is not the flight's", { error: "No upcoming flights available" }],
        ["another network error", { error: "goto: net::ERR_NAME_NOT_RESOLVED at https://x" }],
        ["a page load that never ends", { error: "goto: Timeout 30000ms exceeded." }],
        ["a checker that does not come back", new Error("Timeout after 60s")],
        ["a checker that cannot start", new Error(`Process exited with code 1: ${TURNED_AWAY}`)],
      ];
      for (const [what, answer] of others) {
        test(`${what} is a failed check, also while the site refuses us`, async () => {
          expect(await oneCheck(refusedForLong(), job, answer)).toEqual({
            checks: ["error"],
            refused: [],
          });
        });
      }

      test("a page that loads without what we read is counted as it was", async () => {
        const { checks, refused } = await oneCheck(refusedForLong(), job, {});
        expect(checks).toEqual([job === "verifier" ? "tail_unknown" : "error"]);
        expect(refused).toEqual([]);
      });
    });
  }
});

describe("what goes on without a check", () => {
  const TAIL = "N37201";
  const row = (db: Database) =>
    db.query("SELECT * FROM united_fleet WHERE tail_number = ?").get(TAIL) as Record<
      string,
      number | string | null
    >;

  /** One negative tail, due, with the day's try already made. */
  function dueJet(attempts = 0): Database {
    const db = makeFreshDb();
    setSystemTime(new Date(T0 * 1000));
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
         fleet, operated_by, starlink_status, verified_wifi, verified_at, next_check_after,
         check_attempts, last_check_error, airline)
       VALUES (?, 'Boeing 737 MAX 9', 'test', 1, ?, 'mainline', 'United Airlines', 'negative', 'Thales',
         ?, ?, ?, ?, 'UA')`
    ).run(TAIL, T0, T0 - 9 * DAY, T0 - 60, attempts, attempts ? "No upcoming flights" : null);
    refusedSince(db, T0 * 1000);
    claimUnitedCheck(db, "manual", T0 * 1000 - HOUR_MS);
    return db;
  }

  test("a jet leaving its fit line is still noticed, and nothing is written about its Wi-Fi", async () => {
    const db = dueJet(4);
    const before = row(db);
    const ferry = {
      flight_number: "UA3875",
      departure_airport: "KMLB",
      arrival_airport: "KIAH",
      departure_time: T0 + 3 * HOUR,
      arrival_time: T0 + 5 * HOUR,
    };
    const revenue = {
      flight_number: "UA1201",
      departure_airport: "KIAH",
      arrival_airport: "KDEN",
      departure_time: T0 + 9 * HOUR,
      arrival_time: T0 + 11 * HOUR,
    };
    let checks = 0;
    const deps: VerifyPlaneDeps = {
      checker: async () => {
        checks++;
        throw new Error("no check may be made");
      },
      getFlights: async (_tail, onFlights) => {
        onFlights?.([ferry, revenue]);
        return {
          forVerification: {
            flightNumber: "1201",
            date: "2026-12-01",
            origin: "IAH",
            destination: "DEN",
          },
          allFlights: [ferry, revenue],
        };
      },
    };
    await runDiscoveryBatch(db, 1, deps);

    const after = row(db);
    expect(checks).toBe(0);
    expect(after.shop_exit_station).toBe("MLB");
    expect(after.shop_exit_at).toBe(ferry.departure_time);
    for (const col of ["starlink_status", "verified_wifi", "verified_at"]) {
      expect(after[col]).toBe(before[col]);
    }
    expect(db.query("SELECT COUNT(*) AS n FROM starlink_verification_log").get()).toEqual({ n: 0 });
    // The next lookup comes at the usual pace, and no failed look is added.
    expect(after.next_check_after as number).toBeGreaterThan(T0 + DAY / 2);
    expect(after.check_attempts).toBe(4);

    // Its check is still owed: it is due once the site answers, and only once.
    const answeredAt = T0 + HOUR;
    setSystemTime(new Date(answeredAt * 1000));
    recordSourceSuccess(db, "united_site", "UA", answeredAt * 1000);
    claimUnitedCheck(db, "manual");
    await runDiscoveryBatch(db, 1, deps);
    expect(row(db).next_check_after).toBe(answeredAt);
    db.query("UPDATE united_fleet SET next_check_after = ?").run(answeredAt + DAY);
    await runDiscoveryBatch(db, 1, deps);
    expect(row(db).next_check_after).toBe(answeredAt + DAY);
    expect(checks).toBe(0);
  });

  test("a page naming a tail queues it again only once the site answers", () => {
    const db = dueJet();
    const later = T0 + 3 * DAY;
    db.query("UPDATE united_fleet SET next_check_after = ?").run(later);
    requeueNamedTail(db, TAIL, undefined, T0);
    expect(row(db).next_check_after).toBe(later);

    recordSourceSuccess(db, "united_site", "UA", T0 * 1000);
    requeueNamedTail(db, TAIL, undefined, T0);
    expect(row(db).next_check_after).toBe(T0);
  });

  test("the verifier's age counts from when the daily check is due, for United alone", () => {
    const db = makeFreshDb();
    setSystemTime(new Date(T0 * 1000));
    const checkedAgo = (hours: number) => {
      db.query("DELETE FROM starlink_verification_log").run();
      for (const airline of ["UA", "AS"]) {
        db.query(
          `INSERT INTO starlink_verification_log (tail_number, source, checked_at, error, airline)
           VALUES ('N1', 'test', ?, 'x', ?)`
        ).run(T0 - hours * HOUR, airline);
      }
      return verifierAges(db);
    };
    expect(checkedAgo(23)).toEqual({ alaska: 23, united: 23 });
    refusedSince(db, T0 * 1000);
    expect(checkedAgo(0)).toEqual({ alaska: 0, united: 0 });
    expect(checkedAgo(23)).toEqual({ alaska: 23, united: 0 });
    expect(checkedAgo(31)).toEqual({ alaska: 31, united: 7 });
  });
});
