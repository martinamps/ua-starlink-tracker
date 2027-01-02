/**
 * The onboard banner's speed check: who gets the payload, what a stored
 * result holds and never holds, the limits that bound it, and when a page
 * shows a figure. Every flight and plane is synthetic, except the page checks,
 * which add samples to a copy of the snapshot. No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AIRCRAFT_PAGES } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { clientScriptSrc } from "../src/client/bundle";
import { PassengerBanner } from "../src/components/passenger-banner";
import { speedSentence } from "../src/components/speed-figure";
import { replaceStarlinkPrefixes } from "../src/database/database";
import {
  type SpeedSampleRow,
  median,
  pruneSpeedSamples,
  recordSpeedSample,
  speedStats,
} from "../src/database/speed-samples";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import {
  DOWNLOADS_PER_ADDRESS_PER_HOUR,
  DOWNLOADS_PER_HOUR,
  FLEET_MIN_SAMPLES,
  MIN_DAYS,
  MIN_PLANES,
  SAMPLES_PER_DAY,
  SAMPLES_PER_NETWORK_PER_DAY,
  SAMPLES_PER_PLANE_PER_DAY,
  SPEED_CHECK_KEEPS,
  SPEED_CHECK_NOTICE,
  SPEED_CHECK_PRIVACY_NOTE,
  SPEED_CHECK_WHAT,
  SPEED_COLUMN_DISCLOSURE,
  SPEED_DOWN_PATH,
  SPEED_FIGURES_FROM,
  SPEED_HOLD_MAX_LIFE_SEC,
  SPEED_KEEP_DAYS,
  SPEED_PAYLOAD_BYTES,
  SPEED_PING_PATH,
  SPEED_SAMPLE_PATH,
  SPEED_TOKEN_HEADER,
  SPEED_TOKEN_LIFE_MS,
  SPEED_UNPLACED_DISCLOSURE,
  SPEED_WINDOW_DAYS,
  TYPE_MIN_SAMPLES,
  createSpeedFigures,
  deviceClass,
  speedFigure,
} from "../src/server/speed-check";
import {
  addFleet,
  addPlane,
  bodyOf,
  makeSyntheticDb,
  mcpReq,
  readableText,
  snapshotInMemory,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const NOW = Math.floor(Date.now() / 1000);
const FEED = "74.244.242.0/24,US,US-IL,Chicago,\n2605:59c8:100::/40,US,US-IL,Chicago,\n";
const ONBOARD_IP = "74.244.242.158";
const PHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Safari/605.1.15";

function starlinkLeg(db: Database, tail: string, flight: string, type = "Boeing 737 MAX 9") {
  addPlane(db, tail, "Starlink", { aircraft: type });
  addFleet(db, tail, "confirmed", { aircraftType: type, verifiedWifi: "Starlink" });
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, 'ORD', 'DEN', ?, ?, ?, 'UA')`
  ).run(tail, flight, NOW - 3600, NOW + 2 * 3600, NOW - 1800);
}

function onboardApp(db: Database, speedClock?: () => number) {
  replaceStarlinkPrefixes(db, parseGeofeed(FEED));
  return createApp(db, { speedClock });
}

type App = ReturnType<typeof createApp>;

function ask(
  app: App,
  path: string,
  opts: {
    host?: string;
    ip?: string;
    agent?: string;
    fetchSite?: string | null;
    method?: string;
    body?: string;
  } = {}
) {
  const headers: Record<string, string> = {
    host: opts.host ?? UA,
    "cf-connecting-ip": opts.ip ?? ONBOARD_IP,
    "user-agent": opts.agent ?? PHONE,
  };
  if (opts.fetchSite !== null) headers["sec-fetch-site"] = opts.fetchSite ?? "same-origin";
  return app.dispatch(
    new Request(`https://${opts.host ?? UA}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body,
    })
  );
}

async function tokenFor(app: App, ip = ONBOARD_IP): Promise<string> {
  const res = await ask(app, `${SPEED_DOWN_PATH}?r=1`, { ip });
  expect(res.status).toBe(200);
  const token = res.headers.get(SPEED_TOKEN_HEADER);
  expect(token).toMatch(/^[0-9a-f]{32}$/);
  return token as string;
}

const sampleBody = (token: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ t: token, f: null, b: 1_000_000, d: 500, r: 60, ...over });

async function postSample(app: App, body: string, ip = ONBOARD_IP) {
  const res = await ask(app, SPEED_SAMPLE_PATH, { method: "POST", body, ip });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()) as { recorded: boolean; counts: boolean; type: boolean };
}

const NOT_KEPT = { recorded: false, counts: false, type: false };

const rows = (db: Database) =>
  db.query("SELECT * FROM speed_samples ORDER BY id").all() as Record<string, unknown>[];

describe("who gets the check", () => {
  test("the banner's audience gets the ping and the whole payload, uncached, with a token", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    const ping = await ask(app, `${SPEED_PING_PATH}?r=a`);
    expect(ping.status).toBe(204);
    expect(ping.headers.get("cache-control")).toBe("no-store");
    const down = await ask(app, `${SPEED_DOWN_PATH}?r=b`);
    expect(down.status).toBe(200);
    expect(down.headers.get("content-type")).toBe("application/octet-stream");
    expect(down.headers.get("cache-control")).toContain("no-store");
    expect(down.headers.get("cache-control")).toContain("no-transform");
    expect(down.headers.get(SPEED_TOKEN_HEADER)).toMatch(/^[0-9a-f]{32}$/);
    expect((await down.arrayBuffer()).byteLength).toBe(SPEED_PAYLOAD_BYTES);
    // The same bytes serve the next ask whole.
    const again = await ask(app, `${SPEED_DOWN_PATH}?r=c`);
    expect((await again.arrayBuffer()).byteLength).toBe(SPEED_PAYLOAD_BYTES);
    db.close();
  });

  test("anyone else gets the not-found page and no payload: ground, robots, scripts, other sites", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    const refused = [
      { ip: "8.8.8.8" },
      { agent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
      { agent: "curl/8.4.0" },
      { fetchSite: null },
      { fetchSite: "cross-site" },
      { host: HUB },
      { host: AS },
    ];
    for (const opts of refused) {
      for (const path of [SPEED_PING_PATH, SPEED_DOWN_PATH]) {
        const res = await ask(app, path, opts);
        expect(res.status, `${path} ${JSON.stringify(opts)}`).toBe(404);
        expect(res.headers.get(SPEED_TOKEN_HEADER)).toBeNull();
        expect((await res.arrayBuffer()).byteLength).toBeLessThan(SPEED_PAYLOAD_BYTES);
      }
      const post = await ask(app, SPEED_SAMPLE_PATH, { ...opts, method: "POST", body: "{}" });
      expect(post.status).not.toBe(200);
    }
    expect(rows(db)).toEqual([]);
    db.close();
  });

  test("a wrong method is a 405, and the route tag stays /static", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    expect((await ask(app, SPEED_DOWN_PATH, { method: "POST", body: "x" })).status).toBe(405);
    expect((await ask(app, SPEED_SAMPLE_PATH)).status).toBe(405);
    expect(app.routeTags.some((t) => t.includes("speed"))).toBe(false);
    db.close();
  });
});

describe("what bounds the cost", () => {
  test("one address gets its hour's payloads, then a 429; another address still gets one", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    for (let i = 0; i < DOWNLOADS_PER_ADDRESS_PER_HOUR; i++) await tokenFor(app);
    const over = await ask(app, SPEED_DOWN_PATH);
    expect(over.status).toBe(429);
    expect(over.headers.get(SPEED_TOKEN_HEADER)).toBeNull();
    expect(((await over.json()) as { error: string }).error).toBeString();
    await tokenFor(app, "74.244.242.7");
    db.close();
  });

  test("every address together gets the hour's payloads, then a 429", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    let served = 0;
    for (let i = 0; served < DOWNLOADS_PER_HOUR; i++) {
      const ip = `74.244.242.${1 + Math.floor(i / DOWNLOADS_PER_ADDRESS_PER_HOUR)}`;
      const res = await ask(app, SPEED_DOWN_PATH, { ip });
      expect(res.status).toBe(200);
      served++;
    }
    expect((await ask(app, SPEED_DOWN_PATH, { ip: "74.244.242.250" })).status).toBe(429);
    db.close();
  });

  test("an IPv6 connection is its /56, the one a dish's clients share", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    // Two /64s of one /56 share its hour.
    const sameDish = ["2605:59c8:100:1200::1", "2605:59c8:100:12ff::9"];
    for (let i = 0; i < DOWNLOADS_PER_ADDRESS_PER_HOUR; i++) await tokenFor(app, sameDish[i % 2]);
    for (const ip of sameDish) expect((await ask(app, SPEED_DOWN_PATH, { ip })).status).toBe(429);
    await tokenFor(app, "2605:59c8:100:1300::1");
    db.close();
  });

  test("a connection's hour comes back an hour on", async () => {
    const db = makeSyntheticDb();
    let now = Date.now();
    const app = onboardApp(db, () => now);
    for (let i = 0; i < DOWNLOADS_PER_ADDRESS_PER_HOUR; i++) await tokenFor(app);
    expect((await ask(app, SPEED_DOWN_PATH)).status).toBe(429);
    now += 3600 * 1000 + 1;
    await tokenFor(app);
    db.close();
  });
});

describe("a posted result", () => {
  test("is kept with the plane our schedule names for the sent flight, and nothing about the passenger", async () => {
    const db = makeSyntheticDb();
    starlinkLeg(db, "N37510", "UA2026");
    const app = onboardApp(db);
    const spy = spyOn(metrics, "increment");
    const kept = await postSample(app, sampleBody(await tokenFor(app), { f: "ua 2026" }));
    expect(kept).toEqual({ recorded: true, counts: true, type: true });
    const [row] = rows(db);
    expect(row).toMatchObject({
      airline: "UA",
      tail_number: "N37510",
      aircraft_family: "B737-MAX9",
      our_answer: "yes",
      in_geofeed: 1,
      device: "phone",
      down_kbps: 16000,
      rtt_ms: 60,
      down_bytes: 1_000_000,
      down_ms: 500,
    });
    expect(row.measured_hour as number).toBeLessThanOrEqual(NOW);
    expect((row.measured_hour as number) % 3600).toBe(0);
    const stored = JSON.stringify(row);
    for (const leak of [ONBOARD_IP, "74.244.242", "Mozilla", "iPhone OS", "UA2026"]) {
      expect(stored).not.toContain(leak);
    }
    const counted = spy.mock.calls.filter(([n]) => n === COUNTERS.SPEED_CHECK);
    expect(counted.map(([, t]) => t)).toContainEqual({
      airline: "united",
      action: "sample",
      outcome: "stored",
      tied: "yes",
    });
    for (const [, tags] of counted) {
      expect(Object.keys(tags ?? {}).sort()).toEqual(["action", "airline", "outcome", "tied"]);
    }
    spy.mockRestore();
    db.close();
  });

  test("with no flight sent it is kept untied, and counts for no figure", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    expect(await postSample(app, sampleBody(await tokenFor(app)))).toEqual({
      recorded: true,
      counts: false,
      type: false,
    });
    expect(rows(db)[0]).toMatchObject({
      airline: "UA",
      tail_number: null,
      aircraft_family: null,
      our_answer: "none",
    });
    db.close();
  });

  test("a plane our record doesn't count as Starlink is kept but counts for nothing", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N37504", "Starlink", { aircraft: "Boeing 737-800" });
    addFleet(db, "N37504", "negative", { aircraftType: "Boeing 737-800", verifiedWifi: "Viasat" });
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N37504', 'UA2021', 'ORD', 'DEN', ?, ?, ?, 'UA')`
    ).run(NOW - 3600, NOW + 3600, NOW - 1800);
    const app = onboardApp(db);
    const kept = await postSample(app, sampleBody(await tokenFor(app), { f: "UA2021" }));
    expect(kept).toEqual({ recorded: true, counts: false, type: false });
    expect(rows(db)[0]).toMatchObject({ tail_number: "N37504", our_answer: "no" });
    db.close();
  });

  test("a Starlink plane of a type with no page counts for the airline's figure only", async () => {
    const db = makeSyntheticDb();
    starlinkLeg(db, "N401UA", "UA2030", "Embraer E170");
    const app = onboardApp(db);
    const kept = await postSample(app, sampleBody(await tokenFor(app), { f: "UA2030" }));
    expect(kept).toEqual({ recorded: true, counts: true, type: false });
    db.close();
  });

  test("needs a token of a payload this connection fetched, once", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    expect(await postSample(app, sampleBody("0".repeat(32)))).toEqual(NOT_KEPT);
    const token = await tokenFor(app);
    expect((await postSample(app, sampleBody(token), "74.244.242.9")).recorded).toBe(false);
    expect((await postSample(app, sampleBody(token))).recorded).toBe(true);
    expect((await postSample(app, sampleBody(token))).recorded).toBe(false);
    expect(rows(db)).toHaveLength(1);
    db.close();
  });

  test("values no link can give are turned away", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    const absurd: Record<string, unknown>[] = [
      { b: SPEED_PAYLOAD_BYTES + 1 },
      { b: 1000 },
      { d: 5 },
      // Longer than the token has been out.
      { d: 9000 },
      // 1.6 Gbps.
      { b: 4_000_000, d: 20 },
      { r: 1 },
      { r: 60_000 },
      { b: "1000000" },
      { r: Number.NaN },
    ];
    for (const [i, over] of absurd.entries()) {
      // An address each, so the hour's payloads never run out.
      const ip = `74.244.242.${40 + i}`;
      const kept = await postSample(app, sampleBody(await tokenFor(app, ip), over), ip);
      expect(kept.recorded, JSON.stringify(over)).toBe(false);
    }
    for (const junk of ["", "not json", "[]", "null", JSON.stringify({ t: 12 })]) {
      expect((await postSample(app, junk)).recorded).toBe(false);
    }
    expect(rows(db)).toEqual([]);
    db.close();
  });

  test("one plane keeps its day's results, so no flight fills its type's figure", async () => {
    const db = makeSyntheticDb();
    starlinkLeg(db, "N37511", "UA2027");
    const app = onboardApp(db);
    const kept: boolean[] = [];
    for (let i = 0; i <= SAMPLES_PER_PLANE_PER_DAY; i++) {
      const ip = `74.244.242.${100 + i}`;
      kept.push(
        (await postSample(app, sampleBody(await tokenFor(app, ip), { f: "UA2027" }), ip)).recorded
      );
    }
    expect(kept.filter(Boolean)).toHaveLength(SAMPLES_PER_PLANE_PER_DAY);
    expect(kept.at(-1)).toBe(false);
    db.close();
  });

  test("a token lasts its minute and a bit, no longer", async () => {
    const db = makeSyntheticDb();
    let now = Date.now();
    const app = onboardApp(db, () => now);
    const late = await tokenFor(app);
    const prompt = await tokenFor(app);
    now += 2000;
    expect((await postSample(app, sampleBody(prompt))).recorded).toBe(true);
    now += SPEED_TOKEN_LIFE_MS;
    expect(await postSample(app, sampleBody(late))).toEqual(NOT_KEPT);
    db.close();
  });

  test("one connection keeps its day's results, whatever flights it names", async () => {
    const db = makeSyntheticDb();
    const app = onboardApp(db);
    const kept: boolean[] = [];
    for (let i = 0; i <= SAMPLES_PER_NETWORK_PER_DAY; i++) {
      kept.push((await postSample(app, sampleBody(await tokenFor(app)))).recorded);
    }
    expect(kept.filter(Boolean)).toHaveLength(SAMPLES_PER_NETWORK_PER_DAY);
    expect(kept.at(-1)).toBe(false);
    db.close();
  });

  test("the site keeps its day's results, then no more", async () => {
    const db = makeSyntheticDb();
    seed(db, SAMPLES_PER_DAY, {}, () => 0);
    const app = onboardApp(db);
    expect(await postSample(app, sampleBody(await tokenFor(app)))).toEqual(NOT_KEPT);
    expect(rows(db)).toHaveLength(SAMPLES_PER_DAY);
    db.close();
  });
});

describe("what a stored row may hold", () => {
  test("every column is named in the banner's sentence, and the sentence says each", () => {
    const db = makeSyntheticDb();
    const columns = (db.query("PRAGMA table_info(speed_samples)").all() as { name: string }[]).map(
      (c) => c.name
    );
    expect(columns.sort()).toEqual(Object.keys(SPEED_COLUMN_DISCLOSURE).sort());
    for (const phrase of Object.values(SPEED_COLUMN_DISCLOSURE)) {
      if (phrase) expect(SPEED_CHECK_PRIVACY_NOTE).toContain(phrase);
    }
    expect(SPEED_CHECK_PRIVACY_NOTE).toContain(
      "Never your address or anything else about your browser"
    );
    // The flight is held apart, and the sentence says when and for how long.
    const held = (
      db.query("PRAGMA table_info(speed_unplaced_flights)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(held.sort()).toEqual(Object.keys(SPEED_UNPLACED_DISCLOSURE).sort());
    for (const phrase of Object.values(SPEED_UNPLACED_DISCLOSURE)) {
      if (phrase) expect(SPEED_CHECK_PRIVACY_NOTE).toContain(phrase);
    }
    expect(SPEED_CHECK_PRIVACY_NOTE).toContain(
      "The flight number is kept only when our schedule can't name your plane as you send"
    );
    expect(SPEED_CHECK_PRIVACY_NOTE).toContain("at most two days");
    expect(SPEED_HOLD_MAX_LIFE_SEC).toBe(2 * 86400);
    db.close();
  });

  test("rows go after a year, and past the row limit", () => {
    const db = makeSyntheticDb();
    seed(db, 3, {}, () => (SPEED_KEEP_DAYS + 2) * 24);
    seed(db, 4, {}, () => 1);
    expect(pruneSpeedSamples(db, 1000, NOW - SPEED_KEEP_DAYS * 86400)).toBe(3);
    expect(rows(db)).toHaveLength(4);
    expect(pruneSpeedSamples(db, 2, NOW - SPEED_KEEP_DAYS * 86400)).toBe(2);
    expect(rows(db)).toHaveLength(2);
    db.close();
  });

  test("the banner shows the button, what it does and what it keeps, and runs nothing by itself", () => {
    const html = readableText(renderToStaticMarkup(PassengerBanner({ site: SITES.united })));
    expect(html).toContain('id="psgr-speed-run"');
    expect(html).toContain("Test my Wi-Fi speed");
    expect(html).toContain(SPEED_CHECK_WHAT);
    expect(html).toContain(SPEED_CHECK_KEEPS);
    // The whole note is one tap away, inside the box, never left out.
    expect(html).toMatch(
      new RegExp(
        `<details id="psgr-speed-privacy"[^>]*>.*<summary[^>]*>What a check keeps</summary>.*${SPEED_CHECK_PRIVACY_NOTE.slice(0, 60).replace(/[()]/g, "\\$&")}`
      )
    );
    expect(html).toContain(SPEED_CHECK_PRIVACY_NOTE);
    expect(SPEED_CHECK_WHAT).toContain("runs only when you tap");
    // The gist says nothing the note doesn't.
    expect(SPEED_CHECK_KEEPS).toBe("It never keeps your address.");
    expect(SPEED_CHECK_PRIVACY_NOTE).toContain("Never your address");
    // No inline script: its one script is the banner's own bundle, which waits for the tap.
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts).toEqual([`<script src="${clientScriptSrc("onboard")}" defer="">`]);
  });

  test("the device class is one of four words", () => {
    expect(deviceClass(PHONE)).toBe("phone");
    expect(deviceClass("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)")).toBe("tablet");
    expect(deviceClass("Mozilla/5.0 (Linux; Android 15; SM-X710)")).toBe("tablet");
    expect(deviceClass("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari")).toBe("phone");
    expect(deviceClass("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("computer");
    expect(deviceClass("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("computer");
    expect(deviceClass(null)).toBe("other");
  });
});

function seed(
  db: Database,
  n: number,
  over: Partial<SpeedSampleRow> = {},
  // Six hours apart: a type's threshold spans several days, the airline's stays in the window.
  hoursAgo = (i: number) => i * 6
): void {
  for (let i = 0; i < n; i++) {
    recordSpeedSample(
      db,
      {
        airline: "UA",
        tail: `N${600 + (i % 7)}SY`,
        family: "E175",
        ourAnswer: "yes",
        inGeofeed: true,
        device: "phone",
        downKbps: 20_000 + i * 1000,
        rttMs: 50 + i,
        downBytes: 2_000_000,
        downMs: 800,
        ...over,
      },
      NOW - hoursAgo(i) * 3600
    );
  }
}

/** The figures as they read once a check's results may show, from any date on. */
const figuresOf = (db: Database, from = 0) => createSpeedFigures(db, undefined, from);

