/**
 * IndexNow: a newly listed tail leads to one capped submission of the pages
 * that changed, to a stand-in engine. Nothing here reaches a real endpoint:
 * every submitter is built with the stand-in's address.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  ROLLOUT_TIMELINES,
  type RolloutTimeline,
} from "../src/airlines/rollout-facts";
import { COUNTERS, metrics } from "../src/observability/metrics";
import {
  DAILY_URL_CAP,
  EDIT_TAIL_FLOOR,
  FACT_PAGES_PER_PASS,
  FACT_TAIL_RESERVE,
  FIXED_PAGES_PER_LOOK,
  FIXED_PAGE_RECHECK_SEC,
  FLIGHT_DAILY_CAP,
  FLIGHT_PAGES_PER_PASS,
  type IndexNow,
  NEW_PAGE_TAIL_RESERVE,
  OWN_SITE_TAIL_RESERVE,
  TAKEN_BACK_RECHECK_SEC,
  WAITING_MAX_AGE_SEC,
  WAITING_MAX_TAILS,
  announceFlightPages,
  createIndexNow,
  ensureIndexNowKey,
  factChangePages,
  factPrints,
  indexNowOn,
  pingFirstRead,
  pingIndexNow,
  readIndexNowKey,
  yieldingRoom,
} from "../src/scripts/indexnow";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  makeFreshDb,
  openFileDb,
  openSnapshot,
  rememberReads,
  req,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const KEY_SHAPE = /^[A-Za-z0-9-]{8,128}$/;

interface Submission {
  host: string;
  key: string;
  urlList: string[];
  contentType: string | null;
}

let engine: ReturnType<typeof Bun.serve>;
let endpoint: string;
let received: Submission[] = [];
let answer: { status: number; headers?: Record<string, string>; delayMs?: number } = {
  status: 200,
};
/** Per-host answers that win over `answer`: one site failing, another not. */
let statusFor: Record<string, number> = {};

const counted: Array<Record<string, unknown>> = [];
const originalIncrement = metrics.increment;

beforeAll(() => {
  engine = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Omit<Submission, "contentType">;
      received.push({ ...body, contentType: request.headers.get("content-type") });
      if (answer.delayMs) await Bun.sleep(answer.delayMs);
      return new Response("", {
        status: statusFor[body.host] ?? answer.status,
        headers: answer.headers,
      });
    },
  });
  endpoint = `http://127.0.0.1:${engine.port}/indexnow`;
  metrics.increment = (name, tags) => {
    if (name === COUNTERS.VENDOR_REQUEST && tags?.vendor === "indexnow") counted.push({ ...tags });
  };
});

afterAll(() => {
  metrics.increment = originalIncrement;
  engine.stop(true);
});

let db: Database;
let app: ReturnType<typeof createApp>;
let key: string;
let clock: number;
let indexNow: IndexNow;

const minutes = (n: number) => {
  clock += n * 60_000;
};

/** A listed, observed United tail whose page serves and indexes. */
function listUnited(tail: string, aircraft = "Boeing 737-900") {
  addPlane(db, tail, "Starlink", { aircraft });
  addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", aircraftType: aircraft });
}

function build(overrides: Partial<Parameters<typeof createIndexNow>[0]> = {}) {
  return createIndexNow({
    db,
    key,
    dispatch: app.dispatch,
    endpoint,
    now: () => clock,
    timeoutMs: 2000,
    ...overrides,
  });
}

beforeEach(() => {
  received = [];
  counted.length = 0;
  answer = { status: 200 };
  statusFor = {};
  clock = Date.parse("2026-11-25T12:00:00Z");
  db = makeFreshDb();
  listUnited("N501GJ");
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date(clock).toISOString()
  );
  key = ensureIndexNowKey(db, {}) as string;
  app = createApp(db);
  indexNow = build();
});

afterEach(() => db.close());

const forHost = (host: string) => received.filter((s) => s.host === host);
const pathsFor = (host: string) =>
  forHost(host).flatMap((s) => s.urlList.map((u) => u.slice(`https://${host}`.length)));

/** The `message` of each INFO line logged while `run` runs. */
async function logged(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines.flatMap((l) => {
    try {
      const m = (JSON.parse(l) as { message?: unknown }).message;
      return typeof m === "string" ? [m] : [];
    } catch {
      return [];
    }
  });
}
const SUBMITTED =
  /^IndexNow: (\d+) page\(s\) submitted for (\S+?)(?: \(engine answered (\d+)\))?(?:: (.+))?$/;

describe("the key", () => {
  test("is made once, kept in the database, and has the protocol's shape", () => {
    expect(key).toMatch(KEY_SHAPE);
    expect(ensureIndexNowKey(db, {})).toBe(key);
    expect(readIndexNowKey(db, {})).toBe(key);
    const other = makeFreshDb();
    expect(ensureIndexNowKey(other, {})).not.toBe(key);
    other.close();
  });

  test("a deployment's own INDEXNOW_KEY wins, unless it is not a key", () => {
    expect(readIndexNowKey(db, { INDEXNOW_KEY: "abcdef0123456789" })).toBe("abcdef0123456789");
    for (const bad of [
      "short",
      "has space 12345",
      "../../etc/passwd",
      "a".repeat(129),
      "k<y>12345",
    ]) {
      expect(readIndexNowKey(db, { INDEXNOW_KEY: bad }), bad).toBe(key);
    }
  });

  test("an INDEXNOW_KEY of the wrong shape is warned about once, and never printed", () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const cases: Array<[string, RegExp]> = [
        ["sh0rt", /shorter than 8/],
        ["a".repeat(129), /longer than 128/],
        ["k<y>12345_secret", /other than letters, digits and hyphens/],
        ["abcdef0123456789\n", /whitespace/],
      ];
      for (const [bad, cause] of cases) {
        lines.length = 0;
        expect(ensureIndexNowKey(db, { INDEXNOW_KEY: bad })).toBe(key);
        const warned = lines.filter((l) => l.includes("INDEXNOW_KEY"));
        expect(warned.length, bad).toBe(1);
        expect(JSON.parse(warned[0]).level).toBe("warn");
        expect(warned[0]).toMatch(cause);
        expect(warned[0]).toContain("falling back");
        expect(warned[0].includes(bad.trim()), bad).toBe(false);
        expect(warned[0].includes(key)).toBe(false);
      }
      lines.length = 0;
      expect(ensureIndexNowKey(db, { INDEXNOW_KEY: "abcdef0123456789" })).toBe("abcdef0123456789");
      expect(ensureIndexNowKey(db, {})).toBe(key);
      expect(ensureIndexNowKey(db, { INDEXNOW_KEY: "" })).toBe(key);
      expect(ensureIndexNowKey(db, { INDEXNOW_KEY: "short", INDEXNOW_DISABLED: "1" })).toBeNull();
      expect(lines.filter((l) => l.includes("INDEXNOW_KEY"))).toEqual([]);
    } finally {
      console.error = original;
    }
  });

  test("reading never writes: a readonly database with no key has none", () => {
    const snapshot = openSnapshot();
    expect(readIndexNowKey(snapshot, {})).toBeNull();
    snapshot.close();
  });

  test("the key file is served on every live site and matches the key", async () => {
    for (const host of [UA, HUB, AS]) {
      const res = await app.dispatch(req(`/${key}.txt`, host));
      expect(res.status, host).toBe(200);
      expect(res.headers.get("content-type"), host).toContain("text/plain");
      expect(await res.text(), host).toBe(key);
    }
  });

  test("no other address answers as a key file", async () => {
    for (const path of [`/${key}x.txt`, `/x${key}.txt`, `/${key}`, `/${key}.txt/`, "/.txt"]) {
      expect((await app.dispatch(req(path, UA))).status, path).toBe(404);
    }
  });

  test("the key is never a route metric tag", () => {
    expect(app.routeTags.filter((t) => t.includes(key))).toEqual([]);
    expect(Object.keys(app.routes).filter((r) => r.includes(key))).toEqual([]);
  });
});

describe("the switch", () => {
  const saved = process.env.INDEXNOW_DISABLED;
  afterEach(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, "INDEXNOW_DISABLED");
    else process.env.INDEXNOW_DISABLED = saved;
  });

  test("on only in production with jobs enabled", () => {
    expect(indexNowOn({ NODE_ENV: "production" })).toBe(true);
    expect(indexNowOn({})).toBe(false);
    expect(indexNowOn({ NODE_ENV: "development" })).toBe(false);
    expect(indexNowOn({ NODE_ENV: "test" })).toBe(false);
    expect(indexNowOn({ NODE_ENV: "production", DISABLE_JOBS: "1" })).toBe(false);
    expect(indexNowOn({ NODE_ENV: "production", INDEXNOW_DISABLED: "1" })).toBe(false);
  });

  test("off for 1 or true in any case; anything else leaves it on", () => {
    for (const value of ["1", "true", "TRUE", "True", " true ", " 1\n"]) {
      expect(indexNowOn({ NODE_ENV: "production", INDEXNOW_DISABLED: value }), value).toBe(false);
      expect(readIndexNowKey(db, { INDEXNOW_DISABLED: value }), value).toBeNull();
    }
    for (const value of ["", "0", "false", "no", "off", "11", "truthy"]) {
      expect(indexNowOn({ NODE_ENV: "production", INDEXNOW_DISABLED: value }), value).toBe(true);
    }
  });

  test("off: no key is made or read, and the key file is gone", async () => {
    const off = { NODE_ENV: "production", INDEXNOW_DISABLED: "1" };
    const fresh = makeFreshDb();
    expect(ensureIndexNowKey(fresh, off)).toBeNull();
    expect(readIndexNowKey(fresh, {})).toBeNull();
    fresh.close();
    expect(readIndexNowKey(db, off)).toBeNull();
    expect(readIndexNowKey(db, { ...off, INDEXNOW_KEY: "abcdef0123456789" })).toBeNull();

    process.env.INDEXNOW_DISABLED = "1";
    const offApp = createApp(db);
    expect((await offApp.dispatch(req(`/${key}.txt`, UA))).status).toBe(404);
  });

  test("this process never activated a submitter, so a ping sends nothing", async () => {
    pingIndexNow("UA", ["/", "/fleet"]);
    expect(await announceFlightPages("UA", ["UA1"])).toBe("noop");
    await Bun.sleep(50);
    expect(received).toEqual([]);
  });
});

describe("a newly listed tail", () => {
  test("the first look records the list and submits nothing", async () => {
    await indexNow.announceNewTails();
    expect(received).toEqual([]);
    expect(counted).toEqual([]);
  });

  test("leads to one submission per live site, of that site's changed pages", async () => {
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();

    expect(forHost(UA).length).toBe(1);
    expect(forHost(HUB).length).toBe(1);
    expect(received.length).toBe(2);
    for (const s of received) {
      expect(s.key).toBe(key);
      expect(s.contentType).toContain("application/json");
      expect(s.urlList.length).toBeGreaterThan(0);
      expect(s.urlList.length).toBeLessThan(10);
      for (const u of s.urlList) expect(u.startsWith(`https://${s.host}/`), u).toBe(true);
      expect(new Set(s.urlList).size).toBe(s.urlList.length);
    }
    const own = pathsFor(UA);
    expect(own).toContain("/");
    expect(own).toContain("/fleet");
    expect(own).toContain("/fleet/N502GJ");
    expect(own).toContain("/newly-equipped");
    expect(own).toContain("/feed.xml");
    // The tail that was already listed is not news.
    expect(own).not.toContain("/fleet/N501GJ");
    const hub = pathsFor(HUB);
    expect(hub).toContain("/");
    expect(hub.filter((p) => p.startsWith("/fleet/"))).toEqual([]);

    expect(counted.map((t) => t.status)).toEqual(["success", "success"]);
    for (const t of counted)
      expect(t).toEqual({ vendor: "indexnow", type: "ping", airline: "united", status: "success" });
  });

  test("every submitted address is one the site serves, 200 and indexable", async () => {
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    for (const s of received) {
      for (const u of s.urlList) {
        const res = await app.dispatch(req(new URL(u).pathname, s.host));
        expect(res.status, u).toBe(200);
        expect(await res.text(), u).not.toMatch(/<meta name="robots" content="[^"]*noindex/);
      }
    }
  });

  test("is announced once: a second look sends nothing more", async () => {
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    const after = received.length;
    minutes(30);
    await indexNow.announceNewTails();
    await indexNow.announceNewTails();
    expect(received.length).toBe(after);
  });

  test("a tail that leaves the list and returns is not news again", async () => {
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    const after = received.length;
    db.query("DELETE FROM starlink_planes WHERE TailNumber = 'N502GJ'").run();
    minutes(30);
    await indexNow.announceNewTails();
    addPlane(db, "N502GJ", "Starlink");
    minutes(30);
    await indexNow.announceNewTails();
    expect(received.length).toBe(after);
  });

  test("a restart remembers what was announced and what was sent", async () => {
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    const after = received.length;
    await build().announceNewTails();
    expect(received.length).toBe(after);
  });

  test("a bulk import names a few tail pages, not all of them", async () => {
    await indexNow.announceNewTails();
    for (let i = 0; i < 30; i++) listUnited(`N6${String(i).padStart(2, "0")}UA`);
    await indexNow.announceNewTails();
    expect(forHost(UA).length).toBe(1);
    expect(forHost(UA)[0].urlList.length).toBeLessThan(12);
  });
});

