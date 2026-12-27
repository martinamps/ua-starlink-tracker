/**
 * A type rule answers for a block of numbers, made-up ones included, so its yes
 * is said flat only for a number we have reason to think flies. Alaska's two
 * all-Starlink blocks are the ones that answer that way. Fixtures are built
 * here; nothing reads the snapshot or the network.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { type CheckFlightBody, renderFlightAnswer } from "../src/client/flight-answer";
import { monthDay } from "../src/components/ui/format";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { FLIGHT_UNSEEN_DAYS } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { unseenFlight } from "../src/server/unseen-flight";
import { bodyOf, jsonIsland, jsonOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const AS = AIRLINES.AS;
const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
beforeAll(() => setSystemTime(new Date(now * 1000)));
afterAll(() => setSystemTime());
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
});

const DATE = utcDay((now + 13 * DAY) * 1000);
const DAILY = "AS851";
const WEEKLY = "AS3491";
const STALE = "AS929";
const MADE_UP = ["AS2588", "AS990"];
const STALE_AT = now - (FLIGHT_UNSEEN_DAYS + 12) * DAY;

function seenRoute(db: Database, fn: string, at: number): void {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'HNL', 'SEA', 20000, ?, ?, 3)`
  ).run(fn, at - 60 * DAY, at);
}

function flown(db: Database, airline: string, fn: string, departs: number): void {
  const leg = { departure_airport: "HNL", arrival_airport: "SEA" };
  logFlightAssignments(
    db,
    airline,
    "N380HA",
    [{ flight_number: fn, ...leg, departure_time: departs, arrival_time: departs + 20000 }],
    now,
    now,
    "lookup"
  );
}

function fixture(): Database {
  const db = makeFreshDb();
  seenRoute(db, DAILY, now - 3600);
  seenRoute(db, WEEKLY, now - 7 * DAY);
  seenRoute(db, STALE, STALE_AT);
  return db;
}

const unseen = (db: Database, fn: string) => unseenFlight(AS, createReaderFactory(db)("AS"), fn);

const page = async (db: Database, path: string) => {
  const { status, text } = await bodyOf(createApp(db), path, AS_HOST);
  expect(status).toBe(200);
  return readableText(text);
};
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const metaOf = (html: string) => html.match(/<meta name="description" content="([^"]*)"/)?.[1];
const FLAT_YES = /Yes — every aircraft|Yes: AS/;

describe("which numbers we have seen", () => {
  test("a made-up number, and one last seen past the cut-off, are unseen", () => {
    const db = fixture();
    for (const fn of MADE_UP) expect(unseen(db, fn)).toEqual({ lastSeen: null });
    expect(unseen(db, STALE)).toEqual({ lastSeen: STALE_AT });
    db.close();
  });

  test("a daily number and a weekly one that skipped a week are not", () => {
    const db = fixture();
    expect(unseen(db, DAILY)).toBeNull();
    expect(unseen(db, WEEKLY)).toBeNull();
    seenRoute(db, "AS3488", now - FLIGHT_UNSEEN_DAYS * DAY + 3600);
    expect(unseen(db, "AS3488")).toBeNull();
    db.close();
  });

  test("a new flight counts from the day its first departure shows", () => {
    const db = fixture();
    expect(unseen(db, "AS888")).toEqual({ lastSeen: null });
    flown(db, "AS", "AS888", now + DAY);
    expect(unseen(db, "AS888")).toBeNull();
    db.close();
  });

  test("a flight only a lookup has seen, or a partner's plane flew, counts", () => {
    const db = fixture();
    flown(db, "AS", "AS870", now - 2 * DAY);
    flown(db, "HA", "AS871", now - 2 * DAY);
    expect(unseen(db, "AS870")).toBeNull();
    expect(unseen(db, "AS871")).toBeNull();
    db.close();
  });

  test("a stalled feed ages nothing, and an empty store says nothing", () => {
    const db = makeFreshDb();
    expect(unseen(db, "AS2588")).toBeNull();
    seenRoute(db, DAILY, now - 40 * DAY);
    seenRoute(db, WEEKLY, now - 45 * DAY);
    expect(unseen(db, DAILY)).toBeNull();
    expect(unseen(db, WEEKLY)).toBeNull();
    db.close();
  });
});

describe("a flight page's first words", () => {
  test.each(MADE_UP)("%s, never seen: that first, then what holds if it flies", async (fn) => {
    const db = fixture();
    const lead = `We haven't seen ${fn} fly`;
    const rest =
      "If it's on your booking, the number is right, and every aircraft that flies it has Starlink. If it isn't, check the number.";
    for (const path of [`/check-flight/${fn}`, `/check-flight/${fn}/${DATE}`]) {
      const html = await page(db, path);
      const said = text(html.slice(html.indexOf("</h1>")));
      expect(said.indexOf(lead)).toBeGreaterThan(-1);
      expect(said.indexOf(rest)).toBeGreaterThan(said.indexOf(lead));
      expect(said).not.toMatch(FLAT_YES);
    }
    const dated = await page(db, `/check-flight/${fn}/${DATE}`);
    expect(metaOf(dated)).toBe(`${lead}. ${rest}`);
    db.close();
  });

  test("a number last seen weeks ago says when, on both pages and to search", async () => {
    const db = fixture();
    const lead = `We haven't seen ${STALE} since ${monthDay(STALE_AT, now)}`;
    const undated = await page(db, `/check-flight/${STALE}`);
    expect(text(undated)).toContain(`${lead}. If it still flies, it's on `);
    expect(metaOf(undated)).toContain(`${lead}.`);
    const dated = await page(db, `/check-flight/${STALE}/${DATE}`);
    expect(metaOf(dated)).toBe(
      `${lead}. It may no longer fly. If it does, every aircraft that flies it has Starlink.`
    );
    for (const html of [undated, dated]) {
      expect(text(html)).not.toMatch(FLAT_YES);
      expect(text(html)).not.toContain("100% of");
    }
    db.close();
  });

  test.each([DAILY, WEEKLY])("%s, seen lately, still gets its yes", async (fn) => {
    const db = fixture();
    const dated = await page(db, `/check-flight/${fn}/${DATE}`);
    expect(text(dated)).toContain(`Yes — every aircraft that flies ${fn} has Starlink`);
    const undated = await page(db, `/check-flight/${fn}`);
    expect(text(undated)).toContain(`Yes: ${fn} flies `);
    for (const html of [dated, undated]) expect(html).not.toContain("We haven't seen");
    db.close();
  });

  test("a number outside the all-Starlink blocks reads as it did", async () => {
    const db = fixture();
    for (const fn of ["AS1100", "AS100"]) {
      const html = await page(db, `/check-flight/${fn}/${DATE}`);
      expect(html).not.toContain(`We haven't seen ${fn} fly`);
    }
    db.close();
  });
});

test("the page's re-check in the browser says the same", async () => {
  const db = fixture();
  const app = createApp(db);
  const { text: html } = await bodyOf(app, `/check-flight/AS2588/${DATE}`, AS_HOST);
  const config = jsonIsland<{ unseen?: { lastSeen: number | null } }>(html, "check-flight-config");
  expect(config.unseen).toEqual({ lastSeen: null });
  const body: CheckFlightBody = await jsonOf(
    app,
    `/api/check-flight?flight_number=AS2588&date=${DATE}`,
    AS_HOST
  );
  const answer = renderFlightAnswer(body, {
    flightNumber: "AS2588",
    date: DATE,
    host: AS_HOST,
    nowSec: now,
    zoneFor: () => null,
    unseen: config.unseen,
  } as Parameters<typeof renderFlightAnswer>[1]);
  expect(answer.tone).toBe("unknown");
  expect(answer.firm).toBe(false);
  // All but the card's closing tag: the page's card ends with its share line.
  expect(html).toContain(answer.html.slice(0, -"</div>".length));
  db.close();
});

test("the public answers say what we have seen, with the same key for a program to read", async () => {
  const db = fixture();
  const app = createApp(db);
  const as = (fn: string, s: string) => s.replaceAll(fn, "FN");
  const answers = async (fn: string) => {
    const query = `flight_number=${fn}&date=${DATE}`;
    const read = async (path: string, host: string) => as(fn, (await bodyOf(app, path, host)).text);
    const tool = await mcpTool(app, AS_HOST, "check_flight", { flight_number: fn, date: DATE });
    return [
      await read(`/api/check-flight?${query}`, AS_HOST),
      await read(`/api/check-any-flight?${query}`, HUB_HOST),
      as(fn, tool.text).split("\n")[0],
    ];
  };
  for (const [fn, said, lastSeen] of [
    ["AS2588", "We haven't seen FN fly. If it's on your booking,", null],
    [STALE, `We haven't seen FN since ${monthDay(STALE_AT, now)}. It may no longer fly.`, STALE_AT],
  ] as const) {
    const [check, any, tool] = await answers(fn);
    for (const body of [JSON.parse(check), JSON.parse(any)]) {
      expect(body.hasStarlink).toBeNull();
      expect(body.message ?? body.reason).toStartWith(said);
      expect(body.last_seen).toBe(lastSeen && new Date(lastSeen * 1000).toISOString().slice(0, 10));
    }
    expect(tool).toContain(said);
    expect(check + any + tool).not.toMatch(/100%|Yes: every/);
  }
  for (const fn of [DAILY, WEEKLY]) {
    const [check, any, tool] = await answers(fn);
    for (const said of [check, any, tool]) {
      expect(said).toContain("Yes: every ");
      expect(said).not.toContain("last_seen");
    }
  }
  db.close();
});
