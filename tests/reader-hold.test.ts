/**
 * The readers of Qatar's and Alaska's sites: what they say about themselves,
 * and what they do when a site refuses them (src/database/reader-hold.ts).
 * Nothing here asks an airline anything: the sites are stand-ins on this
 * machine, and time is moved, never waited for.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  DESKTOP_USER_AGENT,
  NAMED_CITATION_USER_AGENT,
  citationUserAgent,
} from "../scripts/citations/agent";
import { namedFetcher } from "../scripts/citations/named-fetch";
import { officialCountFor } from "../src/airlines/aircraft-pages";
import { AIRLINES } from "../src/airlines/registry";
import { fetchAlaskaFlightStatus } from "../src/api/alaska-status";
import { resolveFlightVerdict, verdictSummary } from "../src/api/check-flight-core";
import { fetchByFlight, fetchByRoute } from "../src/api/qatar-status";
import { qatarHistoryReason, qatarNoDataReason } from "../src/api/qatar-verdict";
import {
  getAircraftTypePageData,
  logVerification,
  setMeta,
  upsertQatarEquipmentHistory,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import {
  type HeldReader,
  PAUSE_MS,
  READER_SITES,
  SILENT_RUNS,
  clearHold,
  emitReaderHolds,
  fetchRobotsTxt,
  mayAskSite,
  readerStatus,
  recordAnswer,
  recordRefusal,
  recordSilentRun,
} from "../src/database/reader-hold";
import {
  checkSourceHealth,
  readSourceState,
  recordSourceSuccess,
  recordSyncOutcome,
} from "../src/database/source-health";
import { COUNTERS, GAUGES, metrics } from "../src/observability/metrics";
import { fetchTrackerHtml, runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { checkOne, makeAlaskaTick } from "../src/scripts/alaska-verifier";
import {
  ROUTES,
  ingestQatarSchedule,
  startQatarScheduleIngester,
} from "../src/scripts/qatar-schedule-ingester";
import { createApp } from "../src/server/app";
import { SiteRefusedError, readUnlessRefused, robotsAllow } from "../src/utils/site-refusal";
import { ALASKA_READER_USER_AGENT, QATAR_READER_USER_AGENT } from "../src/utils/tracker-agent";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  makeSyntheticDb,
  mcpTool,
  openFileDb,
  storedChartDay,
  utc,
} from "./helpers";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-11-16T08:00:00Z");
const HUB = "airlinestarlinktracker.com";
const BROWSER_WORDS = /Mozilla|AppleWebKit|KHTML|Gecko|Chrome|Safari|Firefox|Edg|HeadlessChrome/i;

interface Asked {
  path: string;
  method: string;
  headers: Headers;
}
interface StandIn {
  origin: string;
  asked: Asked[];
  /** Requests other than for robots.txt. */
  pages: () => Asked[];
  answer: (path: string, body: string) => Response | Promise<Response>;
  robots: () => Response;
}

const servers: Array<ReturnType<typeof Bun.serve>> = [];
function standIn(answer: StandIn["answer"]): StandIn {
  const site: StandIn = {
    origin: "",
    asked: [],
    pages: () => site.asked.filter((a) => a.path !== "/robots.txt"),
    answer,
    robots: () => new Response("not found", { status: 404 }),
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);
      site.asked.push({ path: pathname, method: req.method, headers: req.headers });
      if (pathname === "/robots.txt") return site.robots();
      return site.answer(pathname, await req.text());
    },
  });
  servers.push(server);
  site.origin = `http://127.0.0.1:${server.port}`;
  return site;
}

let nowMs = T0;
const setNow = (ms: number) => {
  nowMs = ms;
  setSystemTime(new Date(ms));
};
beforeEach(() => setNow(T0));
afterEach(() => {
  setSystemTime();
  for (const s of servers.splice(0)) s.stop(true);
});

function capture<T>(run: () => Promise<T>): Promise<{
  result: T;
  counts: Array<{ name: string; tags: Record<string, unknown> }>;
  gauges: Array<{ name: string; value: number; tags: Record<string, unknown> }>;
}> {
  const { increment, gauge } = metrics;
  const counts: Array<{ name: string; tags: Record<string, unknown> }> = [];
  const gauges: Array<{ name: string; value: number; tags: Record<string, unknown> }> = [];
  metrics.increment = ((name: string, tags: Record<string, unknown> = {}) =>
    void counts.push({ name, tags })) as typeof metrics.increment;
  metrics.gauge = ((name: string, value: number, tags: Record<string, unknown> = {}) =>
    void gauges.push({ name, value, tags })) as typeof metrics.gauge;
  return run()
    .then((result) => ({ result, counts, gauges }))
    .finally(() => {
      metrics.increment = increment;
      metrics.gauge = gauge;
    });
}

const refused = {
  "a 403": () => new Response("no", { status: 403 }),
  "a 401": () => new Response("no", { status: 401 }),
  "a 429": () => new Response("slow down", { status: 429 }),
  "a 451": () => new Response("no", { status: 451 }),
  "a challenge page sent with a 200": () =>
    new Response("<html><head><title>Just a moment...</title></head></html>", {
      headers: { "content-type": "text/html" },
    }),
  "a challenge marked in the headers of a 503": () =>
    new Response("<html></html>", { status: 503, headers: { "cf-mitigated": "challenge" } }),
  "a firewall's block page": () =>
    new Response("<html>The requested URL was rejected. Please consult your administrator.</html>"),
} as const;

// ── The three readers, each against a stand-in ──────────────────────────────

const qatarUtc = (ms: number) => {
  const d = new Date(ms);
  return `${d.toUTCString().slice(0, 3)} ${d.toUTCString().slice(8, 11)} ${String(d.getUTCDate()).padStart(2, "0")} ${d.getUTCFullYear()} ${d.toISOString().slice(11, 16)}`;
};

/** Qatar's answer: one A350-1000 leaving DOH for LHR at 06:40Z each day. */
function qatarAnswer(body: string, equipment = "351"): Response {
  const q = JSON.parse(body) as {
    departureStation: string;
    arrivalStation: string;
    scheduledDate: string;
  };
  if (q.departureStation !== "DOH" || q.arrivalStation !== "LHR") {
    return Response.json({ flights: [] });
  }
  const dep = Date.parse(`${q.scheduledDate}T06:40:00Z`);
  return Response.json({
    flights: [
      {
        carrier: { carrier: "QR", flightNumber: "001" },
        flightNumber: "001",
        equipmentDetails: { equipmentCode: equipment },
        departureStation: { airportCode: "DOH" },
        arrivalStation: { airportCode: "LHR" },
        flightStatus: dep < nowMs ? "ARRIVED" : "SCHEDULED",
        departureDateScheduledUTC: qatarUtc(dep),
        arrivalDateScheduledUTC: qatarUtc(dep + 7 * HOUR),
      },
    ],
  });
}