describe("a missed announcement is made up", () => {
  const tailPage = (tail: string) => `/fleet/${tail}`;
  const timesSent = (host: string, path: string) => pathsFor(host).filter((p) => p === path).length;
  const waitingTails = () =>
    (
      JSON.parse(
        (
          db.query("SELECT value FROM meta WHERE key = 'UA:indexnowWaiting'").get() as {
            value: string;
          } | null
        )?.value ?? "[]"
      ) as Array<{ tail: string }>
    ).map((w) => w.tail);
  /** Passes five minutes apart, as the job runs them. */
  async function passes(n: number, instance: IndexNow = indexNow) {
    for (let i = 0; i < n; i++) {
      minutes(5);
      await instance.announceNewTails();
    }
  }
  /** The most addresses `host` was sent inside any 24 hours. */
  function worstDay(host: string, sentAt: Array<[string, number]>): number {
    const times = sentAt.filter(([h]) => h === host).map(([, at]) => at);
    return Math.max(
      0,
      ...times.map((t) => times.filter((u) => u >= t && u < t + 86_400_000).length)
    );
  }

  test("first seen at the day's cap: sent whole once there is room, once", async () => {
    await indexNow.announceNewTails();
    const filler = Array.from({ length: DAILY_URL_CAP }, (_, i): [string, number] => [
      `https://${UA}/filler-${i}`,
      Math.floor(clock / 1000),
    ]);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)").run(
      JSON.stringify({ sent: filler })
    );
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(forHost(UA)).toEqual([]);
    expect(forHost(HUB).length).toBe(1);
    expect(counted.map((t) => t.status)).toEqual(["shed", "success"]);
    expect(waitingTails()).toEqual(["N502GJ"]);

    // Still full an hour short of a day later.
    minutes(23 * 60 - 5);
    await passes(1);
    expect(forHost(UA)).toEqual([]);
    minutes(60);
    await passes(1);
    expect(forHost(UA).length).toBe(1);
    expect(pathsFor(UA)).toContain(tailPage("N502GJ"));
    expect(pathsFor(UA)).toContain("/fleet");
    expect(waitingTails()).toEqual([]);

    await passes(4);
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
    // The hub accepted it the first time and is not told again.
    expect(forHost(HUB).length).toBe(1);
  });

  test("an announcement that only half fits under the cap waits for all of it", async () => {
    await indexNow.announceNewTails();
    const filler = Array.from({ length: DAILY_URL_CAP - 2 }, (_, i): [string, number] => [
      `https://${UA}/filler-${i}`,
      Math.floor(clock / 1000),
    ]);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)").run(
      JSON.stringify({ sent: filler })
    );
    listUnited("N502GJ");
    await passes(3);
    expect(forHost(UA)).toEqual([]);
    minutes(24 * 60);
    await passes(1);
    expect(forHost(UA).length).toBe(1);
    expect(pathsFor(UA)).toContain(tailPage("N502GJ"));
    expect(pathsFor(UA)).toContain("/");
  });

  test("first seen in a 429 pause: sent when the pause ends, once", async () => {
    await indexNow.announceNewTails();
    answer = { status: 429, headers: { "Retry-After": "7200" } };
    expect(await indexNow.submit("UA", ["/methodology"])).toBe("rate_limited");
    answer = { status: 200 };
    received = [];

    listUnited("N502GJ");
    await passes(12);
    expect(forHost(UA)).toEqual([]);
    expect(waitingTails()).toEqual(["N502GJ"]);
    await passes(13);
    expect(forHost(UA).length).toBe(1);
    expect(pathsFor(UA)).toContain(tailPage("N502GJ"));
    await passes(4);
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
    expect(forHost(HUB).length).toBe(1);
  });

  test("answered with a 429 itself: sent after the time the engine asked, once", async () => {
    await indexNow.announceNewTails();
    answer = { status: 429, headers: { "Retry-After": "1800" } };
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(forHost(UA).length).toBe(1);
    expect(forHost(HUB).length).toBe(1);
    answer = { status: 200 };
    received = [];
    await passes(5);
    expect(received).toEqual([]);
    await passes(2);
    expect(forHost(UA).length).toBe(1);
    expect(forHost(HUB).length).toBe(1);
    expect(pathsFor(UA)).toContain(tailPage("N502GJ"));
    await passes(4);
    expect(received.length).toBe(2);
  });

  test("a failed send (refused, unreachable, timed out) is retried, once accepted never again", async () => {
    const failing: Array<[string, () => IndexNow]> = [
      ["500", () => build()],
      ["403", () => build()],
      ["unreachable", () => build({ endpoint: "http://127.0.0.1:1/indexnow" })],
      [
        "thrown",
        () =>
          build({
            fetch: (() => {
              throw new Error("boom");
            }) as unknown as typeof fetch,
          }),
      ],
      ["timeout", () => build({ timeoutMs: 50 })],
    ];
    await indexNow.announceNewTails();
    let n = 0;
    for (const [how, make] of failing) {
      const tail = `N51${n++}GJ`;
      received = [];
      answer =
        how === "500" || how === "403"
          ? { status: Number(how) }
          : how === "timeout"
            ? { status: 200, delayMs: 400 }
            : { status: 200 };
      listUnited(tail);
      minutes(7 * 60);
      await make().announceNewTails();
      expect(waitingTails(), how).toEqual([tail]);

      answer = { status: 200 };
      received = [];
      // Five minutes on the site is still backing off.
      await passes(1);
      expect(received, how).toEqual([]);
      await passes(1);
      expect(timesSent(UA, tailPage(tail)), how).toBe(1);
      expect(forHost(HUB).length, how).toBe(1);
      expect(waitingTails(), how).toEqual([]);
      await passes(4);
      expect(timesSent(UA, tailPage(tail)), how).toBe(1);
      expect(received.length, how).toBe(2);
    }
  });

  test("a restart between the miss and the retry loses nothing", async () => {
    await indexNow.announceNewTails();
    answer = { status: 500 };
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(waitingTails()).toEqual(["N502GJ"]);
    answer = { status: 200 };
    received = [];

    const restarted = build();
    await passes(1, restarted);
    expect(received).toEqual([]);
    await passes(1, build());
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
    expect(forHost(HUB).length).toBe(1);
    await passes(4, build());
    expect(received.length).toBe(2);
  });

  test("one site accepted and the other failed: only the other is retried", async () => {
    await indexNow.announceNewTails();
    statusFor = { [HUB]: 500 };
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(forHost(UA).length).toBe(1);
    expect(forHost(HUB).length).toBe(1);
    statusFor = {};
    await passes(4);
    minutes(7 * 60);
    await passes(2);
    expect(forHost(UA).length).toBe(1);
    expect(forHost(HUB).length).toBe(2);
    expect(waitingTails()).toEqual([]);
  });

  test("tails that pile up while sends fail go out together, oldest named first", async () => {
    await indexNow.announceNewTails();
    answer = { status: 500 };
    const tails = ["N521GJ", "N522GJ", "N523GJ", "N524GJ", "N525GJ", "N526GJ", "N527GJ"];
    for (const tail of tails) {
      listUnited(tail);
      await passes(1);
    }
    expect(waitingTails()).toEqual(tails);
    answer = { status: 200 };
    received = [];
    minutes(7 * 60);
    await passes(1);
    expect(forHost(UA).length).toBe(1);
    const named = pathsFor(UA).filter((p) => /^\/fleet\/N/.test(p));
    expect(named).toEqual(tails.slice(0, 5).map(tailPage));
    expect(waitingTails()).toEqual([]);
    await passes(4);
    expect(forHost(UA).length).toBe(1);
  });

  test("an outage of days stays inside the cap, backs off, and is made up after it", async () => {
    rememberReads(db);
    await indexNow.announceNewTails();
    answer = { status: 500 };
    const sentAt: Array<[string, number]> = [];
    listUnited("N502GJ");
    let seen = 0;
    for (let i = 0; i < 12 * 24 * 3; i++) {
      await passes(1);
      for (const s of received.slice(seen)) for (const _ of s.urlList) sentAt.push([s.host, clock]);
      seen = received.length;
    }
    for (const host of [UA, HUB]) {
      expect(worstDay(host, sentAt), host).toBeLessThanOrEqual(DAILY_URL_CAP);
      // Tries, not one per pass: 864 passes ran.
      expect(forHost(host).length, host).toBeLessThan(30);
      expect(forHost(host).length, host).toBeGreaterThan(3);
    }
    expect(waitingTails()).toEqual(["N502GJ"]);

    answer = { status: 200 };
    const before = received.length;
    minutes(24 * 60);
    await passes(2);
    const made = received.slice(before);
    expect(made.filter((s) => s.host === UA).length).toBe(1);
    expect(made.filter((s) => s.host === HUB).length).toBe(1);
    expect(made.find((s) => s.host === UA)?.urlList).toContain(`https://${UA}/fleet/N502GJ`);
    expect(waitingTails()).toEqual([]);
  });

  test("what waits is bounded: it falls off after the longest wait", async () => {
    await indexNow.announceNewTails();
    answer = { status: 500 };
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(waitingTails()).toEqual(["N502GJ"]);
    clock += (WAITING_MAX_AGE_SEC - 600) * 1000;
    await indexNow.announceNewTails();
    expect(waitingTails()).toEqual(["N502GJ"]);
    clock += 601 * 1000;
    answer = { status: 200 };
    received = [];
    await indexNow.announceNewTails();
    expect(waitingTails()).toEqual([]);
    await passes(3);
    minutes(26 * 60);
    await passes(1);
    expect(received).toEqual([]);
  });

  test("what waits is bounded: past the most that may wait, the newest are not queued", async () => {
    await indexNow.announceNewTails();
    answer = { status: 500 };
    const first: string[] = [];
    for (let i = 0; i < WAITING_MAX_TAILS; i++) first.push(`N8${String(i).padStart(2, "0")}UA`);
    for (const tail of first) listUnited(tail);
    await indexNow.announceNewTails();
    for (let i = 0; i < 25; i++) listUnited(`N9${String(i).padStart(2, "0")}UA`);
    await passes(1);
    expect(waitingTails()).toEqual(first);
    answer = { status: 200 };
    received = [];
    minutes(7 * 60);
    await passes(1);
    expect(forHost(UA).length).toBe(1);
    expect(waitingTails()).toEqual([]);
    // The ones that fell off are not news later either.
    await passes(4);
    expect(forHost(UA).length).toBe(1);
  });

  test("a waiting tail that is off the list keeps waiting and goes out when it is back", async () => {
    await indexNow.announceNewTails();
    answer = { status: 500 };
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    answer = { status: 200 };
    received = [];
    db.query("DELETE FROM starlink_planes WHERE TailNumber = 'N502GJ'").run();
    await passes(12);
    expect(received).toEqual([]);
    expect(waitingTails()).toEqual(["N502GJ"]);
    addPlane(db, "N502GJ", "Starlink", { aircraft: "Boeing 737-900" });
    await passes(1);
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
    await passes(4);
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
  });

  test("the first pass sends nothing for tails already listed, whatever the engine answers", async () => {
    for (const status of [200, 429, 500]) {
      const fresh = makeFreshDb();
      for (const tail of ["N501GJ", "N502GJ", "N503GJ"]) {
        addPlane(fresh, tail, "Starlink", { aircraft: "Boeing 737-900" });
        addFleet(fresh, tail, "confirmed", {
          verifiedWifi: "Starlink",
          aircraftType: "Boeing 737-900",
        });
      }
      answer = { status };
      received = [];
      counted.length = 0;
      const local = createIndexNow({
        db: fresh,
        key,
        dispatch: createApp(fresh).dispatch,
        endpoint,
        now: () => clock,
      });
      await local.announceNewTails();
      answer = { status: 200 };
      for (const wait of [5, 5, 10, 60, 7 * 60, 26 * 60]) {
        minutes(wait);
        await local.announceNewTails();
      }
      expect(received, String(status)).toEqual([]);
      expect(counted, String(status)).toEqual([]);
      expect(
        fresh.query("SELECT value FROM meta WHERE key LIKE '%indexnowWaiting'").all(),
        String(status)
      ).toEqual([]);
      fresh.close();
    }
  });

  test("a list recorded by the earlier job is kept: nothing on it is sent after a deploy", async () => {
    listUnited("N502GJ");
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:indexnowAnnounced', ?)").run(
      JSON.stringify(["N501GJ", "N502GJ"])
    );
    await passes(3);
    expect(received).toEqual([]);
    listUnited("N503GJ");
    await passes(1);
    expect(pathsFor(UA)).toContain(tailPage("N503GJ"));
    expect(pathsFor(UA)).not.toContain(tailPage("N502GJ"));
  });

  test("a broken waiting list in the database is survived", async () => {
    await indexNow.announceNewTails();
    for (const junk of [
      "{not json",
      '{"a":1}',
      '[null, 3, {"tail":5}, {"tail":"N1","at":"x","sites":["united"]}, {"tail":"<script>","at":1,"sites":"united"}]',
      JSON.stringify([
        { tail: "../../api/data", at: Math.floor(clock / 1000), sites: ["united", "nowhere"] },
      ]),
    ]) {
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:indexnowWaiting', ?)").run(
        junk
      );
      minutes(15);
      await indexNow.announceNewTails();
    }
    for (const s of received) {
      for (const u of s.urlList) expect(u, u).not.toMatch(/api|script|\.\./);
    }
    listUnited("N502GJ");
    await passes(3);
    expect(timesSent(UA, tailPage("N502GJ"))).toBe(1);
  });
});

describe("the daily cap", () => {
  test("a site never sends more than the cap in 24 hours, then sends again", async () => {
    await indexNow.announceNewTails();
    for (let i = 0; i < 40; i++) {
      listUnited(`N7${String(i).padStart(2, "0")}UA`);
      minutes(15);
      await indexNow.announceNewTails();
    }
    const sent = (host: string) => forHost(host).reduce((n, s) => n + s.urlList.length, 0);
    expect(sent(UA)).toBe(DAILY_URL_CAP);
    expect(sent(HUB)).toBeLessThanOrEqual(DAILY_URL_CAP);
    expect(counted.some((t) => t.status === "shed")).toBe(true);

    const before = sent(UA);
    minutes(25 * 60);
    listUnited("N799UA");
    await indexNow.announceNewTails();
    expect(sent(UA)).toBeGreaterThan(before);
  });

  test("the same address is not sent twice within ten minutes", async () => {
    expect(await indexNow.submit("UA", ["/", "/fleet/N501GJ"])).toBe("success");
    minutes(5);
    expect(await indexNow.submit("UA", ["/", "/fleet/N501GJ"])).toBe("noop");
    minutes(6);
    expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("success");
    expect(received.map((s) => s.urlList.length)).toEqual([2, 1]);
  });

  test("a send that cannot go renders no page", async () => {
    let renders = 0;
    const counting = build({
      dispatch: (request) => {
        renders++;
        return app.dispatch(request);
      },
    });
    const at = Math.floor(clock / 1000);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)").run(
      JSON.stringify({
        sent: Array.from({ length: DAILY_URL_CAP }, (_, i) => [`https://${UA}/seed-${i}`, at]),
      })
    );
    expect(await counting.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
    expect(renders).toBe(0);
  });
});

describe("a status ping", () => {
  const ping = ["/", "/fleet", "/fleet/N501GJ"];

  test("names the home page and /fleet once a day, the tail's own page each time", async () => {
    expect(await indexNow.submit("UA", ping)).toBe("success");
    minutes(30);
    expect(await indexNow.submit("UA", ping)).toBe("success");
    minutes(30);
    expect(await indexNow.submit("UA", ["/", "/fleet"])).toBe("noop");
    expect(received.map((s) => s.urlList)).toEqual([
      ping.map((p) => `https://${UA}${p}`),
      [`https://${UA}/fleet/N501GJ`],
    ]);

    minutes(24 * 60);
    expect(await indexNow.submit("UA", ["/", "/fleet"])).toBe("success");
    expect(received[2].urlList.length).toBe(2);
  });

  test("a new tail still names them the same day", async () => {
    await indexNow.announceNewTails();
    expect(await indexNow.submit("UA", ping)).toBe("success");
    minutes(30);
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    const announced = forHost(UA).at(-1)?.urlList ?? [];
    expect(announced).toContain(`https://${UA}/`);
    expect(announced).toContain(`https://${UA}/fleet`);
    expect(announced).toContain(`https://${UA}/fleet/N502GJ`);
  });

  test("a ping the engine did not accept does not hold them back", async () => {
    answer = { status: 500 };
    expect(await indexNow.submit("UA", ping)).toBe("error");
    answer = { status: 200 };
    minutes(11);
    expect(await indexNow.submit("UA", ping)).toBe("success");
    expect(received[1].urlList.length).toBe(3);
  });
});

describe("hostile and odd input", () => {
  test("a tail with strange characters never becomes an address", async () => {
    await indexNow.announceNewTails();
    const strange = [
      'N1"><script>alert(1)</script>',
      "N12/../../admin",
      "/evil.example/x",
      "N1 2",
      "N12\nHost: evil.example",
      "N12?x=1",
      "N12#frag",
      "@evil.example",
      "N1%2F..%2F",
      "",
      "N".repeat(5000),
    ];
    for (const tail of strange) addPlane(db, tail, "Starlink");
    listUnited("N502GJ");
    await indexNow.announceNewTails();

    const all = received.flatMap((s) => s.urlList.map((u) => ({ u, host: s.host })));
    expect(all.length).toBeGreaterThan(0);
    for (const { u, host } of all) {
      expect(new URL(u).host, u).toBe(host);
      expect(u, u).not.toMatch(/evil|script|admin|%2F|\s|\?|#|\.\./i);
    }
    expect(pathsFor(UA)).toContain("/fleet/N502GJ");
    expect(pathsFor(UA).filter((p) => p.startsWith("/fleet/N")).length).toBe(1);
  });

  test("a caller's path cannot leave the site or carry a query", async () => {
    const status = await indexNow.submit("UA", [
      "//evil.example/",
      "https://evil.example/",
      "\\\\evil.example\\x",
      "/\\evil.example",
      "fleet",
      "/fleet?utm=1",
      "/fleet#x",
      "/fleet\r\nX: y",
      "/fleet",
    ]);
    expect(status).toBe("success");
    expect(received.length).toBe(1);
    expect(received[0].urlList).toEqual([`https://${UA}/fleet`]);
  });

  test("a page that 404s or is kept out of the index is not submitted", async () => {
    // On the roster, never read: its page serves but is noindex.
    addFleet(db, "N5NEW", "unknown", { verifiedAt: null });
    expect(await indexNow.submit("UA", ["/fleet/N5NEW", "/fleet/N999ZZ", "/no-such-page"])).toBe(
      "noop"
    );
    expect(received).toEqual([]);
  });

  test("a site that is not live is never submitted for", async () => {
    expect(SITES.hawaiian.live).toBe(false);
    expect(SITES.qatar.live).toBe(false);
    await indexNow.announceNewTails();
    addPlane(db, "N380HA", "Starlink", { airline: "HA", aircraft: "Airbus A330-200" });
    addPlane(db, "A7-BEA", "Starlink", { airline: "QR", aircraft: "Boeing 777-300ER" });
    await indexNow.announceNewTails();
    expect(await indexNow.submit("HA", ["/", "/fleet"])).toBe("noop");
    expect(await indexNow.submit("QR", ["/"])).toBe("noop");
    expect(await indexNow.submit("ZZ", ["/"])).toBe("noop");
    const hosts = new Set(received.map((s) => s.host));
    expect(hosts.has(SITES.hawaiian.canonicalHost)).toBe(false);
    expect(hosts.has(SITES.qatar.canonicalHost)).toBe(false);
    for (const host of hosts) expect([UA, HUB, AS]).toContain(host);
  });

  test("a refusal is counted, logged, and not retried by the caller", async () => {
    for (const status of [400, 403, 422, 500]) {
      received = [];
      counted.length = 0;
      answer = { status };
      // Past the longest pause a run of failures can set.
      minutes(7 * 60);
      expect(await indexNow.submit("UA", ["/"]), String(status)).toBe("error");
      expect(received.length, String(status)).toBe(1);
      expect(counted.map((t) => t.status)).toEqual(["error"]);
    }
  });

  test("a 429 quiets the site for as long as the engine asked", async () => {
    answer = { status: 429, headers: { "Retry-After": "7200" } };
    expect(await indexNow.submit("UA", ["/"])).toBe("rate_limited");
    answer = { status: 200 };
    minutes(60);
    expect(await indexNow.submit("UA", ["/fleet"])).toBe("shed");
    // Another site is not paused by it.
    expect(await indexNow.submit("AS", ["/"])).toBe("success");
    minutes(61);
    expect(await indexNow.submit("UA", ["/fleet"])).toBe("success");
    expect(forHost(UA).length).toBe(2);
    expect(counted.map((t) => t.status)).toEqual(["rate_limited", "shed", "success", "success"]);
  });

  test("a 429 with a strange Retry-After still pauses, within bounds", async () => {
    for (const header of ["soon", "-5", "99999999999", ""]) {
      const fresh = makeFreshDb();
      const local = createIndexNow({
        db: fresh,
        key,
        dispatch: app.dispatch,
        endpoint,
        now: () => clock,
      });
      answer = { status: 429, headers: header ? { "Retry-After": header } : {} };
      expect(await local.submit("UA", ["/"]), header).toBe("rate_limited");
      answer = { status: 200 };
      minutes(9);
      expect(await local.submit("UA", ["/fleet"]), header).toBe("shed");
      minutes(24 * 60 + 1);
      expect(await local.submit("UA", ["/fleet"]), header).toBe("success");
      fresh.close();
    }
  });

  test("a slow answer is abandoned at the deadline", async () => {
    answer = { status: 200, delayMs: 1500 };
    const hurried = build({ timeoutMs: 100 });
    const started = Date.now();
    expect(await hurried.submit("UA", ["/"])).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1200);
    expect(counted.map((t) => t.status)).toEqual(["timeout"]);
  });

  test("an engine that cannot be reached changes nothing for the caller", async () => {
    const unreachable = build({ endpoint: "http://127.0.0.1:1/indexnow" });
    expect(await unreachable.submit("UA", ["/"])).toBe("error");
    const throwing = build({
      fetch: (() => {
        throw new Error("boom");
      }) as unknown as typeof fetch,
    });
    minutes(15);
    expect(await throwing.submit("UA", ["/"])).toBe("error");
    await indexNow.announceNewTails();
  });

  test("a broken ledger or announced list in the database is survived", async () => {
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)").run(
      '{"sent":"nope","pausedUntil":"x"'
    );
    expect(await indexNow.submit("UA", ["/"])).toBe("success");
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:indexnowAnnounced', ?)").run(
      "{not json"
    );
    const before = received.length;
    await indexNow.announceNewTails();
    expect(received.length).toBe(before);
  });

  test("a page handler that throws or hangs is treated as not served", async () => {
    const broken = build({
      dispatch: () => {
        throw new Error("render failed");
      },
    });
    expect(await broken.submit("UA", ["/"])).toBe("noop");
    expect(received).toEqual([]);
  });
});

