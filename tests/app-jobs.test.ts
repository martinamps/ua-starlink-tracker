/**
 * The jobs that run on the app's own functions, built the way server.ts
 * builds them (appJobs(db, createApp(db), …)) and run one tick at a time.
 * Each test asserts what the tick leaves behind, so a job handed the wrong
 * function fails here: from 9 to 10 Dec 2026 the hourly flight-answer pass got
 * app.ts's own datedAnswer (the dated page's answer) in place of answer-key's,
 * dated no page for a day, and every test that called the pass's helper with
 * a function of its own choosing passed.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { updateFlights } from "../src/database/database";
import { NOTICE_SWITCH_KEY } from "../src/database/flight-notice";
import { unixNow } from "../src/database/sql/windows";
import { type AppJobOptions, appJobs } from "../src/scripts/app-jobs";
import { type IndexNowDeps, createIndexNow, ensureIndexNowKey } from "../src/scripts/indexnow";
import { HOME_WARM_WITHIN_SEC, createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import type { JobOptions } from "../src/utils/job-runner";
import { b64url } from "../src/utils/web-push";
import { addFleet, addPlane, makeFreshDb, makeSyntheticDb, openSnapshot } from "./helpers";

const UA = SITES.united.canonicalHost;
const tick = { isCurrent: () => true };

function jobsOf(db: Database, opts: AppJobOptions = { indexNowKey: null }) {
  const app = createApp(db);
  const jobs = new Map(appJobs(db, app, opts).map((j) => [j.name, j]));
  const run = async (name: string) => (jobs.get(name) as JobOptions).run(tick);
  return { app, jobs, run };
}

const opened: Database[] = [];
const track = (db: Database) => {
  opened.push(db);
  return db;
};
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

describe("the set", () => {
  test("each job once; IndexNow's only with a key", () => {
    const db = track(makeFreshDb());
    const without = appJobs(db, createApp(db), { indexNowKey: null }).map((j) => j.name);
    expect(without).toEqual([
      "flight_notice_sender",
      "planner_warm",
      "home_warm",
      "flight_answer_watch",
    ]);
    const withKey = appJobs(db, createApp(db), {
      indexNowKey: "k".repeat(32),
      indexNow: () => ({ announceNewTails: async () => {}, announceFactChanges: async () => {} }),
    }).map((j) => j.name);
    expect(withKey).toEqual([...without, "indexnow_new_tails"]);
    for (const j of appJobs(db, createApp(db), { indexNowKey: null })) {
      expect(j.intervalMs).toBeGreaterThan(0);
    }
  });
});

describe("flight_answer_watch", () => {
  test("stores the dated answer and dates the page when the same leg's plane turns", async () => {
    const db = track(makeSyntheticDb());
    addPlane(db, "N11111", "Starlink");
    addPlane(db, "N22222", "Thales");
    const departs = unixNow() + 86400;
    const fly = (tail: string) =>
      updateFlights(db, tail, [
        {
          flight_number: "UA123",
          departure_airport: "SFO",
          arrival_airport: "EWR",
          departure_time: departs,
          arrival_time: departs + 5 * 3600,
        },
      ]);
    const stored = () =>
      db
        .query(
          "SELECT dated_answer, changed_at FROM flight_page_answers WHERE airline = 'UA' AND flight_number = 'UA123'"
        )
        .get() as { dated_answer: string | null; changed_at: number | null };
    const { run } = jobsOf(db);

    fly("N11111");
    await run("flight_answer_watch");
    // The page's own datedAnswer stored nothing here: this is what froze the dates.
    expect(JSON.parse(stored().dated_answer ?? "null")?.legs).toEqual({
      "SFO-EWR": expect.any(Array),
    });
    expect(stored().changed_at).toBeNull();

    fly("N22222");
    updateFlights(db, "N11111", []);
    const before = unixNow();
    await run("flight_answer_watch");
    expect(stored().changed_at).toBeGreaterThanOrEqual(before);
  });
});

describe("flight_notice_sender", () => {
  test("decides with the dated page's answer and posts the notice", async () => {
    const db = track(makeFreshDb());
    const now = unixNow();
    const dep = Math.floor((now + 2 * 86400) / 86400) * 86400 + 12 * 3600;
    const date = airportLocalDate("DEN", dep) as string;
    addPlane(db, "N37502", "Starlink", { aircraft: "Boeing 737 MAX 8" });
    addFleet(db, "N37502", "confirmed", {
      aircraftType: "Boeing 737 MAX 8",
      verifiedWifi: "Starlink",
    });
    updateFlights(db, "N37502", [
      {
        flight_number: "UA1492",
        departure_airport: "DEN",
        arrival_airport: "SFO",
        departure_time: dep,
        arrival_time: dep + 7200,
      },
    ]);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(NOTICE_SWITCH_KEY);
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const p256dh = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
    const auth = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const endpoint = "https://fcm.googleapis.com/fcm/send/app-jobs-browser";
    db.query(
      `INSERT INTO flight_notice_subscriptions
         (endpoint, p256dh, auth, airline, flight_number, dep_date, confirmed, recheck, created_at, expires_at)
       VALUES (?, ?, ?, 'UA', 'UA1492', ?, 1, 1, ?, ?)`
    ).run(endpoint, p256dh, auth, date, now, dep + 86400);

    const posted: string[] = [];
    const pushFetch = (async (url: string | URL | Request) => {
      posted.push(String(url));
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const { run } = jobsOf(db, { indexNowKey: null, pushFetch });
    await run("flight_notice_sender");

    expect(posted).toEqual([endpoint]);
    const row = db.query("SELECT told, pending FROM flight_notice_subscriptions").get() as {
      told: string;
      pending: string | null;
    };
    expect(JSON.parse(row.told)).toMatchObject({ DEN: { tail: "N37502", starlink: true } });
    expect(row.pending).toBeNull();
  });
});

describe("the warm-ups", () => {
  test("planner_warm warms the app's own planner: right after, nothing is due", async () => {
    const { app, run } = jobsOf(track(openSnapshot()));
    await run("planner_warm");
    for (const pass of await app.warmPlanner()) expect(pass.rebuilt).toEqual([]);
  });

  test("home_warm warms the app's own home reads: right after, nothing is due", async () => {
    const { app, run } = jobsOf(track(openSnapshot()));
    await run("home_warm");
    const again = await app.warmHome(HOME_WARM_WITHIN_SEC);
    expect(again.length).toBeGreaterThan(0);
    for (const site of again) expect(site.rebuilt).toEqual([]);
  });
});

describe("indexnow_new_tails", () => {
  test("submits through the app's own dispatch and fixed pages: a new tail's page goes", async () => {
    const db = track(makeFreshDb());
    const list = (tail: string) => {
      addPlane(db, tail, "Starlink");
      addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink" });
    };
    list("N501GJ");
    const clock = Date.parse("2026-11-25T12:00:00Z");
    db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
      new Date(clock).toISOString()
    );
    const key = ensureIndexNowKey(db, {}) as string;
    const sent: Array<{ host: string; urlList: string[] }> = [];
    let given: IndexNowDeps | undefined;
    const { app, run } = jobsOf(db, {
      indexNowKey: key,
      indexNow: (deps) => {
        given = deps;
        return createIndexNow({
          ...deps,
          endpoint: "https://engine.invalid/indexnow",
          now: () => clock,
          fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
            sent.push(JSON.parse(String(init?.body)));
            return new Response("", { status: 200 });
          }) as unknown as typeof fetch,
        });
      },
    });
    expect(given?.db).toBe(db);
    expect(given?.key).toBe(key);
    expect(given?.dispatch).toBe(app.dispatch);
    expect(given?.fixedPages).toBe(app.fixedSitemapPages);

    await run("indexnow_new_tails");
    expect(sent).toEqual([]);
    list("N502GJ");
    await run("indexnow_new_tails");
    const own = sent
      .filter((s) => s.host === UA)
      .flatMap((s) => s.urlList.map((u) => new URL(u).pathname));
    expect(own).toContain("/fleet/N502GJ");
    expect(own).not.toContain("/fleet/N501GJ");
  });
});