const readQatar = (db: Database, site: StandIn) =>
  ingestQatarSchedule(
    db,
    (o, d, date, _site, call) => fetchByRoute(o, d, date, site.origin, call),
    undefined,
    {
      delayMs: 0,
      clock: () => nowMs,
      fetchRobots: (_origin, agent) => fetchRobotsTxt(site.origin, agent),
    }
  );

const alaskaPayload = (tail: string, type: string) =>
  Response.json({
    type: "data",
    nodes: [
      {
        type: "data",
        data: [
          { flightNumber: 1, flights: 2 },
          "100",
          [3],
          { tailNumber: 4, equipmentType: 5 },
          tail,
          type,
        ],
      },
    ],
  });

const readAlaska = (db: Database, site: StandIn, airline: "AS" | "HA" = "AS") =>
  checkOne(
    db,
    airline,
    (n, date, a, names) => fetchAlaskaFlightStatus(n, date, a, names, site.origin),
    (_origin, agent) => fetchRobotsTxt(site.origin, agent)
  );

const CHART = (connected = 93) => `<p>This chart was last updated on Nov. 10, 2026.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody><tr><td>Embraer 175</td><td>${connected}</td><td>4</td></tr></tbody></table>`;
const htmlPage = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

const readTracker = (db: Database, site: StandIn) =>
  runAlaskaTrackerSync(
    db,
    () => fetchTrackerHtml(`${site.origin}/alaska-airlines-wifi-connectivity/`),
    new Date(nowMs).toISOString().slice(0, 10),
    (_origin, agent) => fetchRobotsTxt(site.origin, agent)
  );

function alaskaDb(): Database {
  const db = makeSyntheticDb();
  for (const airline of ["AS", "HA"] as const) {
    const tail = airline === "AS" ? "N801AK" : "N801HA";
    // A type no rule settles, and which isn't left to the roster lap.
    addFleet(db, tail, "unknown", { airline, aircraftType: "Embraer E170SE" });
    // Every day for two months, so a flight is always coming.
    for (let d = 0; d < 60; d++) {
      addFlight(db, tail, `${airline}100`, "SEA", (T0 + d * DAY) / 1000 + 6 * 3600, { airline });
    }
  }
  return db;
}

interface Reader {
  id: HeldReader;
  db: () => Database;
  read: (db: Database, site: StandIn) => Promise<unknown>;
  good: (path: string, body: string) => Response;
  /** Requests an answered run makes. */
  goodRequests: number;
  userAgent: string;
  health: ["qatar_schedule" | "alaska_site" | "alaska_tracker", string];
}
const READERS: Reader[] = [
  {
    id: "qatar_schedule",
    db: makeSyntheticDb,
    read: readQatar,
    good: (_p, body) => qatarAnswer(body),
    goodRequests: ROUTES.length * 3,
    userAgent: QATAR_READER_USER_AGENT,
    health: ["qatar_schedule", "QR"],
  },
  {
    id: "alaska_site",
    db: alaskaDb,
    read: readAlaska,
    good: () => alaskaPayload("N801AK", "Embraer E170SE"),
    goodRequests: 1,
    userAgent: ALASKA_READER_USER_AGENT,
    health: ["alaska_site", "AS"],
  },
  {
    id: "alaska_tracker",
    db: makeSyntheticDb,
    read: readTracker,
    good: () => htmlPage(CHART()),
    goodRequests: 1,
    userAgent: ALASKA_READER_USER_AGENT,
    health: ["alaska_tracker", "AS"],
  },
];

describe("the readers' names", () => {
  test("follow the United check's, and borrow nothing from a browser", () => {
    for (const [agent, name] of [
      [QATAR_READER_USER_AGENT, "qatar-check"],
      [ALASKA_READER_USER_AGENT, "alaska-check"],
    ]) {
      expect(agent).toBe(
        `ua-starlink-tracker-${name} (+https://unitedstarlinktracker.com/methodology; https://github.com/martinamps/ua-starlink-tracker)`
      );
      expect(agent).not.toMatch(BROWSER_WORDS);
      expect(agent).not.toContain("@");
    }
  });

  test.each(READERS)(
    "$id: every request carries it, robots.txt too, and no copied header",
    async (r) => {
      const site = standIn(r.good);
      const db = r.db();
      await r.read(db, site);
      expect(site.pages()).toHaveLength(r.goodRequests);
      expect(site.asked.length).toBe(r.goodRequests + 1);
      for (const { headers } of site.asked) {
        expect(headers.get("user-agent")).toBe(r.userAgent);
        for (const name of ["origin", "referer", "cookie", "accept-language"]) {
          expect([name, headers.get(name)]).toEqual([name, null]);
        }
        for (const [name, value] of headers) {
          expect(name).not.toMatch(/^sec-/);
          expect(value).not.toMatch(BROWSER_WORDS);
        }
      }
      db.close();
    }
  );

  test("the look-up by flight number says the same", async () => {
    const site = standIn(() => Response.json({ flights: [] }));
    await fetchByFlight(1, "2026-11-16", site.origin);
    expect(site.asked.map((a) => a.headers.get("user-agent"))).toEqual([QATAR_READER_USER_AGENT]);
    expect(site.asked[0].headers.get("referer")).toBeNull();
  });

  test("no file that asks these sites holds a browser's name", () => {
    const root = path.join(import.meta.dir, "..");
    // With comments left out, so a sentence about a site is not a request.
    const code = (file: string) =>
      new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" }).transformSync(
        fs.readFileSync(path.join(root, file), "utf8")
      );
    for (const file of [
      "src/api/qatar-status.ts",
      "src/api/alaska-status.ts",
      "src/scripts/alaska-tracker.ts",
      "src/scripts/alaska-verifier.ts",
      "src/scripts/qatar-schedule-ingester.ts",
      "src/database/reader-hold.ts",
    ]) {
      expect(code(file), file).not.toMatch(/BROWSER_USER_AGENT|Mozilla|stealth|playwright/i);
    }
    // And nothing else fetches from the endpoints: they are named in one place.
    const naming = [...new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scanSync(root)].filter((f) =>
      /qoreservices\.qatarairways\.com|\/\/www\.alaskaair\.com|fetch\([^)]*officialTracker/.test(
        code(f)
      )
    );
    expect(naming.sort()).toEqual(["src/api/alaska-status.ts", "src/api/qatar-status.ts"]);
  });

  test("the citation check names itself on their sites, not on others'", () => {
    for (const url of [
      "https://www.qatarairways.com/press-releases/x",
      "https://news.alaskaair.com/x",
      "https://www.alaskaair.com/x",
      "https://www.hawaiianairlines.com/x",
    ]) {
      expect(citationUserAgent(url), url).toBe(NAMED_CITATION_USER_AGENT);
    }
    expect(citationUserAgent("https://news.delta.com/x")).toBe(DESKTOP_USER_AGENT);
    expect(citationUserAgent("https://notalaskaair.com/x")).toBe(DESKTOP_USER_AGENT);
  });
});