describe("a changed rollout fact", () => {
  // The facts and timelines the submitter sees: copies of the deployed ones,
  // which a test edits the way a deploy would.
  let facts: AirlineFactsEntry[];
  let timelines: Partial<Record<string, RolloutTimeline>>;
  let factsNow: IndexNow;

  const entry = (slug: string) => facts.find((e) => e.slug === slug) as AirlineFactsEntry;
  const addDated = (slug: string, extra: Partial<AirlineFactsEntry["facts"][number]> = {}) =>
    entry(slug).facts.push({
      fact: `A new dated fact for ${slug}.`,
      asOf: "2026-11-26",
      source: { label: "Test", url: `https://example.com/${slug}` },
      ...extra,
    } as AirlineFactsEntry["facts"][number]);

  beforeEach(() => {
    facts = structuredClone(AIRLINE_FACTS);
    timelines = structuredClone(ROLLOUT_TIMELINES);
    factsNow = build({ facts: () => facts, timelines: () => timelines });
  });

  test("the first look records the facts and submits nothing", async () => {
    await factsNow.announceFactChanges();
    minutes(10);
    await factsNow.announceFactChanges();
    expect(received).toEqual([]);
    expect(counted).toEqual([]);
  });

  test("an added dated fact announces the hub timeline and that airline's page, once", async () => {
    await factsNow.announceFactChanges();
    addDated("emirates");
    await factsNow.announceFactChanges();

    expect(received.length).toBe(1);
    expect(pathsFor(HUB)).toEqual(["/timeline", "/airlines/emirates"]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "fact", airline: "all", status: "success" },
    ]);

    minutes(30);
    await factsNow.announceFactChanges();
    await factsNow.announceFactChanges();
    expect(received.length).toBe(1);
  });

  test("an undated fact changes the airline page, not the timeline", async () => {
    await factsNow.announceFactChanges();
    entry("lufthansa").facts.push({
      fact: "A checked fact.",
      accessed: "2026-11-26",
      source: { label: "Test", url: "https://example.com/lh" },
    });
    await factsNow.announceFactChanges();
    expect(pathsFor(HUB)).toEqual(["/airlines/lufthansa"]);
  });

  test("re-reading an undated source (only accessed moves) is not news", async () => {
    const checked = facts.flatMap((e) => e.facts).find((f) => f.accessed);
    expect(checked).toBeDefined();
    await factsNow.announceFactChanges();
    (checked as { accessed: string }).accessed = "2099-01-01";
    await factsNow.announceFactChanges();
    expect(received).toEqual([]);
  });

  test("a replaced fact announces the type pages it left and the one that replaced it", async () => {
    // Enough 737-900s that the type page serves.
    for (let i = 0; i < 6; i++) listUnited(`N4${i}0UA`);
    await factsNow.announceFactChanges();
    const united = entry("united");
    const current = united.facts.find((f) => !f.superseded && f.aircraftPages?.includes("*"));
    expect(current).toBeDefined();
    (current as { superseded?: true }).superseded = true;
    addDated("united", { aircraftPages: ["737-900"] });
    await factsNow.announceFactChanges();

    const own = pathsFor(UA);
    expect(own).toContain("/fleet/737-900");
    for (const p of own) expect(p.startsWith("/fleet/"), p).toBe(true);
    // United's hub page is kept out of the index (its own site is live), so
    // only the timeline goes out there.
    expect(pathsFor(HUB)).toEqual(["/timeline"]);
    for (const t of counted) expect(t.type).toBe("fact");
    expect(counted.find((t) => t.airline === "united")?.status).toBe("success");
  });

  test("a new milestone on an airline's own timeline announces that site's /timeline", async () => {
    await factsNow.announceFactChanges();
    timelines.UA?.milestones.push({
      date: "2026-11-26",
      title: "A test milestone",
      fact: "Something happened.",
      source: { label: "Test", url: "https://example.com/m", published: "2026-11-26" },
    });
    await factsNow.announceFactChanges();
    expect(pathsFor(UA)).toEqual(["/timeline"]);
    expect(forHost(HUB)).toEqual([]);
  });

  test("which pages a change touches: hub, type pages, and every type page for '*'", () => {
    const before = factPrints(facts, timelines);
    addDated("united", { aircraftPages: ["*"] });
    addDated("iag");
    const pages = factChangePages(before, factPrints(facts, timelines));
    const hub = pages.get("ALL") ?? [];
    expect(hub[0]).toBe("/timeline");
    expect([...hub].sort()).toEqual(["/airlines/iag", "/airlines/united", "/timeline"]);
    const own = pages.get("UA") ?? [];
    expect(own.length).toBeGreaterThan(5);
    for (const p of own) expect(p).toMatch(/^\/fleet\/[a-z0-9-]+$/);
    expect(factChangePages(before, before).size).toBe(0);
  });

  test("a removed airline is a change to the hub timeline", async () => {
    await factsNow.announceFactChanges();
    facts = facts.filter((e) => e.slug !== "emirates");
    await factsNow.announceFactChanges();
    // Its own page would 404 after such a deploy, and the self-check drops
    // it; here the app still serves the deployed facts, so only the timeline
    // is pinned.
    expect(pathsFor(HUB)[0]).toBe("/timeline");
  });

  test("a deploy that touches many airlines goes out a few pages a pass, each once", async () => {
    await factsNow.announceFactChanges();
    const untracked = facts.filter((e) => !e.trackedCode).slice(0, 15);
    for (const e of untracked) addDated(e.slug);
    for (let i = 0; i < 4; i++) {
      await factsNow.announceFactChanges();
      minutes(10);
    }
    for (const s of received) expect(s.urlList.length).toBeLessThanOrEqual(FACT_PAGES_PER_PASS);
    const hub = pathsFor(HUB);
    expect(new Set(hub).size).toBe(hub.length);
    expect(hub[0]).toBe("/timeline");
    for (const e of untracked) expect(hub).toContain(`/airlines/${e.slug}`);
  });

  test("fact sends leave the tails their share of the daily cap", async () => {
    await factsNow.announceFactChanges();
    for (const e of facts.filter((e) => !e.trackedCode)) addDated(e.slug);
    for (let i = 0; i < 12; i++) {
      await factsNow.announceFactChanges();
      minutes(10);
    }
    const sent = forHost(HUB).reduce((n, s) => n + s.urlList.length, 0);
    expect(sent).toBeLessThanOrEqual(DAILY_URL_CAP - FACT_TAIL_RESERVE);
    expect(counted.some((t) => t.status === "shed")).toBe(true);

    // A new tail still gets the hub's room the same day.
    await indexNow.announceNewTails();
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    expect(counted.filter((t) => t.type === "ping").map((t) => t.status)).toEqual([
      "success",
      "success",
    ]);

    // The rest waits, and goes out once the day has passed.
    minutes(25 * 60);
    await factsNow.announceFactChanges();
    expect(forHost(HUB).reduce((n, s) => n + s.urlList.length, 0)).toBeGreaterThan(sent);
  });

  test("a failed send is retried, and once accepted never again", async () => {
    await factsNow.announceFactChanges();
    addDated("emirates");
    answer = { status: 500 };
    await factsNow.announceFactChanges();
    expect(received.length).toBe(1);
    answer = { status: 200 };
    minutes(5);
    await factsNow.announceFactChanges();
    expect(received.length).toBe(1);
    minutes(10);
    // A restart in between: a new submitter on the same database.
    const restarted = build({ facts: () => facts, timelines: () => timelines });
    await restarted.announceFactChanges();
    expect(received.length).toBe(2);
    expect(received[1].urlList.map((u) => u.slice(`https://${HUB}`.length))).toEqual([
      "/timeline",
      "/airlines/emirates",
    ]);
    minutes(30);
    await restarted.announceFactChanges();
    expect(received.length).toBe(2);
  });

  test("a waiting change falls off after the longest wait", async () => {
    await factsNow.announceFactChanges();
    addDated("emirates");
    answer = { status: 403 };
    await factsNow.announceFactChanges();
    minutes(8 * 24 * 60);
    answer = { status: 200 };
    await factsNow.announceFactChanges();
    expect(received.length).toBe(1);
  });

  test("broken records in the database are survived: it records again, sends nothing", async () => {
    await factsNow.announceFactChanges();
    db.query("UPDATE meta SET value = '{not json' WHERE key LIKE 'ALL:indexnowFacts%'").run();
    addDated("emirates");
    await factsNow.announceFactChanges();
    expect(received).toEqual([]);
    addDated("lufthansa");
    await factsNow.announceFactChanges();
    expect(pathsFor(HUB)).toEqual(["/timeline", "/airlines/lufthansa"]);
  });

  test("the deployed facts are what an unconfigured submitter reads", async () => {
    await indexNow.announceFactChanges();
    await indexNow.announceFactChanges();
    expect(received).toEqual([]);
    const stored = db.query("SELECT value FROM meta WHERE key = 'ALL:indexnowFacts'").get() as {
      value: string;
    } | null;
    expect(Object.keys(JSON.parse(stored?.value ?? "{}"))).toContain("facts:UA:united");
  });

  describe("which pages get the day's few places", () => {
    const hubSent = () => forHost(HUB).reduce((n, s) => n + s.urlList.length, 0);
    const untracked = () => facts.filter((e) => !e.trackedCode);
    const pageOf = (e: AirlineFactsEntry) => `/airlines/${e.slug}`;
    const setMetaRow = (name: string, value: unknown) =>
      db
        .query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run(`ALL:${name}`, JSON.stringify(value));
    /** `n` other addresses on the hub's ledger, sent `agoMin` minutes ago. */
    const spendHubRoom = (n: number, agoMin = 0) =>
      setMetaRow("indexnowSent:airline", {
        sent: Array.from({ length: n }, (_, i) => [
          `https://${HUB}/seed-${i}`,
          Math.floor(clock / 1000) - agoMin * 60,
        ]),
      });
    const waitingRow = () =>
      JSON.parse(
        (
          db.query("SELECT value FROM meta WHERE key = 'ALL:indexnowFactsWaiting'").get() as {
            value: string;
          } | null
        )?.value ?? "{}"
      ) as Record<string, { at: unknown; paths: unknown[] } | undefined>;
    /** Take `n` airlines out of the facts, to be put back the way a deploy
     * that adds an airline would. Call before the first look. */
    function notYetAdded(n: number): AirlineFactsEntry[] {
      const held = untracked().slice(-n);
      expect(held.length).toBe(n);
      facts = facts.filter((e) => !held.includes(e));
      return held;
    }
    const EDIT_SHARE = DAILY_URL_CAP - FACT_TAIL_RESERVE;

    test("a new airline page goes out at the next pass, though edits have no room", async () => {
      const added = notYetAdded(3);
      await factsNow.announceFactChanges();
      spendHubRoom(EDIT_SHARE);
      for (const e of untracked().slice(0, 5)) addDated(e.slug);
      await factsNow.announceFactChanges();
      expect(received).toEqual([]);

      minutes(5);
      facts = [...facts, ...added];
      await factsNow.announceFactChanges();
      expect(received.length).toBe(1);
      expect(pathsFor(HUB).sort()).toEqual(added.map(pageOf).sort());
      // The edits still wait, none dropped.
      expect(waitingRow().ALL?.paths.length).toBe(6);
    });

    test("new pages lead a send that also carries edits", async () => {
      const added = notYetAdded(2);
      await factsNow.announceFactChanges();
      for (const e of untracked().slice(0, 3)) addDated(e.slug);
      answer = { status: 500 };
      await factsNow.announceFactChanges();
      answer = { status: 200 };
      minutes(11);
      facts = [...facts, ...added];
      await factsNow.announceFactChanges();
      const sent = received[1].urlList.map((u) => u.slice(`https://${HUB}`.length));
      expect(sent.slice(0, 2).sort()).toEqual(added.map(pageOf).sort());
      expect(sent.length).toBe(6);
    });

    test("new pages use the tails' places, all but the few that are always kept", async () => {
      const added = notYetAdded(DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE - EDIT_SHARE + 1);
      await factsNow.announceFactChanges();
      spendHubRoom(EDIT_SHARE);
      facts = [...facts, ...added];
      for (let i = 0; i < 4; i++) {
        await factsNow.announceFactChanges();
        minutes(5);
      }
      const sent = pathsFor(HUB);
      expect(sent.length).toBe(added.length - 1);
      for (const p of sent) expect(added.map(pageOf)).toContain(p);
      for (const s of received) expect(s.urlList.length).toBeLessThanOrEqual(FACT_PAGES_PER_PASS);
      expect(counted.some((t) => t.type === "fact" && t.status === "shed")).toBe(true);

      // A new tail is still announced on both sites that day, whole.
      await indexNow.announceNewTails();
      listUnited("N502GJ");
      await indexNow.announceNewTails();
      expect(counted.filter((t) => t.type === "ping").map((t) => t.status)).toEqual([
        "success",
        "success",
      ]);
      expect(EDIT_SHARE + hubSent()).toBeLessThanOrEqual(DAILY_URL_CAP);
    });

    test("a send takes the places that are free, and the rest waits its turn", async () => {
      await factsNow.announceFactChanges();
      spendHubRoom(EDIT_SHARE - 4);
      const edited = untracked().slice(0, 8);
      for (const e of edited) addDated(e.slug);
      await factsNow.announceFactChanges();
      expect(received.map((s) => s.urlList.length)).toEqual([4]);
      expect(counted.map((t) => t.status)).toEqual(["success"]);

      minutes(5);
      await factsNow.announceFactChanges();
      expect(received.length).toBe(1);

      minutes(25 * 60);
      await factsNow.announceFactChanges();
      const hub = pathsFor(HUB);
      expect(new Set(hub).size).toBe(hub.length);
      expect([...hub].sort()).toEqual(["/timeline", ...edited.map(pageOf)].sort());
    });

    test("an edited page is sent once in 24 hours, and again when its day is up", async () => {
      await factsNow.announceFactChanges();
      addDated("emirates");
      await factsNow.announceFactChanges();
      minutes(30);
      addDated("emirates", { fact: "A second dated fact the same day." });
      await factsNow.announceFactChanges();
      minutes(30);
      await factsNow.announceFactChanges();
      expect(received.length).toBe(1);
      // Held, not refused: nothing is counted, and both pages still wait.
      expect(counted.map((t) => t.status)).toEqual(["success"]);
      expect(waitingRow().ALL?.paths).toEqual(["/timeline", "/airlines/emirates"]);

      minutes(24 * 60);
      await factsNow.announceFactChanges();
      minutes(30);
      await factsNow.announceFactChanges();
      expect(pathsFor(HUB)).toEqual([
        "/timeline",
        "/airlines/emirates",
        "/timeline",
        "/airlines/emirates",
      ]);
    });

    test("the longest wait is each page's own: an old page falls off, a young one goes", async () => {
      await factsNow.announceFactChanges();
      answer = { status: 403 };
      addDated("emirates");
      await factsNow.announceFactChanges();
      minutes(Math.floor((WAITING_MAX_AGE_SEC / 60) * 0.98));
      addDated("lufthansa");
      await factsNow.announceFactChanges();
      minutes(Math.ceil((WAITING_MAX_AGE_SEC / 60) * 0.03));
      answer = { status: 200 };
      const before = received.length;
      await factsNow.announceFactChanges();
      expect(received.length).toBe(before + 1);
      expect(received[before].urlList.map((u) => u.slice(`https://${HUB}`.length))).toEqual([
        "/timeline",
        "/airlines/lufthansa",
      ]);
      expect(waitingRow().ALL).toBeUndefined();
    });

    test("a pass with no room renders no page", async () => {
      let renders = 0;
      const counting = build({
        facts: () => facts,
        timelines: () => timelines,
        dispatch: (request) => {
          renders++;
          return app.dispatch(request);
        },
      });
      await counting.announceFactChanges();
      spendHubRoom(EDIT_SHARE);
      for (const e of untracked().slice(0, 5)) addDated(e.slug);
      await counting.announceFactChanges();
      minutes(5);
      await counting.announceFactChanges();
      expect(renders).toBe(0);
      expect(counted.map((t) => [t.type, t.status])).toEqual([
        ["fact", "shed"],
        ["fact", "shed"],
      ]);
    });

    test("the send's log line names each page it sent, and which are new", async () => {
      const added = notYetAdded(1);
      await factsNow.announceFactChanges();
      addDated("emirates");
      facts = [...facts, ...added];
      const lines = await logged(() => factsNow.announceFactChanges());
      const sent = lines.map((l) => l.match(SUBMITTED)).filter((m) => m !== null);
      expect(sent.length).toBe(1);
      const [, n, host, , named] = sent[0];
      expect(host).toBe(HUB);
      const names = (named ?? "").split(", ");
      expect(names.length).toBe(Number(n));
      expect(names.length).toBe(received[0].urlList.length);
      for (const [i, name] of names.entries()) {
        expect(name).toMatch(/^\/\S*( \(new\))?$/);
        expect(name.split(" ")[0]).toBe(new URL(received[0].urlList[i]).pathname);
      }
      expect(names.filter((x) => x.endsWith(" (new)"))).toEqual([`${pageOf(added[0])} (new)`]);
    });

    test("rows the build before this one wrote are read: none dropped, none sent twice", async () => {
      // The facts as recorded (that row's shape is unchanged), then a queue
      // and a ledger in the earlier shape: one `at` for the whole queue, no
      // per-page age, no mark of what is new or what a send missed.
      await factsNow.announceFactChanges();
      const now = Math.floor(clock / 1000);
      const hours = (n: number) => now - n * 3600;
      const pages = untracked().slice(0, 25).map(pageOf);
      const queued = ["/timeline", ...pages];
      setMetaRow("indexnowFactsWaiting", { ALL: { at: hours(15), paths: queued } });
      const fillers = (n: number, at: number, tag: string) =>
        Array.from({ length: n }, (_, i) => [`https://${HUB}/seed-${tag}-${i}`, at]);
      setMetaRow("indexnowSent:airline", {
        sent: [
          ...fillers(9, hours(23.5), "a"),
          ...fillers(9, hours(12), "b"),
          [`https://${HUB}/timeline`, hours(16)],
          [`https://${HUB}${pages[0]}`, hours(16)],
        ],
      });

      // A restart on the new build, at the day's cap for edits.
      const restarted = build({ facts: () => facts, timelines: () => timelines });
      await restarted.announceFactChanges();
      expect(received).toEqual([]);
      expect(waitingRow().ALL?.paths).toEqual(queued);

      const sentAtHour: Record<string, number[]> = {};
      let sawPartRow = false;
      for (let hour = 1; hour <= 72; hour++) {
        minutes(60);
        const seen = received.length;
        await restarted.announceFactChanges();
        for (const s of received.slice(seen)) {
          for (const u of s.urlList) {
            const path = u.slice(`https://${HUB}`.length);
            sentAtHour[path] = [...(sentAtHour[path] ?? []), hour];
          }
        }
        // What is written back keeps the earlier shape's two fields, so a
        // revert reads the queue too.
        const row = waitingRow().ALL;
        if (row) {
          sawPartRow ||= received.length > 0;
          expect(typeof row.at).toBe("number");
          for (const p of row.paths) expect(typeof p).toBe("string");
        }
      }
      expect(sawPartRow).toBe(true);
      expect(Object.keys(sentAtHour).sort()).toEqual([...queued].sort());
      for (const [path, at] of Object.entries(sentAtHour)) expect(at.length, path).toBe(1);
      expect(waitingRow().ALL).toBeUndefined();
      // Room for part of a batch is used within the hour it frees.
      expect(Object.values(sentAtHour).some((at) => at[0] === 1)).toBe(true);
      // The two pages the earlier build had sent an hour before they changed
      // again wait until that send is a day old.
      expect(sentAtHour["/timeline"][0]).toBeGreaterThanOrEqual(8);
      expect(sentAtHour[pages[0]][0]).toBeGreaterThanOrEqual(8);
    });

    describe("on a day of new tails", () => {
      const ledgerRow = (site: "airline" | "united") =>
        JSON.parse(
          (
            db.query("SELECT value FROM meta WHERE key = ?").get(`ALL:indexnowSent:${site}`) as {
              value: string;
            }
          ).value
        ) as { sent: unknown[]; tails?: unknown[] };
      const newTail = async (tail: string) => {
        listUnited(tail);
        await indexNow.announceNewTails();
      };

      test("a tail's own addresses take none of the edits' room", async () => {
        await factsNow.announceFactChanges();
        await indexNow.announceNewTails();
        spendHubRoom(EDIT_SHARE - 3);
        await newTail("N502GJ");
        const tailSent = pathsFor(HUB).length;
        expect(tailSent).toBeGreaterThanOrEqual(4);
        expect(ledgerRow("airline").tails?.length).toBe(tailSent);
        // The whole count is past the edits' share, by the tail alone.
        expect(ledgerRow("airline").sent.length).toBeGreaterThan(EDIT_SHARE);

        const edited = untracked().slice(0, 4);
        for (const e of edited) addDated(e.slug);
        await factsNow.announceFactChanges();
        // The three places the edits had before the tail are still theirs.
        const went = pathsFor(HUB).slice(tailSent);
        expect(went.length).toBe(3);
        for (const p of went) expect(["/timeline", ...edited.map(pageOf)]).toContain(p);
        minutes(5);
        await factsNow.announceFactChanges();
        expect(pathsFor(HUB).length).toBe(tailSent + 3);
        expect(waitingRow().ALL?.paths.length).toBe(2);
      });

      test("with no tail announced, the edits leave the tails all 20", async () => {
        await factsNow.announceFactChanges();
        spendHubRoom(EDIT_SHARE);
        addDated("emirates");
        await factsNow.announceFactChanges();
        expect(received).toEqual([]);
        // A status ping is not a tail's announcement: it gives no room back.
        await indexNow.submit("UA", ["/newly-equipped"]);
        expect(ledgerRow("united").tails).toBeUndefined();
      });

      test("however many tails went, an edit leaves room for one more announcement", async () => {
        await factsNow.announceFactChanges();
        await indexNow.announceNewTails();
        const at = Math.floor(clock / 1000) - 3600;
        const tails = Array.from({ length: 24 }, (_, i) => [`https://${HUB}/seed-tail-${i}`, at]);
        const others = Array.from({ length: 6 }, (_, i) => [`https://${HUB}/seed-${i}`, at]);
        setMetaRow("indexnowSent:airline", { sent: [...tails, ...others], tails });
        for (const e of untracked().slice(0, 9)) addDated(e.slug);
        for (let i = 0; i < 3; i++) {
          await factsNow.announceFactChanges();
          minutes(5);
        }
        expect(hubSent()).toBe(DAILY_URL_CAP - EDIT_TAIL_FLOOR - 30);

        const before = received.length;
        await newTail("N502GJ");
        const hub = received.slice(before).filter((r) => r.host === HUB);
        expect(hub.length).toBe(1);
        expect(ledgerRow("airline").sent.length).toBeLessThanOrEqual(DAILY_URL_CAP);
      });

      test("a ledger with no tails marked, as the earlier build wrote it, gives no room back", async () => {
        await factsNow.announceFactChanges();
        await indexNow.announceNewTails();
        await newTail("N502GJ");
        const tailSent = pathsFor(HUB).length;
        // A revert rewrites the row in its own shape, and the next deploy
        // reads that: main's rule until tails are marked again.
        setMetaRow("indexnowSent:airline", {
          sent: Array.from({ length: EDIT_SHARE }, (_, i) => [
            `https://${HUB}/seed-${i}`,
            Math.floor(clock / 1000),
          ]),
        });
        addDated("emirates");
        await factsNow.announceFactChanges();
        expect(pathsFor(HUB).length).toBe(tailSent);
      });
    });

    test("a waiting page that another send named after its change is not sent again", async () => {
      for (let i = 0; i < 6; i++) listUnited(`N4${i}0UA`);
      for (let i = 0; i < 6; i++) listUnited(`N8${i}0UA`, "Boeing 737-800");
      await indexNow.announceNewTails();
      await factsNow.announceFactChanges();
      setMetaRow("indexnowSent:united", {
        sent: Array.from({ length: EDIT_SHARE }, (_, i) => [
          `https://${UA}/seed-${i}`,
          Math.floor(clock / 1000),
        ]),
      });
      addDated("united", { aircraftPages: ["737-900", "737-800"] });
      await factsNow.announceFactChanges();
      expect(pathsFor(UA)).toEqual([]);
      const waitingUA = () =>
        (waitingRow() as Record<string, { paths: unknown[] } | undefined>).UA?.paths;
      expect(waitingUA()).toEqual(["/fleet/737-900", "/fleet/737-800"]);

      // A new 737-900 is announced: its type page is named, after the edit.
      minutes(5);
      listUnited("N502GJ");
      await indexNow.announceNewTails();
      expect(pathsFor(UA)).toContain("/fleet/737-900");
      await factsNow.announceFactChanges();
      expect(waitingUA()).toEqual(["/fleet/737-800"]);

      // A day on, only the page nobody told goes.
      const before = pathsFor(UA).length;
      minutes(25 * 60);
      await factsNow.announceFactChanges();
      expect(pathsFor(UA).slice(before)).toEqual(["/fleet/737-800"]);
    });
  });
});