describe("when a figure shows", () => {
  test("never from a check too short for a satellite link, however many, on however many planes and days", () => {
    const db = makeSyntheticDb();
    seed(db, FLEET_MIN_SAMPLES * 2, {}, (i) => i * 3);
    expect(SPEED_FIGURES_FROM).toBeNull();
    const figures = createSpeedFigures(db);
    expect(figures.forType("UA", "E175")).toBeNull();
    expect(figures.forAirline("UA")).toBeNull();
    // The same rows would show, were the check's results fit to.
    expect(figuresOf(db).forAirline("UA")?.samples).toBe(FLEET_MIN_SAMPLES * 2);
    // They are still kept and counted: the onboard box words them so.
    expect(figures.progress("UA")?.samples).toBe(FLEET_MIN_SAMPLES * 2);
    db.close();
  });

  test("a longer check's start leaves out every result from before it, and from the hour it began in", () => {
    const db = makeSyntheticDb();
    const start = Math.floor(NOW / 3600) * 3600 - 10 * 86400 + 1800;
    const at = (sec: number) => () => (NOW - sec) / 3600;
    // Too low, as the short check reads: before the start, and in its hour.
    seed(db, FLEET_MIN_SAMPLES, { downKbps: 40_000 }, (i) => (NOW - start) / 3600 + 1 + i);
    seed(db, 5, { downKbps: 40_000 }, at(start + 600));
    expect(figuresOf(db, start).forType("UA", "E175")).toBeNull();
    expect(figuresOf(db, start).progress("UA")?.samples).toBe(0);
    seed(db, TYPE_MIN_SAMPLES, { downKbps: 200_000 });
    const f = figuresOf(db, start).forType("UA", "E175");
    expect(f?.samples).toBe(TYPE_MIN_SAMPLES);
    expect(f?.downMbps).toBe(200);
    expect(f?.from).toBeGreaterThan(start);
    // A start on the hour takes that hour's results in.
    const hour = Math.floor(NOW / 3600) * 3600 - 20 * 86400;
    const exact = makeSyntheticDb();
    seed(exact, 3, {}, at(hour + 60));
    seed(exact, 3, {}, at(hour - 60));
    expect(figuresOf(exact, hour).progress("UA")?.samples).toBe(3);
    exact.close();
    db.close();
  });

  test("a type shows at its threshold, never below, and only from tied Starlink checks in the window", () => {
    const db = makeSyntheticDb();
    seed(db, TYPE_MIN_SAMPLES - 1);
    // Kept, never counted: untied, a plane held as no, too old, another type.
    seed(db, 5, { tail: null, ourAnswer: "none" });
    seed(db, 5, { ourAnswer: "no" });
    seed(db, 5, {}, () => (SPEED_WINDOW_DAYS + 1) * 24);
    seed(db, 5, { family: "CRJ-550" });
    const figures = figuresOf(db);
    expect(figures.forType("UA", "E175")).toBeNull();
    seed(db, 1, {}, () => 2);
    const fresh = figuresOf(db).forType("UA", "E175");
    expect(fresh).not.toBeNull();
    expect(fresh?.samples).toBe(TYPE_MIN_SAMPLES);
    expect(fresh?.planes).toBeGreaterThan(1);
    expect(fresh?.from).toBeLessThanOrEqual(fresh?.to ?? 0);
    expect(fresh?.downMbps).toBeGreaterThan(0);
    expect(figuresOf(db).forType("AS", "E175")).toBeNull();
    db.close();
  });

  test("the airline shows at its threshold, never below", () => {
    const db = makeSyntheticDb();
    seed(db, FLEET_MIN_SAMPLES - 1);
    expect(figuresOf(db).forAirline("UA")).toBeNull();
    seed(db, 1, { family: "B737-MAX9" });
    const f = figuresOf(db).forAirline("UA");
    expect(f?.samples).toBe(FLEET_MIN_SAMPLES);
    db.close();
  });

  test("no figure comes from fewer planes than the floor, however many checks", () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < FLEET_MIN_SAMPLES; i++) {
      seed(db, 1, { tail: `N${700 + (i % (MIN_PLANES - 1))}SY` }, () => (i * 6) % 600);
    }
    expect(figuresOf(db).forType("UA", "E175")).toBeNull();
    expect(figuresOf(db).forAirline("UA")).toBeNull();
    seed(db, 1, { tail: "N799SY" });
    expect(figuresOf(db).forType("UA", "E175")?.planes).toBe(MIN_PLANES);
    db.close();
  });

  test("no figure comes from fewer days than the floor, however many checks and planes", () => {
    const db = makeSyntheticDb();
    seed(db, FLEET_MIN_SAMPLES, {}, () => 0);
    expect(figuresOf(db).forType("UA", "E175")).toBeNull();
    expect(figuresOf(db).forAirline("UA")).toBeNull();
    seed(db, 1, {}, () => 48);
    expect(MIN_DAYS).toBeGreaterThan(2);
    expect(figuresOf(db).forType("UA", "E175")).toBeNull();
    seed(db, 1, {}, () => 24);
    const f = figuresOf(db).forType("UA", "E175");
    expect(f?.samples).toBe(FLEET_MIN_SAMPLES + 2);
    expect(speedStats(db, "UA", NOW - 7 * 86400, "E175")?.days).toBe(MIN_DAYS);
    db.close();
  });

  test("medians are the middle value, and the sentence says how many, on how many planes, and when", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    const db = makeSyntheticDb();
    seed(db, MIN_PLANES, {}, (i) => i * 24);
    const stats = speedStats(db, "UA", NOW - 7 * 86400);
    expect(stats?.downKbps).toBe(20_000 + Math.floor(MIN_PLANES / 2) * 1000);
    expect(speedFigure(stats, MIN_PLANES + 1)).toBeNull();
    const fig = speedFigure(stats, MIN_PLANES);
    expect(fig).not.toBeNull();
    if (!fig) throw new Error("no figure");
    const text = speedSentence(fig, "United's E175 planes");
    expect(text).toContain(
      "Speed checks sent from our onboard box for flights our schedule had on United's E175 planes"
    );
    expect(text).toContain(`${20 + Math.floor(MIN_PLANES / 2)} Mbps`);
    expect(text).toContain(`${MIN_PLANES} checks on ${MIN_PLANES} planes`);
    db.close();
  });

  test("a database without the table shows nothing rather than failing", () => {
    const db = makeSyntheticDb();
    db.exec("DROP TABLE speed_samples");
    expect(figuresOf(db).forAirline("UA")).toBeNull();
    expect(figuresOf(db).progress("UA")).toBeNull();
    db.close();
  });

  test("progress counts the airline's counted checks below the gates too, and nothing else", () => {
    const db = makeSyntheticDb();
    expect(figuresOf(db).progress("UA")).toEqual({ samples: 0, planes: 0, days: 0 });
    seed(db, 6);
    // Kept, never counted: untied, a plane held as no, too old, another airline.
    seed(db, 3, { tail: null, ourAnswer: "none" });
    seed(db, 3, { ourAnswer: "no" });
    seed(db, 3, {}, () => (SPEED_WINDOW_DAYS + 1) * 24);
    seed(db, 3, { airline: "AS" });
    const p = figuresOf(db).progress("UA");
    expect(p?.samples).toBe(6);
    expect(p?.planes).toBe(6);
    expect(p?.days).toBeGreaterThanOrEqual(1);
    expect(figuresOf(db).forAirline("UA")).toBeNull();
    db.close();
  });
});

