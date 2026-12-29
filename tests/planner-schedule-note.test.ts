/**
 * "We don't have the Jan 4 schedule yet" is about every flight of the answer,
 * and the nonstops are listed first: it stands above them, on the page the
 * server draws and after a search from the form.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import type { RouteFlightBoard } from "../src/api/route-flights";
import { dateNoteHtml, scheduleNote, wireRoutePlanner } from "../src/client/route-planner";
import { monthDay } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const at = (day: number, hourUtc: number) =>
  (Math.floor(now / DAY_SEC) + day) * DAY_SEC + hourUtc * 3600;
const day = (ahead: number) => isoDateDaysAgo(-ahead, now);

const NOT_YET = (date: string) =>
  `We don't have the ${monthDay(date)} schedule yet. Times and odds are what each flight usually has, so check that it flies that day before you book.`;
const IN_PART = (date: string) =>
  `We have only part of the ${monthDay(date)} schedule so far. A flight listed with no plane has its usual time and odds, so check that it flies that day before you book.`;
const ANY = /schedule (yet|so far)/;
/** Where the first connection is drawn. */
const CARD = 'class="itin-card';

let db: Database;
let app: ReturnType<typeof createApp>;

function logged(fn: string, tail: string, dep: number, pair: [string, string], hours: number) {
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + hours * 3600,
    now,
    now
  );
}

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const t of ["N101UA", "N102UA"]) {
    addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
    addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX" });
  }
  addFleet(db, "N201UA", "negative", {
    aircraftType: "Boeing 757-224",
    verifiedWifi: "Viasat",
    verifiedAt: now - DAY_SEC,
  });
  // LAX-ORD: a nonstop without Starlink, and a connection via SFO with it.
  // LAX-IAD: the connection alone. SFO-ORD: the nonstop alone.
  for (let d = -7; d <= -1; d++) {
    logged("UA600", "N201UA", at(d, 18), ["LAX", "ORD"], 4.2);
    logged("UA210", "N101UA", at(d, 15), ["LAX", "SFO"], 1.2);
    logged("UA220", "N102UA", at(d, 17.5), ["SFO", "ORD"], 4);
    logged("UA230", "N102UA", at(d, 18), ["SFO", "IAD"], 5);
  }
  for (const [fn, o, d, hours] of [
    ["UA600", "LAX", "ORD", 4.2],
    ["UA210", "LAX", "SFO", 1.2],
    ["UA220", "SFO", "ORD", 4],
    ["UA230", "SFO", "IAD", 5],
  ] as const) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, 20)`
    ).run(fn, o, d, Math.round(hours * 3600), now - 30 * DAY_SEC, now);
  }
  // Tomorrow is in, on every flight; of the day in part, the nonstop alone.
  addFlight(db, "N101UA", "UA210", "LAX", at(1, 15), { arrivalAirport: "SFO", lastUpdated: now });
  addFlight(db, "N102UA", "UA220", "SFO", at(1, 17.5), { arrivalAirport: "ORD", lastUpdated: now });
  logged("UA600", "N201UA", at(5, 18), ["LAX", "ORD"], 4.2);
  addFlight(db, "N5AS", "AS340", "SEA", now + 8 * 3600, {
    arrivalAirport: "PDX",
    airline: "AS",
    lastUpdated: now,
  });
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const planner = async (o: string, d: string, date: string, host: string = UA) => {
  const { status, text } = await bodyOf(
    app,
    `/route-planner?origin=${o}&destination=${d}&date=${date}`,
    host
  );
  expect(status).toBe(200);
  return readableText(text);
};

/** The note, once, before everything it speaks of. */
function expectAbove(text: string, note: string, below: string[]) {
  expect(text.split(note)).toHaveLength(2);
  for (const b of below) {
    expect(text, b).toContain(b);
    expect(text.indexOf(note), b).toBeLessThan(text.indexOf(b));
  }
}

describe("the page the server draws", () => {
  test("a day we have no schedule for: above the nonstops and the connections", async () => {
    const text = await planner("LAX", "ORD", day(9));
    expectAbove(text, NOT_YET(day(9)), ["Nonstop flights", "UA600", CARD]);
  });

  test("a route with no nonstop: above the connections", async () => {
    const text = await planner("LAX", "IAD", day(9));
    expect(text).not.toContain("Nonstop flights");
    expectAbove(text, NOT_YET(day(9)), [CARD]);
  });

  test("a route with nonstops alone, on either planner", async () => {
    expectAbove(await planner("SFO", "ORD", day(9)), NOT_YET(day(9)), ["Nonstop flights", "UA220"]);
    expectAbove(await planner("SEA", "PDX", day(9), AS), NOT_YET(day(9)), ["AS340"]);
  });

  test("a day in part, a nonstop's plane named and no connection's: it says which is which", async () => {
    const text = await planner("LAX", "ORD", day(5));
    expect(text).toContain("N201UA");
    expectAbove(text, IN_PART(day(5)), ["Nonstop flights", CARD]);
    expect(text).not.toContain(NOT_YET(day(5)));
  });

  test("a day whose schedule is in, and no day at all: no note", async () => {
    const text = await planner("LAX", "ORD", day(1));
    expect(text).toContain(CARD);
    expect(text).not.toMatch(ANY);
    expect(await planner("LAX", "ORD", "")).not.toMatch(ANY);
  });

  test("a date left out of the answer has its own line, and only that", async () => {
    const text = await planner("LAX", "ORD", day(900));
    expect(text).toContain("The date is too far ahead");
    expect(text).not.toMatch(ANY);
  });
});

describe("the rule", () => {
  type Itins = Parameters<typeof scheduleNote>[0];
  const trip = (...legs: Array<Record<string, unknown>>) => [{ legs }] as unknown as Itins;
  const board = (date: string | null, ...flights: Array<Record<string, unknown>>) =>
    ({ date, flights }) as unknown as RouteFlightBoard;
  const bare = { assignment: null };

  test("a leg on the schedule, or known to be missing from it, means that we hold the day", () => {
    const date = day(2);
    for (const seen_on_date of [true, false]) {
      expect(scheduleNote(trip({ date }, { date, seen_on_date }), null, now)).toBeNull();
    }
    expect(scheduleNote(trip({ date }, { date }), null, now)).toBe(NOT_YET(date));
  });

  test("today's and tomorrow's schedule is in for some of the day's hours", () => {
    for (const near of [0, 1])
      expect(scheduleNote(trip({ date: day(near) }), null, now)).toBe(IN_PART(day(near)));
  });

  test("nonstops alone wait for a day beyond any schedule, and a plane on one is part of it", () => {
    for (const near of [0, 1, 2]) expect(scheduleNote([], board(day(near), bare), now)).toBeNull();
    expect(scheduleNote([], board(day(3), bare), now)).toBe(NOT_YET(day(3)));
    expect(scheduleNote([], board(day(3), bare, { assignment: {} }), now)).toBeNull();
    expect(scheduleNote([], board(day(3), { ...bare, usual_probability: 0.9 }), now)).toBeNull();
  });

  test("a list for no day says so; nothing listed has no note", () => {
    expect(scheduleNote([], null, now)).toBeNull();
    expect(scheduleNote([], board(day(9)), now)).toBeNull();
    expect(scheduleNote(trip({}), board(null), now)).toBeNull();
    expect(scheduleNote(trip({}), null, now)).toBeNull();
    for (const trips of [[], trip({})]) {
      expect(scheduleNote(trips, board(null, bare), now)).toStartWith("No date chosen, ");
    }
  });
});

/** The browser's own search, against a stand-in for the few DOM calls it makes. */
describe("a search sent from the form", () => {
  async function send(o: string, d: string, date: string) {
    let submit: ((e: { preventDefault(): void }) => void) | undefined;
    const el = (id: string, value = "") => ({
      id,
      dataset: {} as Record<string, string>,
      value,
      defaultValue: value,
      innerHTML: "",
      textContent: "",
      childElementCount: 0,
      addEventListener(kind: string, fn: typeof submit) {
        if (kind === "submit") submit = fn;
      },
      focus() {},
      getBoundingClientRect: () => ({ top: 0 }),
      scrollIntoView() {},
    });
    const els: Record<string, ReturnType<typeof el>> = {
      "route-form": { ...el("route-form"), dataset: { drawn: "" } },
      "route-results": el("route-results"),
      "route-flights": el("route-flights"),
      "airport-status": el("airport-status"),
      origin: el("origin", o),
      destination: el("destination", d),
      "travel-date": el("travel-date", date),
    };
    const g = globalThis as Record<string, unknown>;
    const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
    g.document = { getElementById: (id: string) => els[id] ?? null };
    g.window = {
      location: { search: "" },
      innerHeight: 844,
      matchMedia: () => ({ matches: false }),
    };
    g.history = { replaceState() {} };
    g.fetch = async (url: string) => app.dispatch(req(url, UA));
    try {
      wireRoutePlanner();
      submit?.({ preventDefault() {} });
      for (let i = 0; i < 200 && !els["airport-status"].textContent; i++) await Bun.sleep(10);
    } finally {
      Object.assign(g, before);
    }
    return {
      board: readableText(els["route-flights"].innerHTML),
      plan: readableText(els["route-results"].innerHTML),
      said: els["airport-status"].textContent,
    };
  }

  test("draws the note where the server does, and a screen reader hears it first", async () => {
    const far = await send("LAX", "ORD", day(9));
    expectAbove(far.board, NOT_YET(day(9)), ["Nonstop flights", "UA600"]);
    expect(far.plan).toContain(CARD);
    expect(far.plan).not.toMatch(ANY);
    expect(far.said).toStartWith(NOT_YET(day(9)));

    const connections = await send("LAX", "IAD", day(9));
    expect(connections.board).toBe(dateNoteHtml(NOT_YET(day(9))).replace("&#39;", "'"));
    expect(connections.plan).toContain(CARD);
    expect(connections.plan).not.toMatch(ANY);
  });

  test("a day in part, and one that is in", async () => {
    expectAbove((await send("LAX", "ORD", day(5))).board, IN_PART(day(5)), ["Nonstop flights"]);
    const near = await send("LAX", "ORD", day(1));
    expect(near.plan).toContain(CARD);
    expect(`${near.board} ${near.plan} ${near.said}`).not.toMatch(ANY);
  });
});