describe("a flight page whose answer turned", () => {
  /** Every page serves 200 and indexes: what is under test is the choosing,
   * the cap and the gap, not which flight pages the fresh database has. */
  const servesAll = () =>
    build({
      dispatch: async () =>
        new Response("<html><head></head></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    });
  const flights = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `UA${from + i + 1}`);

  test("sends that flight's own page on the airline's site, counted as a flight send", async () => {
    const inx = servesAll();
    expect(await inx.announceFlightChanges("UA", ["UA123", "UA5212"])).toBe("success");
    expect(received.length).toBe(1);
    expect(received[0].host).toBe(UA);
    expect(received[0].key).toBe(key);
    expect(pathsFor(UA)).toEqual(["/check-flight/UA123", "/check-flight/UA5212"]);
    expect(counted.map((t) => [t.type, t.status])).toEqual([["flight", "success"]]);
  });

  test("the send's log line names each flight page it sent, and which way it flipped", async () => {
    const inx = servesAll();
    const lines = await logged(() =>
      inx.announceFlightChanges("UA", ["UA123", "UA5212", "UA9"], {
        UA123: "starlink",
        UA5212: "not",
      })
    );
    const sent = lines.map((l) => l.match(SUBMITTED)).filter((m) => m !== null);
    expect(sent.length).toBe(1);
    const [, n, host, , named] = sent[0];
    expect(host).toBe(UA);
    const names = (named ?? "").split(", ");
    expect(names.length).toBe(Number(n));
    expect(names.length).toBe(received[0].urlList.length);
    for (const [i, name] of names.entries()) {
      // Each name is the flight of the address sent in the same place, with
      // its side when the caller gave one.
      const fn = decodeURIComponent(
        new URL(received[0].urlList[i]).pathname.split("/").pop() ?? ""
      );
      expect(name).toMatch(/^\S+( \((to|off) Starlink\))?$/);
      expect(name.split(" ")[0]).toBe(fn);
    }
    expect(names.filter((x) => x.includes("(")).length).toBe(2);
  });

  test("a status ping's log line says what kind of address went, and the engine's code", async () => {
    const lines = await logged(() => indexNow.submit("UA", ["/fleet"]));
    const sent = lines.map((l) => l.match(SUBMITTED)).filter((m) => m !== null);
    expect(sent.map((m) => [m[1], m[2], m[3], m[4]])).toEqual([
      ["1", UA, "200", "ping: 1 summary (/fleet)"],
    ]);
  });

  test("nothing turned, nothing sent", async () => {
    const inx = servesAll();
    expect(await inx.announceFlightChanges("UA", [])).toBe("noop");
    expect(received).toEqual([]);
    expect(counted).toEqual([]);
  });

  test("a page is sent at most once a day, however often its answer turns", async () => {
    const inx = servesAll();
    expect(await inx.announceFlightChanges("UA", ["UA1"])).toBe("success");
    for (let h = 1; h < 24; h++) {
      minutes(60);
      expect(await inx.announceFlightChanges("UA", ["UA1"])).toBe("noop");
    }
    minutes(61);
    expect(await inx.announceFlightChanges("UA", ["UA1"])).toBe("success");
    expect(received.map((s) => s.urlList.length)).toEqual([1, 1]);
  });

  /** One watcher pass an hour for `hours`, each handing over `perPass` new
   * turned flights; returns how many pages were sent. */
  async function hourly(inx: IndexNow, hours: number, perPass: number, start: number) {
    let n = start;
    for (let h = 0; h < hours; h++) {
      await inx.announceFlightChanges("UA", flights(perPass, n));
      n += perPass;
      minutes(60);
    }
    return n;
  }
  const sentTo = (host: string) => forHost(host).reduce((n, s) => n + s.urlList.length, 0);

  test("one pass sends a few pages, most telling first, and keeps none of the rest", async () => {
    const inx = servesAll();
    const turned = flights(40);
    expect(await inx.announceFlightChanges("UA", turned)).toBe("success");
    expect(pathsFor(UA)).toEqual(
      turned.slice(0, FLIGHT_PAGES_PER_PASS).map((fn) => `/check-flight/${fn}`)
    );
    // Not queued: the next pass, with nothing newly turned, sends nothing.
    minutes(60);
    expect(await inx.announceFlightChanges("UA", [])).toBe("noop");
    expect(sentTo(UA)).toBe(FLIGHT_PAGES_PER_PASS);
  });

  test("a site never sends more flight pages than the cap in 24 hours, then sends again", async () => {
    const inx = servesAll();
    const next = await hourly(inx, 24, 40, 0);
    expect(sentTo(UA)).toBeLessThanOrEqual(FLIGHT_DAILY_CAP);
    expect(sentTo(UA)).toBeGreaterThan(0);
    // Spread through the day: no send is larger than one pass's share.
    for (const s of forHost(UA))
      expect(s.urlList.length).toBeLessThanOrEqual(FLIGHT_PAGES_PER_PASS);
    expect(counted.some((t) => t.type === "flight" && t.status === "shed")).toBe(true);
    const before = sentTo(UA);
    minutes(24 * 60);
    expect(await inx.announceFlightChanges("UA", flights(3, next))).toBe("success");
    expect(sentTo(UA)).toBe(before + 3);
  });

  test("flight sends leave the tails' and facts' daily room untouched", async () => {
    const inx = servesAll();
    await indexNow.announceNewTails();
    await hourly(inx, 24, 40, 0);
    listUnited("N777UA");
    await indexNow.announceNewTails();
    const tailSends = forHost(UA).filter((s) => s.urlList.some((u) => u.endsWith("/fleet/N777UA")));
    expect(tailSends.length).toBe(1);
    // And the other way: a day's full main ledger does not stop flights.
    for (let i = 0; i < DAILY_URL_CAP; i++) await indexNow.submit("UA", [`/fleet/N${i}X`]);
    minutes(24 * 60 + 1);
    expect(await inx.announceFlightChanges("UA", ["UA4242"])).toBe("success");
  });

  test("only pages the site serves, 200 and indexable, are sent", async () => {
    // The fresh database knows none of these flights, and a known flight's
    // page is checked with the app's own dispatch.
    const r = await indexNow.announceFlightChanges("UA", ["UA99999", "XX1"]);
    expect(["noop", "success"]).toContain(r);
    for (const u of received.flatMap((s) => s.urlList)) {
      const res = await app.dispatch(new Request(u, { headers: { host: UA } }));
      expect(res.status).toBe(200);
    }
  });

  test("a flight number that is other people's text never leaves the flight path", async () => {
    const inx = servesAll();
    await inx.announceFlightChanges("UA", [
      "../../fleet",
      "UA1?x=1",
      "UA1#a",
      "//evil.example/x",
      "UA 1",
      "UA1\\..",
    ]);
    for (const u of received.flatMap((s) => s.urlList)) {
      const url = new URL(u);
      expect(url.host).toBe(UA);
      expect(url.pathname.startsWith("/check-flight/")).toBe(true);
      expect(url.pathname.slice("/check-flight/".length)).not.toContain("/");
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
    }
  });

  test("a site that is not live, or not ours, is never sent for", async () => {
    const inx = servesAll();
    expect(await inx.announceFlightChanges("HA", ["HA50"])).toBe("noop");
    expect(await inx.announceFlightChanges("ZZ", ["ZZ1"])).toBe("noop");
    expect(received).toEqual([]);
  });

  test("a paused site sheds flight pages without sending, and does not keep them", async () => {
    const inx = servesAll();
    answer = { status: 429, headers: { "retry-after": "3600" } };
    expect(await indexNow.submit("UA", ["/"])).toBe("rate_limited");
    received = [];
    counted.length = 0;
    expect(await inx.announceFlightChanges("UA", ["UA1"])).toBe("shed");
    expect(received).toEqual([]);
    expect(counted.map((t) => t.status)).toEqual(["shed"]);
    answer = { status: 200 };
    minutes(61);
    expect(await inx.announceFlightChanges("UA", [])).toBe("noop");
    expect(received).toEqual([]);
  });

  test("a failed flight send is logged once, backs the site off, and is not retried", async () => {
    const inx = servesAll();
    answer = { status: 500 };
    expect(await inx.announceFlightChanges("UA", ["UA1", "UA2"])).toBe("error");
    expect(received.length).toBe(1);
    // The site is quiet for every kind of send now.
    expect(await indexNow.submit("UA", ["/"])).toBe("shed");
    answer = { status: 200 };
    minutes(11);
    // Its places were spent: the same pages are not resent that day.
    expect(await inx.announceFlightChanges("UA", ["UA1", "UA2"])).toBe("noop");
    expect(received.length).toBe(1);
  });

  test("an engine that cannot be reached changes nothing for the caller", async () => {
    const inx = build({
      endpoint: "http://127.0.0.1:1/indexnow",
      dispatch: async () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    });
    expect(["error", "timeout"]).toContain(await inx.announceFlightChanges("UA", ["UA1"]));
  });

  test("a broken flight ledger in the database is survived", async () => {
    const inx = servesAll();
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      `ALL:indexnowFlightSent:${SITES.united.key}`,
      "{not json"
    );
    expect(await inx.announceFlightChanges("UA", ["UA1"])).toBe("success");
  });
});

describe("a page new in a site's sitemap", () => {
  const sites = [SITES.united, SITES.airline, SITES.alaska];
  let features: Array<SiteConfig["features"]>;
  /** A page the list names that the app does not serve, per host. */
  let extra: Record<string, string[]>;
  let pagesNow: IndexNow;

  const listed = (site: SiteConfig) => [
    ...app.fixedSitemapPages(site),
    ...(extra[site.canonicalHost] ?? []),
  ];
  /** A sender as a restart or a deploy builds it: the same database. */
  const boot = (overrides: Partial<Parameters<typeof createIndexNow>[0]> = {}) =>
    build({ fixedPages: listed, ...overrides });
  const row = (name: string) =>
    (
      db.query("SELECT value FROM meta WHERE key = ?").get(`ALL:${name}`) as {
        value: string;
      } | null
    )?.value ?? null;
  const setRow = (name: string, value: string) =>
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(`ALL:${name}`, value);
  const record = (site: SiteConfig) =>
    JSON.parse(row(`indexnowFixedPages:${site.key}`) ?? "null") as string[] | null;
  const waiting = () =>
    Object.values(
      JSON.parse(row("indexnowFactsWaiting") ?? "{}") as Record<string, { paths: string[] }>
    ).flatMap((w) => w.paths);
  /** The new pages of `site` that no accepted send has named yet. */
  const untold = (site: SiteConfig) =>
    JSON.parse(row(`indexnowFixedUntold:${site.key}`) ?? "{}") as Record<
      string,
      { at: number; checked?: number }
    >;
  /** A sender whose app serves `path` on United's site only once `serving`
   * says so, and counts how often it was asked for. */
  const servedLater = (path: string, serving: () => "404" | "noindex" | "ok") => {
    const asked = { count: 0 };
    const sender = boot({
      dispatch: async (request) => {
        const url = new URL(request.url);
        if (url.host !== UA || url.pathname !== path) return app.dispatch(request);
        asked.count++;
        const state = serving();
        if (state === "404") return new Response("gone", { status: 404 });
        return new Response(
          state === "noindex" ? '<meta name="robots" content="noindex">' : "<title>ok</title>",
          { headers: { "content-type": "text/html" } }
        );
      },
    });
    return { sender, asked };
  };
  const spend = (site: SiteConfig, n: number) =>
    setRow(
      `indexnowSent:${site.key}`,
      JSON.stringify({
        sent: Array.from({ length: n }, (_, i) => [
          `https://${site.canonicalHost}/seed-${i}`,
          Math.floor(clock / 1000),
        ]),
      })
    );

  beforeEach(() => {
    features = sites.map((s) => s.features);
    for (const s of sites) s.features = { ...s.features };
    extra = {};
    pagesNow = boot();
  });
  afterEach(() => {
    sites.forEach((s, i) => {
      s.features = features[i];
    });
  });

  test("the app's list is the sitemap's fixed entries, and only those", async () => {
    for (const site of sites) {
      const xml = await (await app.dispatch(req("/sitemap.xml", site.canonicalHost))).text();
      const locs = [...xml.matchAll(/<loc>https:\/\/[^/]+([^<]*)<\/loc>/g)].map((m) => m[1]);
      const fixed = app.fixedSitemapPages(site);
      expect(fixed.length).toBeGreaterThan(3);
      // One segment at most: every other family of the sitemap has two.
      expect(locs.filter((l) => /^\/[^/]*$/.test(l)).sort()).toEqual([...fixed].sort());
      expect(fixed).not.toContain("/embed");
    }
    expect(app.fixedSitemapPages(SITES.airline)).toContain("/mcp");
    expect(app.fixedSitemapPages(SITES.alaska)).not.toContain("/mcp");
  });

  test("the first pass records each live site's pages and sends nothing", async () => {
    const lines = await logged(async () => {
      await pagesNow.announceFactChanges();
      minutes(10);
      await pagesNow.announceFactChanges();
    });
    expect(received).toEqual([]);
    expect(counted).toEqual([]);
    expect(waiting()).toEqual([]);
    for (const site of sites) expect(record(site)).toEqual(app.fixedSitemapPages(site));
    expect(lines.filter((l) => l.includes("fixed page(s) recorded")).length).toBe(sites.length);
    expect(row(`indexnowFixedPages:${SITES.hawaiian.key}`)).toBeNull();
  });

  test("a restart with the same pages sends nothing", async () => {
    await pagesNow.announceFactChanges();
    minutes(10);
    await boot().announceFactChanges();
    minutes(10);
    await boot().announceFactChanges();
    expect(received).toEqual([]);
  });

  test("a deploy that adds a page tells engines of it once, on that site alone", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    expect(record(SITES.airline)).not.toContain("/mcp");
    expect(received).toEqual([]);

    // The deploy: a new process whose sitemap lists the page.
    SITES.airline.features.mcpPage = true;
    minutes(10);
    const lines = await logged(() => boot().announceFactChanges());
    expect(received.length).toBe(1);
    expect(pathsFor(HUB)).toEqual(["/mcp"]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "fact", airline: "all", status: "success" },
    ]);
    expect(lines).toContain(`IndexNow: new page(s) on ${HUB}: /mcp`);
    expect(lines.some((l) => l.endsWith(`submitted for ${HUB}: /mcp (new)`))).toBe(true);
    expect(waiting()).toEqual([]);

    for (let i = 0; i < 3; i++) {
      minutes(24 * 60);
      await boot().announceFactChanges();
    }
    expect(received.length).toBe(1);
  });

  test("two answer pages switched on for an airline's site go in one send, once", async () => {
    SITES.alaska.features.intentPages = false;
    SITES.alaska.features.freePage = false;
    await pagesNow.announceFactChanges();
    SITES.alaska.features.intentPages = true;
    SITES.alaska.features.freePage = true;
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(received.length).toBe(1);
    expect(pathsFor(AS).sort()).toEqual(["/how-to-check", "/is-starlink-free"]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "fact", airline: "alaska", status: "success" },
    ]);
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(received.length).toBe(1);
  });

  test("a page behind a flag that is off is neither recorded nor queued", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(record(SITES.airline)).not.toContain("/mcp");
    expect(waiting()).toEqual([]);
    expect(received).toEqual([]);
  });

  test("a page that leaves the sitemap and comes back is not news again", async () => {
    await pagesNow.announceFactChanges();
    SITES.airline.features.mcpPage = false;
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(record(SITES.airline)).toContain("/mcp");
    SITES.airline.features.mcpPage = true;
    minutes(10);
    await boot().announceFactChanges();
    expect(received).toEqual([]);
    expect(waiting()).toEqual([]);
  });

  for (const [name, value] of [
    ["an empty row", ""],
    ["a row that is not JSON", "{not json"],
    ["an empty list", "[]"],
    ["null", "null"],
    ["an object", '{"paths":["/"]}'],
    ["a string", '"/"'],
    ["a list of numbers", "[1,2,3]"],
    ["a list with one entry that is no path", '["/","/fleet",7]'],
    ["a list that holds a flight page", '["/","/check-flight/UA1"]'],
    ["a list that holds another site's address", '["/","https://example.com/"]'],
  ] as const) {
    test(`an unreadable record (${name}) is recorded again and nothing is sent`, async () => {
      await pagesNow.announceFactChanges();
      setRow(`indexnowFixedPages:${SITES.airline.key}`, value);
      minutes(10);
      const lines = await logged(() => boot().announceFactChanges());
      expect(received).toEqual([]);
      expect(counted).toEqual([]);
      expect(waiting()).toEqual([]);
      expect(record(SITES.airline)).toEqual(app.fixedSitemapPages(SITES.airline));
      expect(lines.filter((l) => l.includes("none announced")).length).toBe(1);
      minutes(10);
      await boot().announceFactChanges();
      expect(received).toEqual([]);
    });
  }

  test("a missing record on one site sends nothing there and leaves the others be", async () => {
    SITES.alaska.features.freePage = false;
    await pagesNow.announceFactChanges();
    db.query("DELETE FROM meta WHERE key = ?").run(`ALL:indexnowFixedPages:${SITES.airline.key}`);
    SITES.alaska.features.freePage = true;
    minutes(10);
    await boot().announceFactChanges();
    expect(forHost(HUB)).toEqual([]);
    expect(pathsFor(AS)).toEqual(["/is-starlink-free"]);
    expect(record(SITES.airline)).toEqual(app.fixedSitemapPages(SITES.airline));
  });

  test("a record that lost most of its pages never announces the sitemap: a look's few at most", async () => {
    await pagesNow.announceFactChanges();
    const full = app.fixedSitemapPages(SITES.united);
    expect(full.length).toBeGreaterThan(FIXED_PAGES_PER_LOOK + 2);
    setRow(`indexnowFixedPages:${SITES.united.key}`, JSON.stringify(["/"]));
    minutes(10);
    const warned: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
      warned.push(String(line));
    });
    try {
      await boot().announceFactChanges();
    } finally {
      spy.mockRestore();
    }
    const lost = full.filter((p) => p !== "/");
    expect(pathsFor(UA)).toEqual(lost.slice(0, FIXED_PAGES_PER_LOOK));
    expect(waiting()).toEqual([]);
    expect(record(SITES.united)?.sort()).toEqual([...full].sort());
    expect(warned.filter((l) => l.includes("new at once")).length).toBe(1);
    for (let i = 0; i < 4; i++) {
      minutes(i === 3 ? 25 * 60 : 10);
      await boot().announceFactChanges();
    }
    expect(pathsFor(UA).length).toBe(FIXED_PAGES_PER_LOOK);
    expect(untold(SITES.united)).toEqual({});
  });

  test("as many pages as one look allows are all told", async () => {
    await pagesNow.announceFactChanges();
    const real = app.fixedSitemapPages(SITES.united);
    setRow(
      `indexnowFixedPages:${SITES.united.key}`,
      JSON.stringify(real.slice(0, real.length - FIXED_PAGES_PER_LOOK))
    );
    minutes(10);
    await boot().announceFactChanges();
    expect(pathsFor(UA).sort()).toEqual(real.slice(-FIXED_PAGES_PER_LOOK).sort());
  });

  test("one page more than a look allows: the first few are told, in the sitemap's order, the last never", async () => {
    await pagesNow.announceFactChanges();
    const real = app.fixedSitemapPages(SITES.united);
    const added = real.slice(-(FIXED_PAGES_PER_LOOK + 1));
    setRow(
      `indexnowFixedPages:${SITES.united.key}`,
      JSON.stringify(real.slice(0, real.length - added.length))
    );
    minutes(10);
    await boot().announceFactChanges();
    expect(pathsFor(UA)).toEqual(added.slice(0, FIXED_PAGES_PER_LOOK));
    expect(record(SITES.united)?.sort()).toEqual([...real].sort());
    for (let i = 0; i < 3; i++) {
      minutes(i === 2 ? 25 * 60 : 10);
      await boot().announceFactChanges();
    }
    expect(pathsFor(UA)).not.toContain(added[FIXED_PAGES_PER_LOOK]);
    expect(received.length).toBe(1);
    expect(waiting()).toEqual([]);
  });

  test("new pages on later looks never add up to more than a look's few waiting", async () => {
    await pagesNow.announceFactChanges();
    spend(SITES.united, DAILY_URL_CAP);
    for (let i = 0; i < FIXED_PAGES_PER_LOOK + 2; i++) {
      extra[UA] = [...(extra[UA] ?? []), `/made-up-${i}`];
      minutes(5);
      await pagesNow.announceFactChanges();
    }
    expect(received).toEqual([]);
    expect(Object.keys(untold(SITES.united))).toEqual(["/made-up-0", "/made-up-1", "/made-up-2"]);
    expect(waiting()).toEqual(["/made-up-0", "/made-up-1", "/made-up-2"]);
    expect(record(SITES.united)).toContain(`/made-up-${FIXED_PAGES_PER_LOOK + 1}`);
  });

  test("no flight, tail, type, airport, route or airline page is ever queued by this rule", async () => {
    SITES.united.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    SITES.united.features.mcpPage = true;
    extra[UA] = [
      "/check-flight/UA1",
      "/fleet/N501GJ",
      "/fleet/737",
      "/routes/ORD",
      "/route-planner/ORD/DEN",
      "/airlines/united",
      "/compare/united-vs-alaska",
      "//example.com",
      "https://example.com/",
      "/?page=2",
      "/Fleet",
      7 as unknown as string,
    ];
    minutes(10);
    const hostile = boot();
    const queued: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((line: unknown) => {
      const text = String(line);
      if (text.includes("new page(s) on")) queued.push(text);
    });
    try {
      await hostile.announceFactChanges();
    } finally {
      spy.mockRestore();
    }
    expect(pathsFor(UA)).toEqual(["/mcp"]);
    expect(queued.length).toBe(1);
    expect(record(SITES.united)?.every((p) => /^\/[a-z0-9-]*$/.test(p))).toBe(true);
    expect(waiting()).toEqual([]);

    // The flight page itself is real and serves: only this rule passes it by.
    expect((await app.dispatch(req("/fleet/N501GJ", UA))).status).toBe(200);
  });

  test("a listed page that does not serve, or does not index, is dropped unsent", async () => {
    await pagesNow.announceFactChanges();
    extra[UA] = ["/no-such-page", "/embed"];
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(received).toEqual([]);
    expect(waiting()).toEqual([]);
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(received).toEqual([]);
    expect(record(SITES.united)).toContain("/no-such-page");
  });

  test("an empty or failing list records nothing and sends nothing", async () => {
    await build({ fixedPages: () => [] }).announceFactChanges();
    expect(record(SITES.united)).toBeNull();
    await build({
      fixedPages: () => {
        throw new Error("no list");
      },
    }).announceFactChanges();
    expect(record(SITES.united)).toBeNull();
    expect(received).toEqual([]);
    // The facts were still recorded: one site's list failing stops nothing else.
    expect(row("indexnowFacts")).not.toBeNull();
  });

  test("a sender with no list keeps no record and behaves as before", async () => {
    await indexNow.announceFactChanges();
    minutes(10);
    await indexNow.announceFactChanges();
    expect(db.query("SELECT key FROM meta WHERE key LIKE '%indexnowFixedPages%'").all()).toEqual(
      []
    );
    expect(received).toEqual([]);
  });

  test("a new page waits while fewer than the tails' places would be left, then goes once", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    SITES.airline.features.mcpPage = true;
    spend(SITES.airline, DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE);
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(received).toEqual([]);
    expect(counted).toEqual([{ vendor: "indexnow", type: "fact", airline: "all", status: "shed" }]);
    expect(waiting()).toEqual(["/mcp"]);

    spend(SITES.airline, DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE - 1);
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(pathsFor(HUB)).toEqual(["/mcp"]);

    // What it left is enough for a tail's whole announcement on the hub.
    listUnited("N502GJ");
    await pagesNow.announceNewTails();
    listUnited("N503GJ");
    minutes(5);
    await pagesNow.announceNewTails();
    expect(forHost(HUB).length).toBe(2);
    expect(pathsFor(HUB).slice(1)).toEqual(["/", "/fleet", "/newly-equipped", "/feed.xml"]);
  });

  test("a send the engine refused is tried again, and the page is told once", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    SITES.airline.features.mcpPage = true;
    answer = { status: 500 };
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(received.length).toBe(1);
    expect(waiting()).toEqual(["/mcp"]);
    answer = { status: 200 };
    minutes(24 * 60);
    await boot().announceFactChanges();
    expect(received.length).toBe(2);
    expect(waiting()).toEqual([]);
    minutes(24 * 60);
    await boot().announceFactChanges();
    expect(received.length).toBe(2);
  });

  test("a page the fact rule names in the same pass is told once, not twice", async () => {
    const facts = structuredClone(AIRLINE_FACTS);
    SITES.airline.features.timelinePage = false;
    const both = () => boot({ facts: () => facts, timelines: () => ROLLOUT_TIMELINES });
    await both().announceFactChanges();
    expect(record(SITES.airline)).not.toContain("/timeline");

    SITES.airline.features.timelinePage = true;
    (facts.find((e) => e.slug === "emirates") as AirlineFactsEntry).facts.push({
      fact: "A new dated fact.",
      asOf: "2026-11-26",
      source: { label: "Test", url: "https://example.com/ek" },
    } as AirlineFactsEntry["facts"][number]);
    minutes(10);
    await both().announceFactChanges();
    expect(received.length).toBe(1);
    expect(pathsFor(HUB).sort()).toEqual(["/airlines/emirates", "/timeline"]);
    for (let i = 0; i < 2; i++) {
      minutes(24 * 60);
      await both().announceFactChanges();
    }
    expect(received.length).toBe(1);
  });

  test("a page a tail's announcement named after it was queued is not sent again", async () => {
    await pagesNow.announceFactChanges();
    // "/fleet" drops off the record, as if it were new, with no room to send it.
    const rest = (record(SITES.united) as string[]).filter((p) => p !== "/fleet");
    setRow(`indexnowFixedPages:${SITES.united.key}`, JSON.stringify(rest));
    spend(SITES.united, DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE);
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(waiting()).toEqual(["/fleet"]);

    listUnited("N502GJ");
    minutes(5);
    await pagesNow.announceNewTails();
    listUnited("N503GJ");
    minutes(5);
    await pagesNow.announceNewTails();
    expect(pathsFor(UA).filter((p) => p === "/fleet").length).toBe(1);
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(waiting()).toEqual([]);
    expect(pathsFor(UA).filter((p) => p === "/fleet").length).toBe(1);
  });

  test("the site's 40 a day holds with new pages waiting", async () => {
    await pagesNow.announceFactChanges();
    const real = app.fixedSitemapPages(SITES.united);
    setRow(
      `indexnowFixedPages:${SITES.united.key}`,
      JSON.stringify(real.slice(0, real.length - FIXED_PAGES_PER_LOOK))
    );
    spend(SITES.united, DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE - 2);
    minutes(10);
    await pagesNow.announceFactChanges();
    expect(pathsFor(UA).length).toBe(2);
    for (let i = 0; i < 6; i++) {
      minutes(5);
      await pagesNow.announceFactChanges();
    }
    expect(pathsFor(UA).length).toBe(2);
    expect(waiting().length).toBe(FIXED_PAGES_PER_LOOK - 2);
  });

  test("a new page that did not serve when it was checked is checked again an hour later, and told once it serves", async () => {
    let state: "404" | "noindex" | "ok" = "404";
    const { sender, asked } = servedLater("/later-page", () => state);
    await sender.announceFactChanges();
    extra[UA] = ["/later-page"];
    minutes(5);
    await sender.announceFactChanges();
    expect(asked.count).toBe(1);
    expect(received).toEqual([]);
    expect(waiting()).toEqual([]);
    expect(untold(SITES.united)["/later-page"]?.checked).toBe(Math.floor(clock / 1000));

    // Not again inside the hour, however many passes run.
    for (let i = 0; i < 11; i++) {
      minutes(5);
      await sender.announceFactChanges();
    }
    expect(asked.count).toBe(1);

    // Still not indexable an hour on: checked, not sent, kept.
    state = "noindex";
    minutes(5);
    await sender.announceFactChanges();
    expect(asked.count).toBe(2);
    expect(received).toEqual([]);

    state = "ok";
    minutes(FIXED_PAGE_RECHECK_SEC / 60);
    const lines = await logged(() => sender.announceFactChanges());
    expect(pathsFor(UA)).toEqual(["/later-page"]);
    expect(lines.some((l) => l.includes("/later-page (new)"))).toBe(true);
    expect(untold(SITES.united)).toEqual({});
    for (let i = 0; i < 3; i++) {
      minutes(i === 2 ? 25 * 60 : 30);
      await sender.announceFactChanges();
    }
    expect(received.length).toBe(1);
    expect(counted.map((t) => Object.keys(t).sort().join())).toEqual([
      "airline,status,type,vendor",
    ]);
  });

  test("a new page that never serves, or never indexes, is never sent and is given up after the longest wait", async () => {
    for (const state of ["404", "noindex"] as const) {
      const path = `/never-${state}`;
      const { sender, asked } = servedLater(path, () => state);
      await sender.announceFactChanges();
      extra[UA] = [...(extra[UA] ?? []), path];
      const passes = (WAITING_MAX_AGE_SEC / 3600) * 2 + 4;
      const lines = await logged(async () => {
        for (let i = 0; i < passes; i++) {
          minutes(30);
          await sender.announceFactChanges();
        }
      });
      expect(received).toEqual([]);
      expect(asked.count).toBeGreaterThan(100);
      expect(asked.count).toBeLessThanOrEqual(WAITING_MAX_AGE_SEC / FIXED_PAGE_RECHECK_SEC);
      expect(untold(SITES.united)).toEqual({});
      expect(lines.filter((l) => l.includes("no longer wait to be told")).length).toBe(1);
      const before = asked.count;
      minutes(120);
      await sender.announceFactChanges();
      expect(asked.count).toBe(before);
    }
    // Two weeks of half-hourly looks: five seconds were not enough on a busy machine.
  }, 30_000);

  test("a process on the build before this one drops the page from the queue: it is queued again and told once", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    SITES.airline.features.mcpPage = true;
    spend(SITES.airline, DAILY_URL_CAP);
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(waiting()).toEqual(["/mcp"]);
    // The old process checked the page against its own code, got a refusal
    // and wrote the queue back without it.
    db.query("DELETE FROM meta WHERE key = 'ALL:indexnowFactsWaiting'").run();
    minutes(25 * 60);
    await boot().announceFactChanges();
    expect(pathsFor(HUB)).toEqual(["/mcp"]);
    minutes(25 * 60);
    await boot().announceFactChanges();
    expect(received.length).toBe(1);
    expect(untold(SITES.airline)).toEqual({});
  });

  test("a page the other process already sent is not sent again", async () => {
    SITES.airline.features.mcpPage = false;
    await pagesNow.announceFactChanges();
    SITES.airline.features.mcpPage = true;
    spend(SITES.airline, DAILY_URL_CAP);
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(Object.keys(untold(SITES.airline))).toEqual(["/mcp"]);
    // The old process sent it a minute later and took it off the queue.
    minutes(1);
    setRow(
      `indexnowSent:${SITES.airline.key}`,
      JSON.stringify({ sent: [[`https://${HUB}/mcp`, Math.floor(clock / 1000)]] })
    );
    db.query("DELETE FROM meta WHERE key = 'ALL:indexnowFactsWaiting'").run();
    minutes(4);
    await boot().announceFactChanges();
    minutes(25 * 60);
    await boot().announceFactChanges();
    expect(received).toEqual([]);
    expect(untold(SITES.airline)).toEqual({});
    expect(waiting()).toEqual([]);
  });

  test("two processes that pass at once tell the first few of four new pages, once", async () => {
    await pagesNow.announceFactChanges();
    const real = app.fixedSitemapPages(SITES.united);
    const added = real.slice(-(FIXED_PAGES_PER_LOOK + 1));
    setRow(
      `indexnowFixedPages:${SITES.united.key}`,
      JSON.stringify(real.slice(0, real.length - added.length))
    );
    answer = { status: 200, delayMs: 60 };
    minutes(5);
    const [first, second] = [boot(), boot()];
    await Promise.all([first.announceFactChanges(), second.announceFactChanges()]);
    minutes(5);
    await Promise.all([first.announceFactChanges(), second.announceFactChanges()]);
    expect(pathsFor(UA)).toEqual(added.slice(0, FIXED_PAGES_PER_LOOK));
    expect(untold(SITES.united)).toEqual({});
  });

  test("a lost record forgets the pages noted as untold, and a broken note is survived", async () => {
    await pagesNow.announceFactChanges();
    spend(SITES.united, DAILY_URL_CAP);
    extra[UA] = ["/made-up"];
    minutes(5);
    await pagesNow.announceFactChanges();
    expect(Object.keys(untold(SITES.united))).toEqual(["/made-up"]);
    db.query("DELETE FROM meta WHERE key = ?").run(`ALL:indexnowFixedPages:${SITES.united.key}`);
    db.query("DELETE FROM meta WHERE key = 'ALL:indexnowFactsWaiting'").run();
    minutes(25 * 60);
    await boot().announceFactChanges();
    minutes(5);
    await boot().announceFactChanges();
    expect(received).toEqual([]);
    expect(untold(SITES.united)).toEqual({});

    for (const broken of ["{", "[1,2]", '"x"', "null", '{"/a/b":{"at":1},"/ok":{"at":"soon"}}']) {
      setRow(`indexnowFixedUntold:${SITES.united.key}`, broken);
      minutes(5);
      await boot().announceFactChanges();
    }
    expect(received).toEqual([]);
  });

  test("a note that holds more pages than a look allows queues only that many", async () => {
    await pagesNow.announceFactChanges();
    const real = app.fixedSitemapPages(SITES.united);
    const at = Math.floor(clock / 1000);
    setRow(
      `indexnowFixedUntold:${SITES.united.key}`,
      JSON.stringify(Object.fromEntries(real.map((p) => [p, { at }])))
    );
    minutes(5);
    await boot().announceFactChanges();
    expect(pathsFor(UA).length).toBe(FIXED_PAGES_PER_LOOK);
  });
});