describe("a refusal", () => {
  for (const r of READERS) {
    test.each(Object.entries(refused))(
      `${r.id}: %s ends the reading after that one request`,
      async (_what, no) => {
        const site = standIn(no);
        const db = r.db();
        await r.read(db, site);
        expect(site.pages()).toHaveLength(1);
        expect(readerStatus(db, r.id).state).toBe("paused");

        // Every run until the pause ends asks nothing at all.
        const before = site.asked.length;
        for (let h = 1; h * HOUR < PAUSE_MS; h++) {
          setNow(T0 + h * HOUR);
          await r.read(db, site);
        }
        expect(site.asked).toHaveLength(before);
        db.close();
      }
    );

    test(`${r.id}: one try a day, and the third refusal in a row is the last`, async () => {
      const site = standIn(refused["a 403"]);
      const db = r.db();
      for (let h = 0; h < 30 * 24; h++) {
        setNow(T0 + h * HOUR);
        await r.read(db, site);
        expect(site.pages().length).toBeLessThanOrEqual(Math.floor(h / 23) + 1);
      }
      expect(site.pages()).toHaveLength(3);
      expect(new Set(site.asked.map((a) => a.headers.get("user-agent")))).toEqual(
        new Set([r.userAgent])
      );
      expect(readerStatus(db, r.id)).toMatchObject({ state: "stopped", refusals: 3 });

      // Until a person clears it.
      clearHold(db, r.id);
      site.answer = r.good;
      await r.read(db, site);
      expect(site.pages()).toHaveLength(3 + r.goodRequests);
      expect(readerStatus(db, r.id).state).toBe("reading");
      db.close();
    });

    test(`${r.id}: an answer on the day's try sets it reading again`, async () => {
      const site = standIn(refused["a 429"]);
      const db = r.db();
      await r.read(db, site);
      site.answer = r.good;
      setNow(T0 + PAUSE_MS);
      await r.read(db, site);
      expect(site.pages()).toHaveLength(1 + r.goodRequests);
      expect(readerStatus(db, r.id).state).toBe("reading");
      db.close();
    });

    test(`${r.id}: an outage on the day's try is not a refusal, and not a second try`, async () => {
      const site = standIn(refused["a 403"]);
      const db = r.db();
      await r.read(db, site);
      site.answer = () => new Response("not there", { status: 404 });
      setNow(T0 + PAUSE_MS);
      await r.read(db, site);
      expect(site.pages()).toHaveLength(2);
      expect(readerStatus(db, r.id)).toMatchObject({ state: "paused", refusals: 1 });
      setNow(T0 + PAUSE_MS + HOUR);
      await r.read(db, site);
      expect(site.pages()).toHaveLength(2);
      db.close();
    });

    test(`${r.id}: a robots.txt that bars the path is kept to`, async () => {
      const site = standIn(r.good);
      site.robots = () => new Response("User-agent: *\nDisallow: /\n");
      const db = r.db();
      for (let h = 0; h < 10 * 24; h++) {
        setNow(T0 + h * HOUR);
        await r.read(db, site);
      }
      expect(site.pages()).toHaveLength(0);
      expect(site.asked).toHaveLength(3);
      expect(readerStatus(db, r.id)).toMatchObject({ state: "stopped", reason: "robots" });
      db.close();
    });

    test(`${r.id}: a robots.txt that bars the path at the first run is told at once`, async () => {
      const site = standIn(r.good);
      site.robots = () => new Response("User-agent: *\nDisallow: /\n");
      const db = r.db();
      const run = await capture(() => r.read(db, site));
      expect(run.gauges.filter((g) => g.name === GAUGES.SOURCE_HOLD)).toMatchObject([
        { value: 1, tags: { source: r.id, reason: "robots" } },
      ]);
      const told = run.result as string | { outcome: string; refused?: boolean };
      if (r.id === "qatar_schedule") expect(told).toMatchObject({ outcome: "held", refused: true });
      else expect(typeof told === "string" ? told : told.outcome).toBe("refused");
      if (r.id !== "qatar_schedule") {
        expect(readSourceState(db, ...r.health)?.lastFailureKind).toBe("blocked");
      }
      db.close();
    });

    test(`${r.id}: is counted, logged as blocked and shown by the gauge`, async () => {
      const site = standIn(refused["a 403"]);
      const db = r.db();
      const gaugeOf = (gs: Array<{ name: string; value: number; tags: Record<string, unknown> }>) =>
        gs
          .filter((g) => g.name === GAUGES.SOURCE_HOLD && g.tags.source === r.id)
          .map((g) => g.value);
      const sweep = () => capture(async () => emitReaderHolds(db));
      expect(gaugeOf((await sweep()).gauges)).toEqual([0]);
      const first = await capture(() => r.read(db, site));
      expect(gaugeOf(first.gauges)).toEqual([1]);
      expect(gaugeOf((await sweep()).gauges)).toEqual([1]);
      if (r.id !== "alaska_tracker") {
        const vendor = first.counts.filter((c) => c.name === COUNTERS.VENDOR_REQUEST);
        expect(vendor.map((c) => c.tags.status)).toContain("refused");
      }
      for (const day of [1, 2]) {
        setNow(T0 + day * DAY);
        await r.read(db, site);
      }
      expect(gaugeOf((await sweep()).gauges)).toEqual([2]);
      db.close();
    });
  }

  test("partway through a Qatar read ends it there; what was read is kept", async () => {
    let n = 0;
    const site = standIn((_p, body) => (++n <= 50 ? qatarAnswer(body) : refused["a 429"]()));
    const db = makeSyntheticDb();
    const stats = await readQatar(db, site);
    expect(site.pages()).toHaveLength(51);
    expect(stats).toMatchObject({ refused: true, outcome: "partial" });
    expect(await readQatar(db, site)).toMatchObject({ outcome: "held", routes_attempted: 0 });
    expect(site.pages()).toHaveLength(51);
    db.close();
  });

  test("a site that answers a few and refuses the rest, day after day, stops the reader", async () => {
    let n = 0;
    const site = standIn((_p, body) => (++n % 10 ? qatarAnswer(body) : refused["a 403"]()));
    const db = makeSyntheticDb();
    for (let h = 0; h < 14 * 24; h++) {
      setNow(T0 + h * HOUR);
      await readQatar(db, site);
    }
    expect(site.pages()).toHaveLength(30);
    expect(readerStatus(db, "qatar_schedule").state).toBe("stopped");
    db.close();
  });

  test("met on an Alaska flight pauses the Hawaiian reads too: one site, one hold", async () => {
    const site = standIn(refused["a 403"]);
    const db = alaskaDb();
    expect(await readAlaska(db, site, "AS")).toBe("refused");
    expect(await readAlaska(db, site, "HA")).toBe("paused");
    expect(site.pages()).toHaveLength(1);
    expect(readerStatus(db, "alaska_tracker").state).toBe("reading");
    db.close();
  });

  test("a restart keeps the hold, and of two processes one makes the day's try", async () => {
    const file = path.join(fs.mkdtempSync("/tmp/reader-hold-"), "db.sqlite");
    const a = openFileDb(file);
    const b = openFileDb(file);
    const no = new SiteRefusedError("forbidden", "HTTP 403");
    recordRefusal(a, "alaska_site", no, T0);
    expect(readerStatus(b, "alaska_site").state).toBe("paused");
    expect(await mayAskSite(b, "alaska_site", null, T0 + HOUR)).toBe("held");
    const both = await Promise.all([
      mayAskSite(a, "alaska_site", null, T0 + DAY),
      mayAskSite(b, "alaska_site", null, T0 + DAY),
    ]);
    expect(both.sort()).toEqual(["ask", "held"]);
    a.close();
    b.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  test("a longer wait the site asks for is kept to, up to thirty days", async () => {
    const db = makeSyntheticDb();
    const no = (ms: number) => new SiteRefusedError("rate_limited", "HTTP 429", ms);
    recordRefusal(db, "qatar_schedule", no(5 * DAY), T0);
    expect(await mayAskSite(db, "qatar_schedule", null, T0 + 4 * DAY)).toBe("held");
    expect(await mayAskSite(db, "qatar_schedule", null, T0 + 5 * DAY)).toBe("ask");
    clearHold(db, "qatar_schedule");
    recordRefusal(db, "qatar_schedule", no(900 * DAY), T0);
    expect(readerStatus(db, "qatar_schedule").nextTryAt).toBe(T0 + 30 * DAY);
    db.close();
  });

  test("after a whole day of answers starts the count again", () => {
    const db = makeSyntheticDb();
    const no = new SiteRefusedError("rate_limited", "HTTP 429");
    for (let n = 0; n < 6; n++) {
      const at = T0 + n * 2 * DAY;
      recordRefusal(db, "qatar_schedule", no, at);
      recordAnswer(db, "qatar_schedule", at + PAUSE_MS, at + PAUSE_MS);
    }
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "reading", refusals: 1 });
    db.close();
  });

  test("met by two processes at once counts once, and an older answer lifts nothing", () => {
    const db = makeSyntheticDb();
    const no = new SiteRefusedError("forbidden", "HTTP 403");
    recordRefusal(db, "alaska_site", no, T0 + 2000, T0);
    recordRefusal(db, "alaska_site", no, T0 + 2500, T0 + 100);
    recordAnswer(db, "alaska_site", T0 + 200);
    expect(readerStatus(db, "alaska_site")).toMatchObject({ state: "paused", refusals: 1 });
    db.close();
  });

  test("a page where the data should be is not asked for again in the same call", async () => {
    const site = standIn(() => htmlPage("<html>welcome</html>"));
    expect(await fetchByRoute("DOH", "LHR", "2026-11-16", site.origin)).toBeNull();
    expect(site.asked).toHaveLength(1);
  });

  test("silence, read after read, comes down to one try a day and never stops for good", async () => {
    const site = standIn(() => new Response("gone", { status: 404 }));
    const db = makeSyntheticDb();
    const perDay: number[] = [];
    for (let day = 0; day < 8; day++) {
      const before = site.pages().length;
      for (let h = 0; h < 24; h++) {
        setNow(T0 + day * DAY + h * HOUR);
        await readQatar(db, site);
      }
      perDay.push(site.pages().length - before);
    }
    // One read finds the silence; each one after it makes a single call.
    expect(perDay[0]).toBe(15 + SILENT_RUNS - 1);
    for (const n of perDay.slice(1)) expect(n).toBeLessThanOrEqual(2);
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "paused", refusals: 0 });
    site.answer = (_p, body) => qatarAnswer(body);
    setNow(T0 + 9 * DAY);
    await readQatar(db, site);
    expect(readerStatus(db, "qatar_schedule").state).toBe("reading");
    db.close();
  });

  /** A site that takes each request and cuts the connection, as one that turns
   * a named reader away may do: no status, no page. The first `answered` calls
   * of each read get their answer. */
  async function cutting(answered = 0) {
    const asked = { pages: 0, robots: 0, inRead: 0 };
    const site = net.createServer((c) => {
      c.on("error", () => {});
      c.once("data", (d) => {
        const request = d.toString();
        if (request.startsWith("GET /robots.txt")) asked.robots++;
        else {
          asked.pages++;
          if (++asked.inRead <= answered) {
            const body = JSON.stringify({ flights: [] });
            c.end(
              `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`
            );
            return;
          }
        }
        c.resetAndDestroy();
      });
    });
    await new Promise<void>((up) => site.listen(0, "127.0.0.1", up));
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    return { asked, origin, close: () => site.close() };
  }

  test.each([
    ["every call", 0, 15 + SILENT_RUNS - 1, 1],
    ["all but a read's first calls", 50, SILENT_RUNS * (50 + 40), 50 + 40],
  ])(
    "Qatar's site dropping %s brings the reads down to one try a day",
    async (_what, answered, firstDay, laterDays) => {
      const site = await cutting(answered);
      const db = makeSyntheticDb();
      const perDay: number[] = [];
      for (let day = 0; day < 3; day++) {
        const before = site.asked.pages;
        for (let h = 0; h < 24; h++) {
          site.asked.inRead = 0;
          setNow(T0 + day * DAY + h * HOUR);
          await ingestQatarSchedule(
            db,
            // Without the retries, whose pauses are real; the next test has them.
            (o, d, date, _site, call) => {
              if (call) call.once = true;
              return fetchByRoute(o, d, date, site.origin, call);
            },
            undefined,
            {
              delayMs: 0,
              clock: () => nowMs,
              fetchRobots: (_origin, agent) => fetchRobotsTxt(site.origin, agent),
            }
          );
        }
        perDay.push(site.asked.pages - before);
      }
      expect(perDay[0]).toBe(firstDay);
      // A pause of 23 hours can end twice in a day.
      for (const n of perDay.slice(1)) expect(n).toBeLessThanOrEqual(2 * laterDays);
      expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "paused", refusals: 0 });
      const { gauges } = await capture(async () => emitReaderHolds(db));
      expect(gauges.find((g) => g.tags.source === "qatar_schedule")).toMatchObject({
        value: 1,
        tags: { reason: "silence" },
      });
      site.close();
      db.close();
    },
    60_000
  );

  test("a silent Qatar read makes its first three calls three times, the rest once", async () => {
    const site = await cutting();
    const db = makeSyntheticDb();
    const read = () =>
      ingestQatarSchedule(
        db,
        (o, d, date, _site, call) => fetchByRoute(o, d, date, site.origin, call),
        undefined,
        { delayMs: 0, clock: () => nowMs }
      );
    await read();
    expect(site.asked.pages).toBe(3 * 3 + 12);
    setNow(T0 + HOUR);
    await read();
    expect(site.asked.pages).toBe(3 * 3 + 12 + 1);
    site.close();
    db.close();
  }, 30_000);

  test("one bad hour costs Qatar's reader nothing: the next read is whole again", async () => {
    const db = makeSyntheticDb();
    const site = standIn(() => new Response("gone", { status: 404 }));
    await readQatar(db, site);
    site.answer = (_p, body) => qatarAnswer(body);
    setNow(T0 + HOUR);
    expect(await readQatar(db, site)).toMatchObject({ outcome: "success", routes_failed: 0 });
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "reading", silentRuns: 0 });
    db.close();
  });

  const qatarError = () => Response.json({ errorObject: [{ errorName: "FS_UNAVAILABLE" }] });

  test("a region's errors, however long, don't end a read or count as silence", async () => {
    let n = 0;
    // Asia alone is 38 directions, three dates each.
    const site = standIn((_p, body) => (++n > 160 && n <= 274 ? qatarError() : qatarAnswer(body)));
    const db = makeSyntheticDb();
    expect(await readQatar(db, site)).toMatchObject({
      routes_attempted: ROUTES.length * 3,
      routes_failed: 114,
      breaker_tripped: false,
    });
    expect(readerStatus(db, "qatar_schedule").silentRuns).toBe(0);
    db.close();
  });

  test("an error for the one route a held read tries first doesn't keep it held", async () => {
    const db = makeSyntheticDb();
    const then = T0 - 2 * DAY;
    for (let n = 0; n < SILENT_RUNS; n++) recordSilentRun(db, "qatar_schedule", then + n * HOUR);
    expect(readerStatus(db, "qatar_schedule").state).toBe("paused");
    const [first] = ROUTES;
    const site = standIn((_p, body) => {
      const q = JSON.parse(body);
      return q.departureStation === first[0] && q.arrivalStation === first[1]
        ? qatarError()
        : qatarAnswer(body);
    });
    expect(await readQatar(db, site)).toMatchObject({ outcome: "partial", routes_failed: 3 });
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "reading", silentRuns: 0 });
    db.close();
  });

  test("a refusal after a pause for silence starts a new row, not an old month's", () => {
    const db = makeSyntheticDb();
    const no = new SiteRefusedError("rate_limited", "HTTP 429");
    for (const day of [0, 1]) recordRefusal(db, "qatar_schedule", no, T0 + day * DAY);
    recordAnswer(db, "qatar_schedule", T0 + 2 * DAY, T0 + 2 * DAY);
    const later = T0 + 30 * DAY;
    for (let n = 0; n < SILENT_RUNS; n++) recordSilentRun(db, "qatar_schedule", later + n * HOUR);
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "paused", refusals: 0 });
    recordRefusal(db, "qatar_schedule", no, later + 2 * DAY);
    expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "paused", refusals: 1 });
    db.close();
  });

  test("a robots.txt bar isn't lifted by the read it met, and counts once for two processes", async () => {
    const db = makeSyntheticDb();
    const bars = async () => "User-agent: *\nDisallow: /\n";
    expect(await mayAskSite(db, "alaska_site", bars, T0)).toBe("refused");
    recordAnswer(db, "alaska_site", T0 + 5000, T0 + 6000);
    expect(readerStatus(db, "alaska_site")).toMatchObject({ state: "paused", refusals: 1 });
    db.close();

    // Both ask for the file before either has its answer.
    const two = makeSyntheticDb();
    const slow = (ms: number) => async () => {
      await new Promise((r) => setTimeout(r, ms));
      setNow(T0 + ms * 100);
      return bars();
    };
    await Promise.all([
      mayAskSite(two, "alaska_site", slow(10), T0),
      mayAskSite(two, "alaska_site", slow(20), T0 + 500),
    ]);
    expect(readerStatus(two, "alaska_site").refusals).toBe(1);
    two.close();
  });

  test.each(["its robots.txt", "a call"])(
    "Qatar's job counts a refusal by %s as blocked",
    async (by) => {
      const site = standIn(refused["a 403"]);
      if (by === "its robots.txt") {
        site.robots = () => new Response("User-agent: *\nDisallow: /\n");
      }
      const db = makeSyntheticDb();
      const timers: Array<() => void> = [];
      const clock = {
        now: () => nowMs,
        setTimeout: (run: () => void) => timers.push(run),
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
      };
      const job = startQatarScheduleIngester(db, {
        clock: clock as never,
        fetchRoute: (o, d, date, _s, call) => fetchByRoute(o, d, date, site.origin, call),
        fetchRobots: (_origin, agent) => fetchRobotsTxt(site.origin, agent),
        delayMs: 0,
      });
      const { counts } = await capture(async () => {
        timers[0]();
        for (let i = 0; i < 100 && !readSourceState(db, "qatar_schedule", "QR"); i++) {
          await new Promise((r) => setImmediate(r));
          await Bun.sleep(2);
        }
      });
      expect(
        counts.filter((c) => c.name === COUNTERS.SOURCE_FAILURE).map((c) => c.tags.kind)
      ).toEqual(["blocked"]);
      expect(site.pages()).toHaveLength(by === "a call" ? 1 : 0);
      job?.stop();
      db.close();
    }
  );

  /** Planes due at once, each on a flight a day. */
  function duePlanes(db: Database, count: number) {
    for (let i = 0; i < count; i++) {
      const tail = `N9${i + 10}AK`;
      addFleet(db, tail, "unknown", { airline: "AS", aircraftType: "Embraer E170SE" });
      for (let d = 0; d < 6; d++) {
        const dep = (T0 + d * DAY) / 1000 + 6 * 3600;
        addFlight(db, tail, `AS${200 + i}`, "SEA", dep, { airline: "AS" });
      }
    }
  }

  test("an Alaska outage of an hour pauses nothing", async () => {
    const site = standIn(() => new Response("busy", { status: 503 }));
    const db = alaskaDb();
    duePlanes(db, 40);
    for (let t = 0; t < 3 * HOUR; t += 90_000) {
      setNow(T0 + t);
      if (t >= HOUR) site.answer = () => alaskaPayload("N801AK", "Embraer E170SE");
      await readAlaska(db, site);
      expect(readerStatus(db, "alaska_site").state).toBe("reading");
    }
    expect(readerStatus(db, "alaska_site").silentRuns).toBe(0);
    db.close();
  });

  test("one plane whose flight has no page never pauses Alaska's reader", async () => {
    const site = standIn(() => new Response("no such flight", { status: 404 }));
    const db = makeSyntheticDb();
    duePlanes(db, 1);
    for (let h = 0; h < 5 * 24; h++) {
      setNow(T0 + h * HOUR);
      await readAlaska(db, site);
    }
    expect(site.pages().length).toBeGreaterThan(SILENT_RUNS);
    expect(readerStatus(db, "alaska_site")).toMatchObject({ state: "reading", silentRuns: 1 });
    db.close();
  });

  test("Alaska's site dropping every connection comes down to one try a day too", async () => {
    const { asked, origin, close } = await cutting();
    const db = alaskaDb();
    duePlanes(db, 20);
    const tick = makeAlaskaTick(db, ["AS", "HA"], {
      check: (d, airline) =>
        checkOne(
          d,
          airline,
          (n, date, a, names) => fetchAlaskaFlightStatus(n, date, a, names, origin),
          (_origin, agent) => fetchRobotsTxt(origin, agent)
        ),
    });
    const perDay: number[] = [];
    for (let day = 0; day < 4; day++) {
      const before = asked.pages;
      for (let t = 0; t < DAY; t += 90_000) {
        setNow(T0 + day * DAY + t);
        await tick();
      }
      perDay.push(asked.pages - before);
    }
    // Six at once, then one every 40 minutes until four hours have passed.
    expect(perDay[0]).toBeLessThanOrEqual(2 * SILENT_RUNS + 1);
    for (const n of perDay.slice(1)) expect(n).toBeLessThanOrEqual(2);
    expect(readerStatus(db, "alaska_site")).toMatchObject({ state: "paused", refusals: 0 });
    close();
    db.close();
  }, 30_000);

  test("a plane whose flight has no page doesn't use up every day's try", async () => {
    const site = standIn(refused["a 429"]);
    const db = alaskaDb();
    addFleet(db, "N802AK", "unknown", { airline: "AS", aircraftType: "Embraer E170SE" });
    for (let d = 0; d < 6; d++) {
      const dep = (T0 + d * DAY) / 1000 + 6 * 3600;
      addFlight(db, "N802AK", "AS200", "SEA", dep, { airline: "AS" });
    }
    await readAlaska(db, site);
    let first = "";
    site.answer = (path) => {
      first ||= path.split("/")[2];
      return path.includes(`/${first}/`)
        ? new Response("no such flight", { status: 404 })
        : alaskaPayload(first === "100" ? "N802AK" : "N801AK", "Embraer E170SE");
    };
    for (let day = 1; day <= 2; day++) {
      setNow(T0 + day * DAY);
      await readAlaska(db, site);
    }
    expect(readerStatus(db, "alaska_site").state).toBe("reading");
    db.close();
  });

  test("an answer between silent reads starts their count again", () => {
    const db = makeSyntheticDb();
    for (let n = 0; n < SILENT_RUNS * 3; n++) {
      recordSilentRun(db, "qatar_schedule", T0 + n * HOUR);
      if (n % 3 === 2) recordAnswer(db, "qatar_schedule", T0 + n * HOUR + 1);
    }
    expect(readerStatus(db, "qatar_schedule").state).toBe("reading");
    db.close();
  });

  test("a citation check keeps to it for the day, over runs, and to robots.txt", async () => {
    const dir = fs.mkdtempSync("/tmp/named-fetch-");
    const realFetch = globalThis.fetch;
    let robots = "User-agent: *\nDisallow: /private\n";
    globalThis.fetch = (async () => new Response(robots)) as unknown as typeof fetch;
    try {
      const asked: string[] = [];
      let refuse = false;
      const run = () =>
        namedFetcher(dir, async (url) => {
          asked.push(new URL(url).pathname);
          if (refuse) throw new SiteRefusedError("forbidden", "HTTP 403");
          return "page";
        });
      const at = (p: string) => `https://news.alaskaair.com${p}`;
      const first = run();
      await expect(first(at("/private/x"))).rejects.toThrow("robots.txt bars");
      expect(await first(at("/a"))).toBe("page");
      refuse = true;
      await expect(first(at("/b"))).rejects.toThrow("HTTP 403");
      await expect(first(at("/c"))).rejects.toThrow("not asked again today");
      await expect(run()(at("/d"))).rejects.toThrow("not asked again today");
      expect(asked).toEqual(["/a", "/b"]);
      setNow(T0 + DAY);
      refuse = false;
      robots = "";
      expect(await run()(at("/e"))).toBe("page");
    } finally {
      globalThis.fetch = realFetch;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("robots.txt while a reader reads", () => {
  test("is read once a day", async () => {
    const site = standIn(() => htmlPage(CHART()));
    site.robots = () => new Response("User-agent: *\nDisallow: /wp-admin/\n");
    const db = makeSyntheticDb();
    for (let h = 0; h < 48; h++) {
      setNow(T0 + h * HOUR);
      await readTracker(db, site);
    }
    expect(site.asked.filter((a) => a.path === "/robots.txt")).toHaveLength(2);
    expect(site.pages()).toHaveLength(48);
    db.close();
  });

  test.each([
    ["a 429", refused["a 429"], true],
    ["a 451", refused["a 451"], true],
    ["a challenge page", refused["a challenge page sent with a 200"], true],
    ["a 403", refused["a 403"], false],
  ])("%s in its place: a refusal of its own = %p", async (_what, no, isRefusal) => {
    const site = standIn(() => htmlPage(CHART()));
    site.robots = no;
    const db = makeSyntheticDb();
    await readTracker(db, site);
    expect(site.pages()).toHaveLength(isRefusal ? 0 : 1);
    expect(readerStatus(db, "alaska_tracker").state).toBe(isRefusal ? "paused" : "reading");
    db.close();
  });

  test("a file that fails to load bars nothing, and lifts no bar already read", async () => {
    const site = standIn(() => htmlPage(CHART()));
    site.robots = () => new Response("oops", { status: 500 });
    const db = makeSyntheticDb();
    await readTracker(db, site);
    expect(site.pages()).toHaveLength(1);

    site.robots = () => new Response("User-agent: ua-starlink-tracker\nDisallow: /alaska\n");
    setNow(T0 + DAY);
    await readTracker(db, site);
    site.robots = () => new Response("oops", { status: 500 });
    setNow(T0 + 2 * DAY);
    await readTracker(db, site);
    expect(site.pages()).toHaveLength(1);
    expect(readerStatus(db, "alaska_tracker")).toMatchObject({ state: "paused", refusals: 1 });
    db.close();
  });

  test.each<[string, string, boolean]>([
    ["", "/a", true],
    ["User-agent: *\nDisallow:", "/a", true],
    ["User-agent: *\nDisallow: /", "/a", false],
    ["User-agent: *\nDisallow: /b", "/a", true],
    ["User-agent: Googlebot\nDisallow: /", "/a", true],
    ["User-agent: *\nDisallow: /\n\nUser-agent: ua-starlink-tracker\nAllow: /", "/a", true],
    ["User-agent: ua-starlink-tracker-qatar-check\nDisallow: /a", "/a/b", false],
    ["User-agent: x\nUser-agent: *\nDisallow: /a # all", "/a/b", false],
    ["User-agent: *\nDisallow: /a\nAllow: /a/b", "/a/b/c", true],
    ["User-agent: *\nAllow: /a\nDisallow: /a", "/a", true],
    ["User-agent: *\nDisallow: /*/__data.json$", "/status/100/2026-11-16/__data.json", false],
    ["User-agent: *\nDisallow: /*.json$", "/status/__data.json/x", true],
    ["User-agent: *\r\nDisallow: /status/\r\n", "/status/100", false],
    [`User-agent: *\nDisallow: /${"*a".repeat(2000)}$`, `/${"a".repeat(1000)}`, true],
  ])("rules %j on %s", (txt, at, want) => {
    expect(robotsAllow(txt, QATAR_READER_USER_AGENT, at)).toBe(want);
  });
});

describe("what counts as a refusal", () => {
  const reasonOf = async (res: Response) =>
    readUnlessRefused(res).then(
      () => null,
      (e: unknown) => (e as SiteRefusedError).reason
    );

  test("data that mentions a challenge, an error page and an outage do not", async () => {
    expect(await reasonOf(Response.json({ note: "Just a moment... px-captcha" }))).toBeNull();
    expect(await reasonOf(new Response("<h1>Server error</h1>", { status: 500 }))).toBeNull();
    expect(await reasonOf(new Response("gone", { status: 404 }))).toBeNull();
    expect(await reasonOf(htmlPage(CHART()))).toBeNull();
  });

  test("Qatar's own captcha flag does", async () => {
    const site = standIn(() => Response.json({ captchaRequired: true }));
    const db = makeSyntheticDb();
    await readQatar(db, site);
    expect(site.pages()).toHaveLength(1);
    expect(readerStatus(db, "qatar_schedule").reason).toBe("challenge");
    db.close();
  });
});

describe("answers after the Qatar reader has stopped", () => {
  const nowSec = () => Math.floor(nowMs / 1000);
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const ask = (db: Database, date: string) =>
    resolveFlightVerdict(AIRLINES.QR, createReaderFactory(db)("QR"), "QR1", date, {
      now: nowSec(),
      lookupTail: null,
    });

  /** Three weeks of reads (the far dates in turn), then a refusal. */
  async function readThenRefused(equipment: string) {
    const db = makeFreshDb();
    const site = standIn((_p, body) => qatarAnswer(body, equipment));
    // Once a day is enough for the past; the last three days leave every date
    // still to come read recently.
    for (let t = T0 - 21 * DAY; t <= T0; t += t < T0 - 3 * DAY ? DAY : 4 * HOUR) {
      setNow(t);
      await readQatar(db, site);
    }
    site.answer = refused["a 403"];
    return { db, site };
  }

  test.each([
    ["a fitted type", "351", true],
    ["a type outside the programme", "388", false],
  ])(
    "%s: the yes or no goes within a day and a half, to not known",
    async (_t, code, firm) => {
      const { db, site } = await readThenRefused(code);
      const flown = site.pages().length;
      expect(verdictSummary(await ask(db, iso(T0 + DAY))).hasStarlink).toBe(firm);

      let lastFirm = 0;
      for (let h = 1; h <= 40 * 24; h += h < 48 ? 1 : 5) {
        setNow(T0 + h * HOUR);
        await readQatar(db, site);
        for (const ahead of [0, 1, 3, 5]) {
          const v = await ask(db, iso(nowMs + ahead * DAY));
          const s = verdictSummary(v);
          // Not known, and never the other way round.
          expect([null, firm]).toContain(s.hasStarlink);
          // A flight that has left keeps the answer read near its departure.
          const left = utc(`${iso(nowMs + ahead * DAY)}T06:40:00Z`) * 1000 < nowMs;
          if (s.hasStarlink !== null && !left) lastFirm = h;
          // Never "not in Qatar's schedule" on the strength of an old read.
          if (h > 36 && v.kind === "qatar_no_data") {
            expect(v.reason).not.toBe("not_scheduled");
            expect(qatarNoDataReason(v)).toStartWith(
              "We last read Qatar's schedule on November 16, 2026, so we don't know the aircraft for QR1"
            );
          }
          if (h > 36 && v.kind === "qatar_history") {
            expect(v.grade).toBe("low");
            expect(qatarHistoryReason(v)).toContain("We last read Qatar's schedule on November 16");
            expect(qatarHistoryReason(v)).not.toContain("hasn't been checked for this date yet");
          }
        }
      }
      expect(lastFirm).toBeGreaterThan(24);
      expect(lastFirm).toBeLessThanOrEqual(36);
      expect(site.pages().length - flown).toBe(3);

      // Past the last of the days we saw, nothing is left to estimate from.
      const v = await ask(db, iso(nowMs + DAY));
      expect(v.kind).toBe("qatar_no_data");
      expect(verdictSummary(v)).toMatchObject({ hasStarlink: null, confidence: "no_data" });
      db.close();
    },
    60_000
  );

  test("on the wire: null, no confident odds, and no route line from old rows", async () => {
    const { db } = await readThenRefused("351");
    const app = createApp(db);
    const day = () => iso(nowMs + 2 * DAY);
    const any = () => jsonOf(app, `/api/check-any-flight?flight_number=QR1&date=${day()}`, HUB);
    const route = async () =>
      (await mcpTool(app, HUB, "predict_route_starlink", { origin: "DOH", destination: "LHR" }))
        .text;
    expect((await any()).hasStarlink).toBe(true);
    expect(await route()).toContain("**Qatar Airways**");

    setNow(T0 + 2 * DAY);
    const later = await any();
    expect(later.hasStarlink).toBeNull();
    expect(later.confidence).toBe("low");
    expect(later.reason).toContain("We last read Qatar's schedule on November 16, 2026");
    expect(await route()).not.toContain("scheduled departures in the next");
    const told = await mcpTool(app, HUB, "check_flight", { flight_number: "QR1", date: day() });
    expect(told.text).toContain("uncertain");
    expect(told.text).not.toMatch(/✈️|❌/);
    db.close();
  }, 30_000);

  test("a through-flight's legs age as one", async () => {
    const db = makeSyntheticDb();
    const leg = (dep: string, arr: string, at: string) =>
      upsertQatarEquipmentHistory(
        db,
        {
          flight_number: "QR773",
          departure_airport: dep,
          service_date: at.slice(0, 10),
          arrival_airport: arr,
          departure_time: utc(at),
          arrival_time: utc(at) + 12 * 3600,
          equipment_code: "351",
          flight_status: "SCHEDULED",
          fetch_origin: "DOH",
          fetch_destination: "EZE",
          fetch_date: "2026-11-17",
        },
        T0 / 1000
      );
    leg("DOH", "GRU", "2026-11-17T05:00:00Z");
    leg("GRU", "EZE", "2026-11-17T21:30:00Z");
    // 37 hours after the read: the first leg left within 36 hours of it.
    setNow(T0 + 37 * HOUR);
    const v = await resolveFlightVerdict(
      AIRLINES.QR,
      createReaderFactory(db)("QR"),
      "QR773",
      "2026-11-17",
      { now: nowSec(), lookupTail: null, leg: { origin: "GRU", destination: "EZE" } }
    );
    expect(v.kind).toBe("qatar");
    expect(verdictSummary(v).hasStarlink).toBe(true);
    db.close();
  });

  test("a reader that reads on answers as before", async () => {
    const { db, site } = await readThenRefused("351");
    site.answer = (_p, body) => qatarAnswer(body);
    for (let h = 4; h <= 72; h += 4) {
      setNow(T0 + h * HOUR);
      await readQatar(db, site);
      for (const ahead of [1, 5]) {
        expect(verdictSummary(await ask(db, iso(nowMs + ahead * DAY))).hasStarlink).toBe(true);
      }
    }
    db.close();
  }, 30_000);
});

describe("answers after an Alaska reader has stopped", () => {
  test("a refused check settles and logs nothing: the plane stays not known", async () => {
    const db = alaskaDb();
    const site = standIn(refused["a 403"]);
    const row = () =>
      db
        .query(
          "SELECT starlink_status, verified_wifi, verified_at FROM united_fleet WHERE tail_number = 'N801AK'"
        )
        .get();
    const logged = () =>
      (db.query("SELECT COUNT(*) AS n FROM starlink_verification_log").get() as { n: number }).n;
    const before = row();
    const app = createApp(db);
    for (let h = 0; h < 30 * 24; h += 6) {
      setNow(T0 + h * HOUR);
      await readAlaska(db, site);
      const date = new Date(nowMs).toISOString().slice(0, 10);
      const a = await jsonOf(app, `/api/check-any-flight?flight_number=AS100&date=${date}`, HUB);
      expect(a.hasStarlink).toBeNull();
    }
    expect(site.pages()).toHaveLength(3);
    expect(row()).toEqual(before);
    expect(logged()).toBe(0);
    expect(readSourceState(db, "alaska_site", "AS")).toMatchObject({
      lastSuccessAt: null,
      lastFailureKind: "blocked",
    });
    db.close();
  }, 30_000);

  test.each([
    ["reading", T0],
    ["paused", T0 + 100 * DAY],
  ])("a type page counts its days from the right clock while %s", (state, clock) => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 60; i++) {
      const tail = `N${600 + i}QX`;
      const aircraft = "Embraer E175LR";
      addFleet(db, tail, "confirmed", {
        airline: "AS",
        aircraftType: aircraft,
        verifiedWifi: "Starlink",
      });
      logVerification(db, {
        tail_number: tail,
        source: "alaska",
        has_starlink: true,
        wifi_provider: "Starlink",
        aircraft_type: aircraft,
        flight_number: `AS${2000 + i}`,
        error: null,
        tail_confirmed: 1,
        airline: "AS",
      });
    }
    setNow(T0 + 100 * DAY);
    // A refused reader logs nothing, so its newest row says nothing of today.
    if (state === "paused") {
      recordRefusal(db, "alaska_site", new SiteRefusedError("forbidden", "HTTP 403"));
    }
    expect(getAircraftTypePageData(db, "AS", "e175")?.logClock).toBe(clock / 1000);
    db.close();
  });

  test("a refused newsroom leaves the last chart and its date as they were", async () => {
    const db = makeSyntheticDb();
    const site = standIn(() => htmlPage(CHART()));
    expect((await readTracker(db, site)).outcome).toBe("success");
    const chart = () =>
      db.query("SELECT type_code, starlink_complete, sheet_updated FROM fleet_progress").all();
    const stored = chart();
    expect(stored.length).toBeGreaterThan(0);
    site.answer = refused["a challenge page sent with a 200"];
    setNow(T0 + DAY);
    expect((await readTracker(db, site)).outcome).toBe("refused");
    setNow(T0 + DAY + HOUR);
    expect((await readTracker(db, site)).outcome).toBe("paused");
    expect(chart()).toEqual(stored);
    db.close();
  });
});

describe("the date beside a count while a site refuses us", () => {
  const ALASKA = "alaskastarlinktracker.com";
  const LONGER = 50;
  // Alaska's own figure is the newer of the chart we read and the one typed in
  // rollout-facts.ts, so this chart takes the day after any newer typed one.
  const typedDays = ["737-800", "e175"].map((slug) => officialCountFor("AS", slug)?.asOf);
  const { day: chartDay } = storedChartDay(typedDays, T0);
  const lastGoodRead = Date.parse(`${chartDay}T08:00:00Z`) + DAY;
  const written = (ms: number) =>
    new Date(ms).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
  const chart = `<p>This chart was last updated on ${written(Date.parse(chartDay))}.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody><tr><td>Embraer 175</td><td>40</td><td>Update complete</td></tr>
<tr><td>Boeing 737-800</td><td>9</td><td>11</td></tr></tbody></table>`;

  /** Read daily up to lastGoodRead; then one site is refused and the rest are read on. */
  async function daysAfter(refusedSite: "alaska_site" | "alaska_tracker") {
    const db = makeSyntheticDb();
    for (let i = 0; i < 60; i++) {
      const [aircraftType, wifi] =
        i < 40 ? ["Embraer E175LR", "Starlink"] : ["Boeing 737-890", i < 43 ? "Starlink" : null];
      const tail = `N${600 + i}AK`;
      const status = wifi ? "confirmed" : "unknown";
      addFleet(db, tail, status, { airline: "AS", aircraftType, verifiedWifi: wifi });
      if (wifi) addPlane(db, tail, wifi, { airline: "AS", aircraft: aircraftType });
    }
    const newsroom = standIn(() => htmlPage(chart));
    for (let d = -1; d <= LONGER; d++) {
      setNow(lastGoodRead + d * DAY);
      if (d === 1 && refusedSite === "alaska_tracker") newsroom.answer = refused["a 403"];
      if (d === 1 && refusedSite === "alaska_site") {
        recordRefusal(db, "alaska_site", new SiteRefusedError("forbidden", "HTTP 403"));
      }
      setMeta(db, "lastUpdated", new Date(nowMs).toISOString(), "AS");
      recordSourceSuccess(db, "fleet_roster", "AS", nowMs);
      if (d < 1 || refusedSite === "alaska_tracker") {
        recordSourceSuccess(db, "alaska_site", "AS", nowMs);
      }
      const { outcome } = await readTracker(db, newsroom);
      recordSyncOutcome(db, "alaska_tracker", "AS", outcome);
      await checkSourceHealth(db, { now: nowMs });
    }
    const app = createApp(db);
    const asOf = async (path: string) =>
      (await bodyOf(app, path, ALASKA)).text.replace(/<!-- -->/g, "").match(/ As of [^.<]+\./)?.[0];
    const dates = { ownFigure: await asOf("/fleet/737-800"), ourCount: await asOf("/fleet/e175") };
    db.close();
    return dates;
  }

  test("a newsroom that refuses us leaves the date beside Alaska's own figure standing", async () => {
    // The E175s count by their type, from the fleet list, which is read on.
    expect(await daysAfter("alaska_tracker")).toEqual({
      ownFigure: ` As of ${written(lastGoodRead)}.`,
      ourCount: ` As of ${written(lastGoodRead + LONGER * DAY)}.`,
    });
  });

  test("the flight status site decides neither count, and its refusal holds neither date", async () => {
    expect(await daysAfter("alaska_site")).toEqual({
      ownFigure: ` As of ${written(lastGoodRead + LONGER * DAY)}.`,
      ourCount: ` As of ${written(lastGoodRead + LONGER * DAY)}.`,
    });
  });
});

test("every reader's site is the one its requests go to", () => {
  expect(Object.values(READER_SITES).map((s) => `${s.origin}${s.path}`)).toEqual([
    "https://qoreservices.qatarairways.com/fltstatus-services/flight/getStatus",
    "https://www.alaskaair.com/status/100/2026-12-25/__data.json",
    "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
  ]);
});