describe("the pages", () => {
  const page = async (app: App, path: string) => {
    const res = await app.dispatch(new Request(`https://${UA}${path}`, { headers: { host: UA } }));
    expect(res.status).toBe(200);
    return readableText(await res.text());
  };

  // The snapshot's own checks (from the live site, once it has some) go
  // first: these tests count only the ones they add.
  const freshSnapshot = () => {
    const db = snapshotInMemory();
    db.exec("DELETE FROM speed_samples");
    return db;
  };

  test("with more checks than any gate asks, nothing anyone reads gives their speed", async () => {
    const db = freshSnapshot();
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    const families = AIRCRAFT_PAGES.UA.map((t) => t.family);
    // Every type past the airline's gate by itself, at a speed nobody else states.
    for (const family of families) {
      seed(db, FLEET_MIN_SAMPLES, { family, downKbps: 43_000, rttMs: 137 });
    }
    const ready = createSpeedFigures(db, undefined, 0);
    for (const family of families) expect(ready.forType("UA", family)?.downMbps).toBe(43);
    expect(ready.forAirline("UA")?.downMbps).toBe(43);

    const app = createApp(db);
    const read: [string, string][] = [];
    const take = async (path: string, host = UA) => {
      const { status, text } = await bodyOf(app, path, host);
      if (status === 200) read.push([`${host}${path}`, readableText(text)]);
      return status;
    };
    for (const path of ["/", "/is-starlink-free", "/methodology", "/how-to-check", "/fleet"]) {
      expect(await take(path)).toBe(200);
    }
    expect(await take("/fleet/N130SY")).toBe(200);
    for (const host of [UA, HUB]) {
      for (const path of ["/llms.txt", "/api/data", "/api/fleet-summary", "/feed.xml"]) {
        expect({ host, path, status: await take(path, host) }).toEqual({ host, path, status: 200 });
      }
    }
    expect(await take("/data/starlink-tails.csv")).toBe(200);
    // A type with too few planes in the snapshot has no page.
    const types: number[] = [];
    for (const { slug } of AIRCRAFT_PAGES.UA) types.push(await take(`/fleet/${slug}`));
    expect(types).toContain(200);
    for (const [host, query] of [
      [UA, undefined],
      [HUB, "?scope=UA"],
    ] as const) {
      for (const name of ["get_fleet_stats", "list_starlink_aircraft"]) {
        const res = await app.dispatch(
          mcpReq(host, "tools/call", { name, arguments: {} }, { query })
        );
        read.push([`${name} on ${host}`, await res.text()]);
      }
    }
    // The box a passenger sees on every page.
    const onboard = readableText(await (await ask(app, "/")).text());
    expect(onboard).toContain('id="psgr-speed-run"');
    read.push(["the onboard box", onboard]);

    const OURS = ["43 Mbps", "137 ms", "onboard-speed", "psgr-speed-fleet", "Speed checks sent"];
    const given = read.filter(([, text]) => OURS.some((w) => text.includes(w)));
    expect(given.map(([what]) => what)).toEqual([]);
    // Nor is one promised for when more come in.
    const promised = read.filter(
      ([what, text]) =>
        what !== "the onboard box" &&
        /once (there are )?enough|once passengers send|own median/i.test(text)
    );
    expect(promised.map(([what]) => what)).toEqual([]);
    // Others' figures stay where ours would have gone.
    const free = read.find(([w]) => w === `${UA}/is-starlink-free`)?.[1];
    expect(free).toContain("figures others have published, not our measurements");
    db.close();
  }, 60_000);

  test("once its results may show, a type page and the free Wi-Fi page show their figures only past the gate", async () => {
    const db = freshSnapshot();
    const shows = { speedFiguresFrom: 0 };
    const before = createApp(db, shows);
    expect(await page(before, "/fleet/e175")).not.toContain("Passengers' speed checks");
    expect(await page(before, "/is-starlink-free")).not.toContain("Speed checks sent from");
    seed(db, TYPE_MIN_SAMPLES);
    const typeOnly = createApp(db, shows);
    const type = await page(typeOnly, "/fleet/e175");
    expect(type).toContain("Passengers' speed checks");
    expect(type).not.toContain("Speed measured on board");
    expect(type).toContain("We can't confirm the sender was on board");
    expect(type).toContain("a few people sending checks could sway this figure or make it up");
    expect(type).toContain(`${TYPE_MIN_SAMPLES} checks on`);
    expect(type).toContain("/methodology#onboard-check");
    expect(await page(typeOnly, "/is-starlink-free")).not.toContain("Speed checks sent from");
    seed(db, FLEET_MIN_SAMPLES - TYPE_MIN_SAMPLES, { family: "CRJ-550" });
    const fleet = await page(createApp(db, shows), "/is-starlink-free");
    expect(fleet).toContain(
      "Speed checks sent from our onboard box for flights our schedule had on United Starlink planes"
    );
    expect(fleet).toContain("could sway this figure or make it up");
    expect(fleet).toContain(`${FLEET_MIN_SAMPLES} checks on`);
    db.close();
  });

  test("no tail page shows a speed", async () => {
    const db = freshSnapshot();
    // A plane the snapshot lists, with more checks than any gate asks.
    seed(db, FLEET_MIN_SAMPLES, { tail: "N130SY" });
    const text = await page(createApp(db, { speedFiguresFrom: 0 }), "/fleet/N130SY");
    expect(text).toContain("N130SY");
    expect(text).not.toContain("speed check");
    expect(text).not.toContain("Mbps");
    db.close();
  });

  test("the method page says what the check does, keeps and shows", async () => {
    const text = await page(createApp(snapshotInMemory()), "/methodology");
    expect(text).toContain(SPEED_CHECK_NOTICE.what);
    expect(text).toContain(SPEED_CHECK_NOTICE.shown);
    expect(SPEED_CHECK_NOTICE.shown).toContain("We publish no speed figure from these checks");
    // The per-connection count lives in memory and starts over at a restart,
    // so the page promises nothing of it.
    expect(SPEED_CHECK_NOTICE.kept).not.toContain("from one connection");
  });
});