describe("new-tail news has its own room", () => {
  const OWN_SHARE = DAILY_URL_CAP - OWN_SITE_TAIL_RESERVE;
  const now = () => Math.floor(clock / 1000);
  /** A ledger for `site` holding `tails` addresses of tails' announcements
   * and `others` of anything else, sent an hour ago. */
  const seed = (site: SiteConfig, tails: number, others: number) => {
    const at = now() - 3600;
    const of = (kind: string, n: number) =>
      Array.from({ length: n }, (_, i) => [`https://${site.canonicalHost}/seed-${kind}-${i}`, at]);
    const marked = of("tail", tails);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      `ALL:indexnowSent:${site.key}`,
      JSON.stringify({ sent: [...marked, ...of("other", others)], tails: marked })
    );
  };
  const sentTo = (host: string) => forHost(host).reduce((n, s) => n + s.urlList.length, 0);

  test("the rule: on an airline's own site edits and pings hold ten, on the hub twenty, whatever tails used", () => {
    expect(OWN_SHARE).toBe(10);
    expect(yieldingRoom({ sent: 0, tailSent: 0, hub: false })).toBe(OWN_SHARE);
    expect(yieldingRoom({ sent: 0, tailSent: 0, hub: true })).toBe(
      DAILY_URL_CAP - FACT_TAIL_RESERVE
    );
    // Thirty of the forty are tails' own on an airline's site: five
    // announcements of six addresses.
    expect(yieldingRoom({ sent: OWN_SHARE, tailSent: 0, hub: false })).toBe(0);
    expect(yieldingRoom({ sent: OWN_SHARE + 18, tailSent: 18, hub: false })).toBe(0);
    // A tail that went takes none of their room.
    expect(yieldingRoom({ sent: 24, tailSent: 24, hub: false })).toBe(OWN_SHARE);
    // The last places are never theirs.
    expect(yieldingRoom({ sent: 33, tailSent: 33, hub: false })).toBe(2);
    expect(yieldingRoom({ sent: DAILY_URL_CAP - EDIT_TAIL_FLOOR, tailSent: 35, hub: false })).toBe(
      0
    );
  });

  test("a status ping leaves the tails their places: past the pings' and edits' ten it is shed", async () => {
    seed(SITES.united, 0, OWN_SHARE);
    expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
    expect(received).toEqual([]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "ping", airline: "united", status: "shed" },
    ]);
    // A tail's own addresses take none of the pings' room.
    seed(SITES.united, 24, OWN_SHARE - 3);
    expect(await indexNow.submit("UA", ["/", "/fleet", "/fleet/N501GJ"])).toBe("success");
    expect(sentTo(UA)).toBe(3);
  });

  test("a ping sends what fits of it, and renders nothing when none does", async () => {
    let renders = 0;
    const counting = build({
      dispatch: (request) => {
        renders++;
        return app.dispatch(request);
      },
    });
    seed(SITES.united, 0, OWN_SHARE - 2);
    expect(await counting.submit("UA", ["/", "/fleet", "/fleet/N501GJ"])).toBe("success");
    expect(pathsFor(UA)).toEqual(["/", "/fleet"]);
    renders = 0;
    minutes(11);
    expect(await counting.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
    expect(renders).toBe(0);
  });

  test("five new tails in a day go at their first pass on both sites, through a day's pings and edits", async () => {
    const timelines = structuredClone(ROLLOUT_TIMELINES);
    const sender = build({ timelines: () => timelines });
    await sender.announceNewTails();
    await sender.announceFactChanges();
    // The day's other news first: an edit, and more pings than may go.
    timelines.UA?.milestones.push({
      date: "2026-11-26",
      title: "A test milestone",
      fact: "Something happened.",
      source: { label: "Test", url: "https://example.com/m", published: "2026-11-26" },
    });
    await sender.announceFactChanges();
    for (let i = 0; i < 8; i++) {
      minutes(20);
      await sender.submit("UA", ["/", "/fleet", `/check-flight/UA${100 + i}`, "/fleet/N501GJ"]);
    }
    const before = sentTo(UA);
    expect(before).toBeLessThanOrEqual(OWN_SHARE);

    for (let i = 0; i < 5; i++) {
      const name = `N5${i}7GJ`;
      minutes(38);
      listUnited(name);
      // The first-read ping that comes just before the tail is counted.
      await sender.submit("UA", ["/", "/fleet", "/newly-equipped", "/feed.xml", `/fleet/${name}`]);
      minutes(2);
      await sender.announceNewTails();
      await sender.announceFactChanges();
      expect(pathsFor(UA), name).toContain(`/fleet/${name}`);
      expect(forHost(HUB).length, name).toBe(i + 1);
    }
    expect(
      JSON.parse(
        (
          db.query("SELECT value FROM meta WHERE key = 'UA:indexnowWaiting'").get() as {
            value: string;
          } | null
        )?.value ?? "[]"
      )
    ).toEqual([]);
    expect(sentTo(UA)).toBeLessThanOrEqual(DAILY_URL_CAP);
    expect(sentTo(HUB)).toBeLessThanOrEqual(DAILY_URL_CAP);
  });

  describe("while a tail's announcement waits for room", () => {
    /** United's site with six places free (so a ping or an edit has one),
     * and three new tails, whose announcement needs more than that. */
    const tailWaits = async (sender: IndexNow) => {
      await sender.announceNewTails();
      seed(SITES.united, DAILY_URL_CAP - 6, 0);
      listUnited("N502GJ", "Boeing 737-900");
      listUnited("N503GJ", "Boeing 787-9");
      listUnited("N504GJ", "Airbus A321neo");
      await sender.announceNewTails();
      expect(forHost(UA)).toEqual([]);
      expect(forHost(HUB).length).toBe(1);
      counted.length = 0;
    };

    test("a status ping is shed, though places are free and the pings' share is unused", async () => {
      await tailWaits(indexNow);
      expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
      expect(forHost(UA)).toEqual([]);
      expect(counted).toEqual([
        { vendor: "indexnow", type: "ping", airline: "united", status: "shed" },
      ]);
      // Off their airline's list the tails' pages would not serve and
      // nothing is tried for them: they hold nothing back.
      for (const name of ["N502GJ", "N503GJ", "N504GJ"]) {
        db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(name);
        db.query("DELETE FROM united_fleet WHERE tail_number = ?").run(name);
      }
      expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("success");
    });

    test("an edited page and a new page wait, render nothing, and go at the pass the tail goes", async () => {
      const timelines = structuredClone(ROLLOUT_TIMELINES);
      const facts = structuredClone(AIRLINE_FACTS);
      let renders = 0;
      const extra: string[] = [];
      const sender = build({
        facts: () => facts,
        timelines: () => timelines,
        fixedPages: (site) => [
          ...app.fixedSitemapPages(site),
          ...(site === SITES.united ? extra : []),
        ],
        dispatch: (request) => {
          renders++;
          const url = new URL(request.url);
          return url.pathname === "/made-up"
            ? Promise.resolve(
                new Response("<title>ok</title>", { headers: { "content-type": "text/html" } })
              )
            : app.dispatch(request);
        },
      });
      await sender.announceFactChanges();
      await tailWaits(sender);
      timelines.UA?.milestones.push({
        date: "2026-11-26",
        title: "A test milestone",
        fact: "Something happened.",
        source: { label: "Test", url: "https://example.com/m", published: "2026-11-26" },
      });
      extra.push("/made-up");
      renders = 0;
      await sender.announceFactChanges();
      expect(forHost(UA)).toEqual([]);
      expect(renders).toBe(0);
      expect(counted).toEqual([
        { vendor: "indexnow", type: "fact", airline: "united", status: "shed" },
      ]);

      // The hub is not held back by a tail that waits for United's site alone.
      const entry = facts.find((e) => !e.trackedCode) as AirlineFactsEntry;
      entry.facts.push({
        fact: "A new dated fact.",
        asOf: "2026-11-26",
        source: { label: "Test", url: "https://example.com/f" },
      } as AirlineFactsEntry["facts"][number]);
      await sender.announceFactChanges();
      expect(pathsFor(HUB)).toContain(`/airlines/${entry.slug}`);

      // The seeded day ages out: the tails go first, then what held back.
      minutes(23 * 60 + 5);
      await sender.announceNewTails();
      await sender.announceFactChanges();
      const sends = forHost(UA).map((s) => s.urlList.map((u) => new URL(u).pathname));
      expect(sends.length).toBe(2);
      expect(sends[0]).toContain("/fleet/N502GJ");
      expect(sends[1].sort()).toEqual(["/made-up", "/timeline"]);
    });

    test("a tail that has waited a day holds nothing back", async () => {
      await tailWaits(indexNow);
      // Tails' own news keeps the day full, so it still waits a day on.
      minutes(23 * 60 + 30);
      seed(SITES.united, DAILY_URL_CAP - 6, 0);
      await indexNow.announceNewTails();
      expect(forHost(UA)).toEqual([]);
      expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
      minutes(31);
      expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("success");
    });
  });
});

describe("a first-read count that is taken back", () => {
  const now = () => Math.floor(clock / 1000);
  const OWN_SHARE = DAILY_URL_CAP - OWN_SITE_TAIL_RESERVE;
  const SUMMARY = ["/", "/fleet", "/newly-equipped", "/feed.xml"];
  /** United's ledger holding `others` addresses of pings and edits and
   * `tails` of tails' announcements, sent `agoMin` minutes ago. */
  const seed = (others: number, tails = 0, agoMin = 60) => {
    const at = now() - agoMin * 60;
    const of = (kind: string, n: number) =>
      Array.from({ length: n }, (_, i) => [`https://${UA}/seed-${kind}-${i}`, at]);
    const marked = of("tail", tails);
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)").run(
      JSON.stringify({ sent: [...marked, ...of("other", others)], tails: marked })
    );
  };
  /** What the first-read rule writes when it takes a count back. */
  const unCount = (tail: string) => {
    db.query(
      "UPDATE starlink_planes SET verified_wifi = 'Viasat', verified_at = ? WHERE TailNumber = ?"
    ).run(now(), tail);
    db.query(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat', verified_at = ? WHERE tail_number = ?"
    ).run(now(), tail);
  };
  const waiting = () =>
    JSON.parse(
      (
        db.query("SELECT value FROM meta WHERE key = 'UA:indexnowTakenBack'").get() as {
          value: string;
        } | null
      )?.value ?? "[]"
    ) as Array<{ tail: string; at: number; paths: string[] }>;
  const timesSent = (path: string) => pathsFor(UA).filter((p) => p === path).length;
  const sentTo = (host: string) => forHost(host).reduce((n, s) => n + s.urlList.length, 0);
  async function passes(n: number, sender: IndexNow = indexNow) {
    for (let i = 0; i < n; i++) {
      minutes(5);
      await sender.announceNewTails();
      await sender.announceFactChanges();
    }
  }

  beforeEach(async () => {
    listUnited("N502GJ");
    await indexNow.announceNewTails();
    await indexNow.announceFactChanges();
    unCount("N502GJ");
  });

  test("the tail's own page reads noindex once its count is taken back", async () => {
    const res = await app.dispatch(req("/fleet/N502GJ", UA));
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/<meta name="robots" content="[^"]*noindex/);
  });

  test("its pages are told, the tail's own first though it reads noindex", async () => {
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ", ...SUMMARY]);
    expect(forHost(HUB)).toEqual([]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "ping", airline: "united", status: "success" },
    ]);
    expect(waiting()).toEqual([]);
    await passes(3);
    expect(received.length).toBe(1);
  });

  test("a status ping never names a noindex page, a take-back only the tail's own", async () => {
    expect(await indexNow.submit("UA", ["/fleet/N502GJ"])).toBe("noop");
    // A summary page that stopped indexing is not sent by a take-back either.
    const sender = build({
      dispatch: (request) =>
        new URL(request.url).pathname === "/feed.xml"
          ? Promise.resolve(new Response("", { headers: { "x-robots-tag": "noindex" } }))
          : app.dispatch(request),
    });
    expect(await sender.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ", "/", "/fleet", "/newly-equipped"]);
    expect(waiting()).toEqual([]);
  });

  test("its own page goes though pings and edits hold their whole share, where a status ping is shed; its summary pages wait for a place in that share", async () => {
    seed(OWN_SHARE);
    expect(await indexNow.submit("UA", ["/", "/fleet", "/fleet/N501GJ"])).toBe("shed");
    expect(received).toEqual([]);
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ"]);
    expect(waiting().map((w) => w.paths)).toEqual([SUMMARY]);
    await passes(3);
    expect(received.length).toBe(1);
    // The seeded share ages out an hour short of a day later.
    minutes(22 * 60 + 50);
    await passes(1);
    expect(pathsFor(UA).slice(1)).toEqual(SUMMARY);
    expect(waiting()).toEqual([]);
    await passes(3);
    expect(received.length).toBe(2);
  });

  test("the summary pages take what the share has free, in order; the rest waits and goes when a place is free, once", async () => {
    // Seven of the share's ten are held; the tail's own page is the eighth.
    seed(OWN_SHARE - 3);
    const lines = await logged(async () => {
      expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    });
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ", "/", "/fleet"]);
    expect(waiting().map((w) => w.paths)).toEqual([["/newly-equipped", "/feed.xml"]]);
    expect(lines).toContain(
      `IndexNow: 3 page(s) submitted for ${UA} (engine answered 200): count taken back: 1 tail, 2 summary (/fleet/N502GJ, /, /fleet)`
    );
    expect(lines).toContain(
      `IndexNow: 2 page(s) of 1 UA taken-back count(s) wait to be told for ${UA}`
    );

    await passes(3);
    expect(received.length).toBe(1);
    // The seeded day ages out an hour short of a day later.
    minutes(22 * 60 + 50);
    await passes(1);
    expect(pathsFor(UA).slice(3)).toEqual(["/newly-equipped", "/feed.xml"]);
    expect(waiting()).toEqual([]);
    await passes(4);
    expect(received.length).toBe(2);
    for (const path of ["/fleet/N502GJ", ...SUMMARY]) expect(timesSent(path), path).toBe(1);
  });

  test("outside the share only the tail's own page goes: with three places free and the share spent, it alone", async () => {
    seed(DAILY_URL_CAP - 3);
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ"]);
    expect(waiting().map((w) => w.paths)).toEqual([SUMMARY]);
    await passes(6);
    expect(sentTo(UA)).toBe(1);
  });

  test("with no place at all it waits, renders nothing, survives a restart, and is told at the first pass with room", async () => {
    let renders = 0;
    const counting = build({
      dispatch: (request) => {
        renders++;
        return app.dispatch(request);
      },
    });
    seed(DAILY_URL_CAP);
    expect(await counting.takeBack("UA", "N502GJ")).toBe("shed");
    expect(renders).toBe(0);
    expect(received).toEqual([]);
    expect(counted).toEqual([
      { vendor: "indexnow", type: "ping", airline: "united", status: "shed" },
    ]);
    expect(waiting().map((w) => w.tail)).toEqual(["N502GJ"]);

    const restarted = build();
    await passes(2, restarted);
    expect(received).toEqual([]);
    minutes(23 * 60);
    await passes(1, restarted);
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ", ...SUMMARY]);
    expect(waiting()).toEqual([]);
    await passes(3, restarted);
    expect(received.length).toBe(1);
  });

  test("the site never passes its cap, whatever waits", async () => {
    seed(DAILY_URL_CAP - 1);
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ"]);
    await passes(6);
    expect(sentTo(UA)).toBe(1);
    expect(waiting().map((w) => w.paths)).toEqual([SUMMARY]);
  });

  test("taken back in a pause, or answered with a failure: tried again and told once", async () => {
    answer = { status: 429, headers: { "retry-after": "1800" } };
    expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("rate_limited");
    answer = { status: 200 };
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("shed");
    expect(waiting().map((w) => w.paths.length)).toEqual([5]);
    await passes(5);
    expect(received.length).toBe(1);

    // The pause ends; the first try is refused, and it is tried again.
    answer = { status: 500 };
    minutes(10);
    await passes(1);
    expect(received.length).toBe(2);
    expect(received[1].urlList.length).toBe(5);
    expect(waiting().map((w) => w.paths.length)).toEqual([5]);
    answer = { status: 200 };
    await passes(4);
    expect(received.length).toBe(3);
    // The refused ping and the refused try spent six of the share's ten, and
    // the own page is the seventh: three summary pages fit, the last waits.
    expect(received[2].urlList.map((u) => new URL(u).pathname)).toEqual([
      "/fleet/N502GJ",
      "/",
      "/fleet",
      "/newly-equipped",
    ]);
    expect(waiting().map((w) => w.paths)).toEqual([["/feed.xml"]]);
    minutes(24 * 60);
    await passes(2);
    expect(waiting()).toEqual([]);
    for (const path of ["/fleet/N502GJ", ...SUMMARY]) {
      const accepted = received.slice(2).flatMap((s) => s.urlList.map((u) => new URL(u).pathname));
      expect(accepted.filter((p) => p === path).length, path).toBe(1);
    }
  });

  test("while a new tail waits for the site its own page goes, and its summary pages do not: the tail's announcement names them", async () => {
    // Four places free: the new tail's six do not fit, and none of its
    // summary pages was told today.
    seed(0, DAILY_URL_CAP - 4, 23 * 60);
    listUnited("N503GJ");
    await indexNow.announceNewTails();
    expect(forHost(UA)).toEqual([]);
    expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("shed");

    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ"]);
    await passes(2);
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ"]);
    // The day ages out: the tail goes whole, and its announcement names the
    // pages the take-back still owed, so nothing is sent twice.
    minutes(51);
    await passes(1);
    expect(pathsFor(UA).slice(1).sort()).toEqual([...SUMMARY, "/fleet/N503GJ"].sort());
    expect(waiting()).toEqual([]);
    await passes(3);
    for (const path of SUMMARY) expect(timesSent(path), path).toBe(1);
  });

  test("while its pages wait, a status ping and an edited page hold back, and go once it is told", async () => {
    const timelines = structuredClone(ROLLOUT_TIMELINES);
    const sender = build({ timelines: () => timelines });
    await sender.announceFactChanges();
    seed(0, DAILY_URL_CAP);
    expect(await sender.takeBack("UA", "N502GJ")).toBe("shed");
    // The tails' own addresses age out: places are free and the share unused.
    minutes(23 * 60 + 1);
    timelines.UA?.milestones.push({
      date: "2026-11-26",
      title: "A test milestone",
      fact: "Something happened.",
      source: { label: "Test", url: "https://example.com/m", published: "2026-11-26" },
    });
    counted.length = 0;
    expect(await sender.submit("UA", ["/fleet/N501GJ"])).toBe("shed");
    await sender.announceFactChanges();
    expect(received).toEqual([]);
    expect(counted.map((t) => `${t.type} ${t.status}`)).toEqual(["ping shed", "fact shed"]);

    await sender.announceNewTails();
    expect(pathsFor(UA)).toEqual(["/fleet/N502GJ", ...SUMMARY]);
    await sender.announceFactChanges();
    expect(pathsFor(UA).slice(5)).toEqual(["/timeline"]);
    minutes(11);
    expect(await sender.submit("UA", ["/fleet/N501GJ"])).toBe("success");
  });

  test("a page another accepted send named since is not sent again", async () => {
    seed(DAILY_URL_CAP);
    expect(await indexNow.takeBack("UA", "N502GJ")).toBe("shed");
    // A new tail and just the places it needs: its announcement goes first
    // in the pass and names every summary page.
    minutes(5);
    seed(DAILY_URL_CAP - 5);
    listUnited("N503GJ");
    await indexNow.announceNewTails();
    expect(forHost(UA).length).toBe(1);
    expect(pathsFor(UA)).toContain("/fleet/N503GJ");
    expect(waiting().map((w) => w.paths)).toEqual([["/fleet/N502GJ"]]);
    minutes(23 * 60);
    await passes(1);
    expect(pathsFor(UA).at(-1)).toBe("/fleet/N502GJ");
    for (const path of SUMMARY) expect(timesSent(path), path).toBe(1);
  });

  test("a count made again and taken back again is one entry, from the later time", async () => {
    seed(DAILY_URL_CAP);
    await indexNow.takeBack("UA", "N502GJ");
    const first = waiting()[0].at;
    minutes(30);
    await indexNow.takeBack("UA", "N502GJ");
    expect(waiting().length).toBe(1);
    expect(waiting()[0].at).toBe(first + 30 * 60);
  });

  test("what waits is bounded: by number, and by the longest wait", async () => {
    seed(DAILY_URL_CAP);
    for (let i = 0; i < WAITING_MAX_TAILS + 5; i++) await indexNow.takeBack("UA", `N${10000 + i}`);
    expect(waiting().length).toBe(WAITING_MAX_TAILS);
    expect(waiting().at(-1)?.tail).toBe(`N${10000 + WAITING_MAX_TAILS + 4}`);

    // An engine that never answers for seven days: nothing is told, and the
    // entries fall off.
    answer = { status: 500 };
    const lines = await logged(async () => {
      for (let h = 0; h <= WAITING_MAX_AGE_SEC / 3600; h += 6) {
        minutes(6 * 60);
        await indexNow.announceNewTails();
      }
    });
    expect(waiting()).toEqual([]);
    expect(lines.some((l) => l.includes("taken-back count(s) no longer wait to be told"))).toBe(
      true
    );
  });

  test("a tail that is other people's text never becomes an address, and a broken row is survived", async () => {
    for (const tail of ["N12/../../admin", "//evil.example/x", "N1 2", "N12?x=1", "N12#f", ""]) {
      await indexNow.takeBack("UA", tail);
    }
    for (const s of received) {
      for (const u of s.urlList) {
        expect(new URL(u).host).toBe(UA);
        expect(u).not.toMatch(/evil|admin|\s|\?|#|\.\./);
      }
    }
    received = [];
    minutes(24 * 60);
    for (const row of [
      "not json",
      "{}",
      '[{"tail":"N502GJ","at":"x","paths":["/"]}]',
      `[{"tail":"N502GJ","at":${now()},"paths":["/admin","https://evil.example/","/check-flight/UA1"]}]`,
    ]) {
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:indexnowTakenBack', ?)").run(
        row
      );
      await indexNow.announceNewTails();
    }
    expect(received).toEqual([]);
  });

  test("a site that is not live is told nothing and keeps nothing", async () => {
    expect(await indexNow.takeBack("HA", "N380HA")).toBe("noop");
    expect(db.query("SELECT 1 FROM meta WHERE key = 'HA:indexnowTakenBack'").get()).toBeNull();
    expect(received).toEqual([]);
  });

  describe("the leaks the look at the queue found", () => {
    const OWN = "/fleet/N502GJ";
    const ledger = () =>
      JSON.parse(
        (
          db.query("SELECT value FROM meta WHERE key = 'ALL:indexnowSent:united'").get() as {
            value: string;
          }
        ).value
      ) as { sent: Array<[string, number]>; missed?: Array<[string, number]> };
    /** Resolves once the stand-in engine holds `n` POSTs: the last is in
     * flight for the answer's delay. */
    const posted = async (n: number) => {
      while (received.length < n) await Bun.sleep(2);
    };
    /** What the first-read rule writes when a count is made again. */
    const reCount = (tail: string) => {
      db.query("UPDATE starlink_planes SET verified_wifi = 'Starlink' WHERE TailNumber = ?").run(
        tail
      );
      db.query(
        "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = 'Starlink' WHERE tail_number = ?"
      ).run(tail);
    };
    /** Every address posted, accepted or not, in any 24 hours ending at a post. */
    const peak = (posts: Array<{ at: number; host: string; n: number }>, host: string) => {
      const mine = posts.filter((p) => p.host === host);
      return Math.max(
        0,
        ...mine.map((s) =>
          mine
            .filter((o) => o.at <= s.at && s.at - o.at < 24 * 3600_000)
            .reduce((n, o) => n + o.n, 0)
        )
      );
    };

    for (const [name, refusal, timeoutMs] of [
      ["a 500", { status: 500, delayMs: 150 }, 2000],
      ["a 403", { status: 403, delayMs: 150 }, 2000],
      ["no answer in time", { status: 200, delayMs: 700 }, 200],
    ] as const) {
      test(`a send answered with ${name} while another sender call looks at the queue is not lost: it stays queued and is told once`, async () => {
        const sender = build({ timeoutMs });
        answer = refusal;
        // The verifier's own call, and the five-minute pass inside its POST.
        const event = sender.takeBack("UA", "N502GJ");
        await posted(1);
        // In flight, the ledger reads every address of the send as not
        // accepted: so does a process on the build before this one.
        const inFlight = ledger();
        expect(inFlight.sent.length).toBe(5);
        expect((inFlight.missed ?? []).map(([a]) => a.slice(`https://${UA}`.length))).toEqual([
          OWN,
          ...SUMMARY,
        ]);
        await sender.announceNewTails();
        expect(waiting().map((w) => w.paths)).toEqual([[OWN, ...SUMMARY]]);
        expect(await event).toBe(timeoutMs < 1000 ? "timeout" : "error");
        expect(received.length).toBe(1);
        expect(waiting().map((w) => w.paths)).toEqual([[OWN, ...SUMMARY]]);

        // The engine is back: the take-back is told at the first pass after
        // the back-off, whole, and never again.
        await Bun.sleep(timeoutMs < 1000 ? 600 : 0);
        answer = { status: 200 };
        const before = received.length;
        await passes(3, sender);
        expect(received.length).toBe(before + 1);
        expect(received[before].urlList.map((u) => new URL(u).pathname)).toEqual([OWN, ...SUMMARY]);
        expect(waiting()).toEqual([]);
        expect(ledger().missed?.length).toBe(5);
        await passes(24 * 12 + 3, sender);
        expect(received.length).toBe(before + 1);
      });
    }

    test("an accepted send is settled at its answer, and another call inside its POST sends nothing twice", async () => {
      answer = { status: 200, delayMs: 150 };
      const event = indexNow.takeBack("UA", "N502GJ");
      await posted(1);
      await indexNow.announceNewTails();
      expect(waiting().map((w) => w.paths.length)).toEqual([5]);
      expect(await event).toBe("success");
      expect(waiting()).toEqual([]);
      expect(ledger().missed).toBeUndefined();
      await passes(3);
      expect(received.length).toBe(1);
    });

    test("two processes on one database file: one's refused send, the other's pass inside it, and the take-back is still told once", async () => {
      const path = join(tmpdir(), `indexnow-two-${process.pid}-${Date.now()}.sqlite`);
      const first = openFileDb(path);
      const second = openFileDb(path);
      try {
        addPlane(first, "N502GJ", "Starlink", { aircraft: "Boeing 737-900" });
        addFleet(first, "N502GJ", "confirmed", {
          verifiedWifi: "Starlink",
          aircraftType: "Boeing 737-900",
        });
        const sharedKey = ensureIndexNowKey(first, {}) as string;
        const of = (handle: Database) =>
          createIndexNow({
            db: handle,
            key: sharedKey,
            dispatch: createApp(handle).dispatch,
            endpoint,
            now: () => clock,
            timeoutMs: 2000,
          });
        const [one, two] = [of(first), of(second)];
        await one.announceNewTails();
        await two.announceNewTails();
        first
          .query("UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = 'N502GJ'")
          .run();
        first
          .query(
            "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat' WHERE tail_number = 'N502GJ'"
          )
          .run();
        const queue = () =>
          JSON.parse(
            (
              second.query("SELECT value FROM meta WHERE key = 'UA:indexnowTakenBack'").get() as {
                value: string;
              } | null
            )?.value ?? "[]"
          ) as Array<{ paths: string[] }>;

        answer = { status: 500, delayMs: 150 };
        const event = one.takeBack("UA", "N502GJ");
        await posted(1);
        await two.announceNewTails();
        expect(await event).toBe("error");
        expect(received.length).toBe(1);
        // Every page of the refused send still waits (which summary pages
        // serve on this bare database is not the point).
        const refused = received[0].urlList.map((u) => new URL(u).pathname);
        expect(refused[0]).toBe(OWN);
        expect(refused.length).toBeGreaterThan(1);
        expect(queue().map((w) => w.paths)).toEqual([refused]);

        answer = { status: 200 };
        for (let i = 0; i < 4; i++) {
          minutes(5);
          await Promise.all([one.announceNewTails(), two.announceNewTails()]);
        }
        expect(received.length).toBe(2);
        expect(received[1].urlList.map((u) => new URL(u).pathname)).toEqual(refused);
        expect(queue()).toEqual([]);
      } finally {
        first.close();
        second.close();
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          rmSync(path + suffix, { force: true });
      }
    });

    test("a new tail's announcement refused while a second pass looks keeps waiting, and goes once", async () => {
      listUnited("N503GJ");
      answer = { status: 500, delayMs: 150 };
      statusFor = { [HUB]: 200 };
      const pass = indexNow.announceNewTails();
      // The second pass finds every page inside the gap of the send in flight.
      await posted(1);
      expect(forHost(UA).length).toBe(1);
      await build().announceNewTails();
      await pass;
      expect(forHost(UA).length).toBe(1);
      answer = { status: 200 };
      await passes(3);
      expect(forHost(UA).length).toBe(2);
      expect(pathsFor(UA).filter((p) => p === "/fleet/N503GJ").length).toBe(2);
      await passes(6);
      expect(forHost(UA).length).toBe(2);
    });

    test("a count that flickers hourly for a day names the plane's pages once in 24 hours, and no new tail waits for it", async () => {
      const posts: Array<{ at: number; host: string; n: number }> = [];
      const from = clock;
      const HOUR = 3600_000;
      const tails: Array<{ tail: string; at: number; told: number | null }> = [];
      let seen = 0;
      // Hour 0 taken back, hour 1 counted again, and so on: twelve take-backs,
      // the last at hour 22. Five new tails come at hours 4, 8, 12, 16, 20.
      for (let tick = 0; tick < 50 * 12; tick++) {
        const since = clock - from;
        if (since <= 22 * HOUR && since % HOUR === 0) {
          if ((since / HOUR) % 2 === 0) {
            unCount("N502GJ");
            await indexNow.takeBack("UA", "N502GJ");
          } else {
            reCount("N502GJ");
            await indexNow.submit("UA", [...SUMMARY, OWN]);
          }
        }
        for (const [i, h] of [4, 8, 12, 16, 20].entries()) {
          if (since === h * HOUR) {
            listUnited(`N70${i}AA`);
            tails.push({ tail: `N70${i}AA`, at: clock, told: null });
          }
        }
        await indexNow.announceNewTails();
        await indexNow.announceFactChanges();
        for (; seen < received.length; seen++) {
          posts.push({ at: clock, host: received[seen].host, n: received[seen].urlList.length });
        }
        for (const t of tails) {
          if (t.told === null && pathsFor(UA).includes(`/fleet/${t.tail}`)) t.told = clock;
        }
        minutes(5);
      }
      const ownAt = posts.flatMap((p, i) =>
        received[i].host === UA && received[i].urlList.includes(`https://${UA}${OWN}`)
          ? [(p.at - from) / HOUR]
          : []
      );
      // As a take-back's noindex page: told at the first take-back, and once
      // more a day later for the last one. (Counted again, the page is also
      // named by that count's status ping while the share has room.)
      const asTakeBack = ownAt.filter((h) => h === 0 || h >= 24);
      expect(asTakeBack.length).toBe(2);
      expect(asTakeBack[0]).toBe(0);
      expect(asTakeBack[1]).toBeGreaterThanOrEqual(24);
      expect(asTakeBack[1]).toBeLessThan(24.2);
      // The share bounds the rest: pings and the take-backs' summary pages.
      const inDay = posts.filter((p) => p.host === UA && p.at - from < 24 * HOUR);
      expect(inDay.reduce((n, p) => n + p.n, 0)).toBeLessThanOrEqual(DAILY_URL_CAP);
      expect(peak(posts, UA)).toBeLessThanOrEqual(DAILY_URL_CAP);
      expect(tails.map((t) => (t.told === null ? null : t.told - t.at))).toEqual([0, 0, 0, 0, 0]);
      expect(waiting()).toEqual([]);
    }, 120_000);

    test("taken back again inside the day: the later take-back waits for the plane's day to pass, holds no ping back, and is then told once", async () => {
      expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
      expect(pathsFor(UA)).toEqual([OWN, ...SUMMARY]);
      minutes(60);
      reCount("N502GJ");
      minutes(60);
      unCount("N502GJ");
      expect(await indexNow.takeBack("UA", "N502GJ")).toBe("noop");
      expect(waiting().map((w) => w.paths)).toEqual([[OWN, ...SUMMARY]]);
      expect(received.length).toBe(1);
      // Nothing of it may go yet, so nothing is held back for it.
      expect(await indexNow.submit("UA", ["/fleet/N501GJ"])).toBe("success");
      await passes(12 * 21);
      expect(received.length).toBe(2);
      // A day after its pages were told, they are told again, once.
      minutes(55);
      await passes(2);
      expect(received.length).toBe(3);
      expect(received[2].urlList.map((u) => new URL(u).pathname)).toEqual([OWN, ...SUMMARY]);
      expect(waiting()).toEqual([]);
      await passes(12);
      expect(received.length).toBe(3);
    });

    test("another plane's take-back the same day is not held: the bound is each plane's own", async () => {
      listUnited("N504GJ");
      await passes(3);
      received = [];
      unCount("N504GJ");
      expect(await indexNow.takeBack("UA", "N502GJ")).toBe("success");
      minutes(30);
      expect(await indexNow.takeBack("UA", "N504GJ")).toBe("success");
      expect(pathsFor(UA)).toEqual([OWN, ...SUMMARY, "/fleet/N504GJ", ...SUMMARY]);
      expect(waiting()).toEqual([]);
    });

    for (const [name, broken] of [
      ["a 500", () => Promise.resolve(new Response("", { status: 500 }))],
      ["a handler that throws", () => Promise.reject(new Error("render failed"))],
    ] as const) {
      test(`one self-check of the tail's own page answered with ${name}: it keeps waiting, is checked again an hour later, and is told once`, async () => {
        let failing = true;
        let checks = 0;
        const sender = build({
          dispatch: (request) => {
            if (new URL(request.url).pathname !== OWN) return app.dispatch(request);
            checks++;
            return failing ? broken() : app.dispatch(request);
          },
        });
        expect(await sender.takeBack("UA", "N502GJ")).toBe("success");
        expect(pathsFor(UA)).toEqual(SUMMARY);
        expect(waiting().map((w) => w.paths)).toEqual([[OWN]]);
        expect(checks).toBe(1);
        // Inside the hour it is not rendered again, and holds no ping back.
        await passes(TAKEN_BACK_RECHECK_SEC / 300 - 1, sender);
        expect(checks).toBe(1);
        expect(await sender.submit("UA", ["/fleet/N501GJ"])).toBe("success");
        failing = false;
        await passes(1, sender);
        expect(checks).toBe(2);
        expect(pathsFor(UA).at(-1)).toBe(OWN);
        expect(waiting()).toEqual([]);
        await passes(14, sender);
        expect(timesSent(OWN)).toBe(1);
        expect(checks).toBe(2);
      });
    }

    test("an own page that never answers 200 is checked hourly, never sent, and given up after the longest wait", async () => {
      let checks = 0;
      const sender = build({
        dispatch: (request) => {
          if (new URL(request.url).pathname !== OWN) return app.dispatch(request);
          checks++;
          return Promise.resolve(new Response("", { status: 404 }));
        },
      });
      await sender.takeBack("UA", "N502GJ");
      const lines = await logged(async () => {
        for (let m = 0; m <= WAITING_MAX_AGE_SEC / 60 + 60; m += 20) {
          minutes(20);
          await sender.announceNewTails();
        }
      });
      expect(timesSent(OWN)).toBe(0);
      expect(checks).toBeGreaterThan(100);
      expect(checks).toBeLessThanOrEqual(WAITING_MAX_AGE_SEC / TAKEN_BACK_RECHECK_SEC + 1);
      expect(waiting()).toEqual([]);
      expect(
        lines.filter((l) => l.includes("taken-back count(s) no longer wait to be told")).length
      ).toBe(1);
    });

    test("a tail that does not match the airline's tail pattern is never queued, and such a row is never sent", async () => {
      const strays = [
        "../check-flight",
        "..%2Fcheck-flight",
        "A7-BAA",
        "methodology",
        "n502gj",
        "",
      ];
      const lines: string[] = [];
      const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
      try {
        for (const tail of strays) expect(await indexNow.takeBack("UA", tail), tail).toBe("noop");
      } finally {
        spy.mockRestore();
      }
      expect(db.query("SELECT 1 FROM meta WHERE key = 'UA:indexnowTakenBack'").get()).toBeNull();
      expect(received).toEqual([]);
      expect(lines.length).toBe(strays.length);
      for (const line of lines) expect(line).not.toMatch(/check-flight|A7-BAA|methodology/);

      // A row another build or a broken write left: only the airline's own
      // tails are read from it.
      db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('UA:indexnowTakenBack', ?)").run(
        JSON.stringify([
          { tail: "../check-flight", at: now(), paths: ["/fleet/../check-flight", "/"] },
          { tail: "A7-BAA", at: now(), paths: ["/fleet/A7-BAA"] },
          { tail: "N502GJ", at: now(), paths: [OWN] },
        ])
      );
      await passes(1);
      expect(pathsFor(UA)).toEqual([OWN]);
      expect(waiting()).toEqual([]);
    });

    test("the log lines say how many addresses of which kind went and the engine's code; no metric gains a call or a tag", async () => {
      // Four places free, and N502GJ's announcement named the summary pages
      // today: the new tail's goes without the last of them.
      const at = now() - 1800;
      const told = SUMMARY.map((p) => [`https://${UA}${p}`, at]);
      db.query(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('ALL:indexnowSent:united', ?)"
      ).run(
        JSON.stringify({
          sent: [
            ...told,
            ...Array.from({ length: DAILY_URL_CAP - 8 }, (_, i) => [`https://${UA}/seed-${i}`, at]),
          ],
          tails: told,
        })
      );
      listUnited("N503GJ");
      counted.length = 0;
      answer = { status: 202 };
      const first = await logged(() => indexNow.announceNewTails());
      const cut = ["/", "/fleet", "/newly-equipped", "/fleet/N503GJ"];
      expect(pathsFor(UA)).toEqual(cut);
      expect(first).toContain(
        `IndexNow: 4 page(s) submitted for ${UA} (engine answered 202): new tail(s) N503GJ: 3 summary, 1 tail (${cut.join(", ")})`
      );
      const hub = first.map((l) => l.match(SUBMITTED)).find((m) => m?.[2] === HUB);
      expect(hub?.[3]).toBe("202");
      expect(hub?.[4]).toMatch(/^new tail\(s\) N503GJ: \d summary \(\/.*\)$/);

      minutes(24 * 60 + 1);
      seed(OWN_SHARE);
      answer = { status: 200 };
      const second = await logged(() => indexNow.takeBack("UA", "N502GJ"));
      expect(second).toContain(
        `IndexNow: 1 page(s) submitted for ${UA} (engine answered 200): count taken back: 1 tail (${OWN})`
      );
      for (const tags of counted) {
        expect(Object.keys(tags).sort()).toEqual(["airline", "status", "type", "vendor"]);
        expect(tags.type).toBe("ping");
      }
      expect(counted.length).toBe(received.length);
    });

    test("no site passes its cap in a storm: tails, take-backs, flickers, pings, edits, refusals and two senders at once", async () => {
      const HOUR = 3600_000;
      rememberReads(db);
      for (const seed of [1, 2, 3, 4, 5, 6]) {
        let a = (seed * 2654435761) >>> 0;
        const rand = () => {
          a = (a + 0x6d2b79f5) >>> 0;
          let t = a;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const int = (n: number) => Math.floor(rand() * n);
        received = [];
        const posts: Array<{ at: number; host: string; n: number }> = [];
        let seen = 0;
        const other = build();
        const listed: string[] = ["N502GJ"];
        const counted = new Set(listed);
        let n = 0;
        const from = clock;
        for (let tick = 0; tick < 3 * 24 * 12; tick++) {
          const hour = (clock - from) / HOUR;
          answer = { status: hour % 24 > 20 && seed % 2 === 0 ? [500, 429, 403][int(3)] : 200 };
          const jobs: Promise<unknown>[] = [];
          if (rand() < 0.03 && listed.length < 30) {
            const tail = `N6${String(seed)}${String(n++).padStart(2, "0")}A`;
            listUnited(tail);
            listed.push(tail);
            counted.add(tail);
          }
          if (rand() < 0.06) {
            const tail = listed[int(listed.length)];
            if (counted.has(tail)) {
              unCount(tail);
              counted.delete(tail);
              jobs.push(indexNow.takeBack("UA", tail));
            } else {
              reCount(tail);
              counted.add(tail);
              jobs.push(indexNow.submit("UA", [...SUMMARY, `/fleet/${tail}`]));
            }
          }
          if (rand() < 0.1) jobs.push(indexNow.submit("UA", ["/fleet/N501GJ", `/storm/${tick}`]));
          jobs.push(indexNow.announceNewTails());
          if (rand() < 0.3) jobs.push(other.announceNewTails());
          jobs.push(indexNow.announceFactChanges());
          await Promise.all(jobs);
          for (; seen < received.length; seen++) {
            posts.push({ at: clock, host: received[seen].host, n: received[seen].urlList.length });
          }
          minutes(5);
        }
        expect(posts.length, `seed ${seed}`).toBeGreaterThan(20);
        for (const host of [UA, HUB]) {
          expect(peak(posts, host), `seed ${seed} ${host}`).toBeLessThanOrEqual(DAILY_URL_CAP);
        }
      }
    }, 240_000);
  });

  test("the callers' hand-over: a count is a status ping, a take-back is queued, a second read is neither", async () => {
    const calls: string[] = [];
    const sender = {
      submit: async (airline: string, paths: string[]) => {
        calls.push(`submit ${airline} ${paths.join(" ")}`);
        return "success" as const;
      },
      takeBack: async (airline: string, tail: string) => {
        calls.push(`takeBack ${airline} ${tail}`);
        return "success" as const;
      },
    };
    pingFirstRead("UA", "N502GJ", "counted", sender);
    pingFirstRead("UA", "N502GJ", "confirmed", sender);
    pingFirstRead("UA", "N502GJ", "taken_back", sender);
    expect(calls).toEqual([
      "submit UA / /fleet /newly-equipped /feed.xml /fleet/N502GJ",
      "takeBack UA N502GJ",
    ]);
    // No submitter was activated in this process: nothing is sent.
    pingFirstRead("UA", "N502GJ", "taken_back");
    await Bun.sleep(20);
    expect(received).toEqual([]);
  });
});

describe("an announcement that does not fit whole", () => {
  const now = () => Math.floor(clock / 1000);
  const SUMMARY = ["/", "/fleet", "/newly-equipped", "/feed.xml"];
  const TYPE_PAGE = "/fleet/737-900";
  const OTHERS = DAILY_URL_CAP - OWN_SITE_TAIL_RESERVE + 1;
  /** A sender whose site serves the tails' type page, so an announcement on
   * United's site is its whole six addresses (the fresh database has too few
   * planes for the app to serve one). */
  const sixPages = (overrides: Partial<Parameters<typeof createIndexNow>[0]> = {}) =>
    build({
      dispatch: (request) =>
        new URL(request.url).pathname === TYPE_PAGE
          ? Promise.resolve(
              new Response("<title>ok</title>", { headers: { "content-type": "text/html" } })
            )
          : app.dispatch(request),
      ...overrides,
    });
  /** `others` more addresses of pings and edits on `site`'s ledger, sent now. */
  const spend = (site: SiteConfig, others: number) => {
    const key = `ALL:indexnowSent:${site.key}`;
    const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as {
      value: string;
    } | null;
    const ledger = JSON.parse(row?.value ?? '{"sent":[]}') as { sent: Array<[string, number]> };
    for (let i = 0; i < others; i++) {
      ledger.sent.push([`https://${site.canonicalHost}/spent-${ledger.sent.length}`, now()]);
    }
    db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
      key,
      JSON.stringify(ledger)
    );
  };
  const sentTo = (host: string) => forHost(host).reduce((n, s) => n + s.urlList.length, 0);
  const lastTo = (host: string) =>
    (forHost(host).at(-1)?.urlList ?? []).map((u) => new URL(u).pathname);
  const waitingTails = () =>
    (
      JSON.parse(
        (
          db.query("SELECT value FROM meta WHERE key = 'UA:indexnowWaiting'").get() as {
            value: string;
          } | null
        )?.value ?? "[]"
      ) as Array<{ tail: string; sites: string[] }>
    ).map((w) => `${w.tail} ${w.sites.join(",")}`);
  /** `n` new tails 15 minutes apart, each announced at its own pass. */
  async function tails(sender: IndexNow, from: number, n: number) {
    for (let i = from; i < from + n; i++) {
      minutes(15);
      listUnited(`N5${i}7GJ`);
      await sender.announceNewTails();
    }
  }

  test("ten edits, a new page and five new tails: the fifth goes at its first pass, without the summary page it has no place for", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    spend(SITES.united, OTHERS);
    await tails(sender, 0, 4);
    expect(sentTo(UA)).toBe(24);
    expect(lastTo(UA)).toEqual([...SUMMARY, TYPE_PAGE, "/fleet/N537GJ"]);

    // Five places are left for six addresses.
    await tails(sender, 4, 1);
    expect(lastTo(UA)).toEqual(["/", "/fleet", "/newly-equipped", TYPE_PAGE, "/fleet/N547GJ"]);
    expect(sentTo(UA) + OTHERS).toBe(DAILY_URL_CAP);
    expect(waitingTails()).toEqual([]);
    expect(counted.every((t) => t.status === "success")).toBe(true);
    expect(forHost(HUB).map((s) => s.urlList.length)).toEqual([4, 4, 4, 4, 4]);
  });

  test("before, the fifth waited whole for a place to age out", async () => {
    const before = sixPages({ wholeAnnouncements: true });
    await before.announceNewTails();
    spend(SITES.united, OTHERS);
    await tails(before, 0, 5);
    expect(sentTo(UA)).toBe(24);
    expect(waitingTails()).toEqual(["N547GJ united"]);
    expect(counted.at(-2)).toEqual({
      vendor: "indexnow",
      type: "ping",
      airline: "united",
      status: "shed",
    });
  });

  test("only as many summary pages are spared as it takes, the last listed first", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    await tails(sender, 0, 1);
    spend(SITES.united, DAILY_URL_CAP - 6 - 3);
    await tails(sender, 1, 1);
    expect(lastTo(UA)).toEqual(["/", TYPE_PAGE, "/fleet/N517GJ"]);
    expect(waitingTails()).toEqual([]);
  });

  test("the tail's own page and its type's are never spared: with one place it waits", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    await tails(sender, 0, 1);
    spend(SITES.united, DAILY_URL_CAP - 6 - 1);
    await tails(sender, 1, 1);
    expect(forHost(UA).length).toBe(1);
    expect(waitingTails()).toEqual(["N517GJ united"]);
    expect(forHost(HUB).length).toBe(2);
  });

  test("a summary page no send named that UTC day is never spared: the announcement waits whole", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    clock = Date.parse("2026-11-25T23:35:00Z");
    await tails(sender, 0, 1);
    expect(lastTo(UA).length).toBe(6);
    // Past midnight: three places, and what was told was told yesterday.
    clock = Date.parse("2026-11-26T00:05:00Z");
    spend(SITES.united, DAILY_URL_CAP - 6 - 3);
    await tails(sender, 1, 1);
    expect(forHost(UA).length).toBe(1);
    expect(waitingTails()).toEqual(["N517GJ united"]);
    // A day on it goes whole.
    minutes(24 * 60);
    await sender.announceNewTails();
    expect(lastTo(UA)).toEqual([...SUMMARY, TYPE_PAGE, "/fleet/N517GJ"]);
  });

  test("a send the engine refused spares nothing: its pages were not told", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    statusFor[UA] = 500;
    await tails(sender, 0, 1);
    expect(forHost(UA).length).toBe(1);
    statusFor = {};
    spend(SITES.united, DAILY_URL_CAP - 6 - 5);
    // The back-off is over, and five places are free for its six.
    minutes(15);
    await sender.announceNewTails();
    expect(forHost(UA).length).toBe(1);
    expect(waitingTails()).toEqual(["N507GJ united"]);
  });

  test("on the hub every page of an announcement is a summary page: what was told that day is not told again for want of room", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    await tails(sender, 0, 1);
    expect(lastTo(HUB)).toEqual(SUMMARY);
    spend(SITES.airline, DAILY_URL_CAP - 4 - 2);
    await tails(sender, 1, 1);
    expect(forHost(HUB).length).toBe(2);
    expect(lastTo(HUB)).toEqual(["/", "/fleet"]);
    expect(waitingTails()).toEqual([]);
  });

  test("an announcement that fits goes whole, as before, however often its summary pages were told that day", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    await tails(sender, 0, 5);
    expect(forHost(UA).map((s) => s.urlList.length)).toEqual([6, 6, 6, 6, 6]);
    expect(forHost(HUB).map((s) => s.urlList.length)).toEqual([4, 4, 4, 4, 4]);
  });

  test("no site passes its cap", async () => {
    const sender = sixPages();
    await sender.announceNewTails();
    spend(SITES.united, OTHERS);
    spend(SITES.airline, DAILY_URL_CAP - FACT_TAIL_RESERVE + 1);
    await tails(sender, 0, 9);
    expect(sentTo(UA) + OTHERS).toBeLessThanOrEqual(DAILY_URL_CAP);
    expect(sentTo(HUB) + DAILY_URL_CAP - FACT_TAIL_RESERVE + 1).toBeLessThanOrEqual(DAILY_URL_CAP);
  });
});
