/**
 * "We don't have the Jan 4 schedule yet" is about every flight of the answer,
 * and the nonstops are listed first: it stands above them, on the page the
 * server draws and after a search from the form. So does the line of a plan
 * for no date, whether it lists nonstops, trips with a stop or both.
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
import { isRealIsoDate } from "../src/utils/board-date";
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
  `We have only part of the ${monthDay(date)} schedule so far. A flight with no plane assigned shows its usual time, so check that it flies that day before you book.`;
const ANY = /schedule (yet|so far)/;
const NO_DATE =
  "No date chosen, so these are usual times and odds, and a flight may not run every day. Add your date above for that day's flights.";
const UNREAD = "We couldn't read the date, so this answer is for flights around now.";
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
  // Tomorrow is in, on every flight; of the fifth day, the nonstop alone, and
  // of the fourth the first leg of both connections.
  addFlight(db, "N101UA", "UA210", "LAX", at(1, 15), { arrivalAirport: "SFO", lastUpdated: now });
  addFlight(db, "N102UA", "UA220", "SFO", at(1, 17.5), { arrivalAirport: "ORD", lastUpdated: now });
  addFlight(db, "N102UA", "UA230", "SFO", at(1, 22), { arrivalAirport: "IAD", lastUpdated: now });
  logged("UA600", "N201UA", at(5, 18), ["LAX", "ORD"], 4.2);
  addFlight(db, "N101UA", "UA210", "LAX", at(4, 15), { arrivalAirport: "SFO", lastUpdated: now });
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

  test("a day in part, one leg of a trip on it and the next not: said once, above both", async () => {
    for (const to of ["ORD", "IAD"]) {
      const text = await planner("LAX", to, day(4));
      expectAbove(text, IN_PART(day(4)), [CARD, "Starlink plane assigned", "Usually leaves"]);
      expect(text).not.toContain(NOT_YET(day(4)));
    }
    // The other leg alone, as a nonstop: none of its flights is on the day yet.
    expectAbove(await planner("SFO", "ORD", day(4)), NOT_YET(day(4)), ["UA220"]);
  });

  test("a day whose schedule is in, and no day at all: no note", async () => {
    for (const to of ["ORD", "IAD"]) {
      const text = await planner("LAX", to, day(1));
      expect(text).toContain(CARD);
      expect(text).toContain("Starlink plane assigned");
      expect(text).not.toContain("Usually leaves");
      expect(text).not.toMatch(ANY);
    }
    expect(await planner("LAX", "ORD", "")).not.toMatch(ANY);
  });

  test("a date left out of the answer has its own line, and only that", async () => {
    for (const to of ["ORD", "IAD"]) {
      const text = await planner("LAX", to, day(900));
      expect(text).toContain("The date is too far ahead");
      expect(text).not.toMatch(ANY);
      expect(text).not.toContain("No date chosen");
    }
  });

  test("no date: one line above nonstops, trips with a stop, or both", async () => {
    expectAbove(await planner("LAX", "ORD", ""), NO_DATE, ["Nonstop flights", "UA600", CARD]);
    const trips = await planner("LAX", "IAD", "");
    expect(trips).not.toContain("Nonstop flights");
    expectAbove(trips, NO_DATE, [CARD]);
    const nonstops = await planner("SFO", "ORD", "");
    expect(nonstops).not.toContain(CARD);
    expectAbove(nonstops, NO_DATE, ["Nonstop flights", "UA220"]);
    expectAbove(await planner("SEA", "PDX", "", AS), NO_DATE, ["AS340"]);
  });

  test("no date and nothing listed, one airport, or a date: no such line", async () => {
    const none = await planner("ORD", "LAX", "");
    expect(none).not.toContain("Nonstop flights");
    expect(none).not.toContain(CARD);
    expect(none).not.toContain("No date chosen");
    expect(await planner("LAX", "", "")).not.toContain("No date chosen");
    for (const to of ["ORD", "IAD"]) {
      for (const ahead of [1, 5, 9]) {
        const text = await planner("LAX", to, day(ahead));
        expect(text).toContain(CARD);
        expect(text).not.toContain("No date chosen");
      }
    }
  });
});

describe("the rule", () => {
  type Itins = Parameters<typeof scheduleNote>[0];
  /** A leg that usually has Starlink, unless it says otherwise. */
  const trip = (...legs: Array<Record<string, unknown>>) =>
    [{ legs: legs.map((l) => ({ probability: 0.8, ...l })) }] as unknown as Itins;
  const board = (date: string | null, ...flights: Array<Record<string, unknown>>) =>
    ({ date, flights }) as unknown as RouteFlightBoard;
  const bare = { assignment: null, established: true, probability: 0.8 };
  const plane = { ...bare, assignment: {} };
  // Midday in the western US, so that its day and the UTC one are the same.
  const noon = at(0, 20);
  const note = (itins: Itins, b: RouteFlightBoard | null, date: string, nowSec = noon) =>
    scheduleNote(itins, b, date, nowSec);

  test("every leg on the schedule, or known to be missing from it: we hold the day", () => {
    const date = day(2);
    for (const seen_on_date of [true, false]) {
      expect(note(trip({ date, seen_on_date }), null, date)).toBeNull();
      expect(
        note(trip({ date, seen_on_date }, { date, seen_on_date: true }), null, date)
      ).toBeNull();
    }
    expect(note(trip({ date }, { date }), null, date)).toBe(NOT_YET(date));
  });

  test("one leg that waits is enough, on any day, whichever trip it is in", () => {
    for (const ahead of [0, 1, 2, 3, 9]) {
      const date = day(ahead);
      const held = { date, seen_on_date: true };
      expect(note(trip(held, { date }), null, date)).toBe(IN_PART(date));
      expect(note([...trip(held, held), ...trip({ date }, held)], null, date)).toBe(IN_PART(date));
    }
  });

  test("a leg that seldom has Starlink, or has no known time, is no sign of a gap", () => {
    const date = day(2);
    const held = { date, seen_on_date: true };
    expect(note(trip(held, { date, probability: 0.1 }), null, date)).toBeNull();
    expect(note(trip(held, { probability: 0.8 }), null, date)).toBeNull();
  });

  test("a waiting leg of the next day names its own day", () => {
    const held = { date: day(2), seen_on_date: true };
    expect(note(trip(held, { date: day(3) }), null, day(2))).toBe(IN_PART(day(3)));
  });

  test("today's and tomorrow's schedule is in for some of the day's hours", () => {
    for (const near of [0, 1])
      expect(note(trip({ date: day(near) }), null, day(near))).toBe(IN_PART(day(near)));
  });

  test("nonstops alone, none with a plane, wait for a day beyond any schedule", () => {
    for (const near of [0, 1, 2]) expect(note([], board(day(near), bare), day(near))).toBeNull();
    expect(note([], board(day(3), bare), day(3))).toBe(NOT_YET(day(3)));
    // However seldom they have Starlink.
    expect(note([], board(day(3), { ...bare, probability: 0 }), day(3))).toBe(NOT_YET(day(3)));
  });

  test("a plane on one nonstop and none on another: in part, from the day after tomorrow", () => {
    const lowered = { ...bare, usual_probability: 0.9 };
    for (const known of [plane, lowered]) {
      for (const near of [0, 1])
        expect(note([], board(day(near), known, bare), day(near))).toBeNull();
      for (const far of [2, 3])
        expect(note([], board(day(far), known, bare), day(far))).toBe(IN_PART(day(far)));
      expect(note([], board(day(3), known), day(3))).toBeNull();
    }
    // Flights that wait for nothing: seldom with Starlink, no odds, seen once,
    // not on this weekday, no longer flying.
    for (const other of [
      { probability: 0.1 },
      { probability: null },
      { established: false },
      { operates_on_date: false },
      { not_seen_since: day(-5) },
    ])
      expect(note([], board(day(3), plane, { ...bare, ...other }), day(3))).toBeNull();
  });

  test("in the evening of the western US, tomorrow is still tomorrow", () => {
    // 02:00 UTC: there the day before, so day(1) is the day after tomorrow.
    const evening = at(0, 2);
    expect(note([], board(day(0), plane, bare), day(0), evening)).toBeNull();
    expect(note([], board(day(1), plane, bare), day(1), evening)).toBe(IN_PART(day(1)));
    expect(note(trip({ date: day(0) }), null, day(0), evening)).toBe(IN_PART(day(0)));
    expect(note(trip({ date: day(1) }), null, day(1), evening)).toBe(NOT_YET(day(1)));
  });

  test("a list for no day says so, whatever it lists; nothing listed has no note", () => {
    for (const b of [null, board(null)]) {
      expect(note([], b, "")).toBeNull();
      expect(note(trip({}), b, "")).toBe(NO_DATE);
    }
    for (const trips of [[], trip({})]) {
      expect(note(trips, board(null, bare), "")).toBe(NO_DATE);
    }
  });

  test("a searched day is never called no day, where neither the board nor a leg names it", () => {
    expect(note([], null, day(9))).toBeNull();
    expect(note([], board(day(9)), day(9))).toBeNull();
    expect(note(trip({}), null, day(9))).toBeNull();
  });
});

/** The browser's own search, against a stand-in for the few DOM calls it makes. */
describe("a search sent from the form", () => {
  /** `lost`: an address whose request fails. `link`: the page's own address,
   * searched on arrival where the server drew no answer; else the form is sent. */
  async function send(
    o: string,
    d: string,
    date: string,
    { lost, badInput = false, link }: { lost?: string; badInput?: boolean; link?: string } = {}
  ) {
    let submit: ((e: { preventDefault(): void }) => void) | undefined;
    let boxed = date;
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
      "route-form": { ...el("route-form"), dataset: link ? {} : { drawn: "" } },
      "route-results": el("route-results"),
      "route-flights": el("route-flights"),
      "airport-status": el("airport-status"),
      origin: el("origin", o),
      destination: el("destination", d),
      // As a browser keeps it: a value that is no date is dropped.
      "travel-date": Object.defineProperty(
        { ...el("travel-date", date), validity: { badInput } },
        "value",
        {
          get: () => boxed,
          set: (v: string) => {
            boxed = isRealIsoDate(v) ? v : "";
          },
        }
      ),
    };
    const g = globalThis as Record<string, unknown>;
    const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
    g.document = { getElementById: (id: string) => els[id] ?? null };
    g.window = {
      location: { search: link ?? "" },
      innerHeight: 844,
      matchMedia: () => ({ matches: false }),
    };
    let address = "";
    g.history = {
      replaceState: (_state: unknown, _title: string, to: string) => {
        address = to;
      },
    };
    g.fetch = async (url: string) => {
      if (lost && url.startsWith(lost)) throw new TypeError("Failed to fetch");
      return app.dispatch(req(url, UA));
    };
    try {
      wireRoutePlanner();
      if (!link) submit?.({ preventDefault() {} });
      for (let i = 0; i < 200 && !els["airport-status"].textContent; i++) await Bun.sleep(10);
    } finally {
      Object.assign(g, before);
    }
    return {
      board: readableText(els["route-flights"].innerHTML),
      plan: readableText(els["route-results"].innerHTML),
      said: els["airport-status"].textContent,
      address,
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
    const trips = await send("LAX", "IAD", day(4));
    expect(trips.board).toBe(dateNoteHtml(IN_PART(day(4))));
    expect(trips.plan).toContain("Starlink plane assigned");
    expect(trips.plan).toContain("Usually leaves");
    expect(trips.said).toStartWith(IN_PART(day(4)));
    const near = await send("LAX", "ORD", day(1));
    expect(near.plan).toContain(CARD);
    expect(`${near.board} ${near.plan} ${near.said}`).not.toMatch(ANY);
  });

  test("no date: the server's line, once, above the first trip or nonstop", async () => {
    const trips = await send("LAX", "IAD", "");
    expect(trips.board).toBe(dateNoteHtml(NO_DATE).replace("&#39;", "'"));
    expect(trips.plan).toContain(CARD);
    expect(trips.plan).not.toContain("No date chosen");
    expect(trips.said).toBe(`${NO_DATE} Flights from LAX to IAD are listed below the form.`);

    const both = await send("LAX", "ORD", "");
    expectAbove(both.board, NO_DATE, ["Nonstop flights", "UA600"]);
    expect(both.plan).toContain(CARD);
    expect(both.plan).not.toContain("No date chosen");

    const none = await send("ORD", "LAX", "");
    expect(`${none.board} ${none.plan} ${none.said}`).not.toContain("No date chosen");
  });

  test("the list of nonstops lost: the line stands on the trips alone, and only without a date", async () => {
    const board = "/api/route-flights";
    const undated = await send("LAX", "IAD", "", { lost: board });
    expect(undated.plan).toContain(CARD);
    expect(undated.board).toContain("We couldn't get the list of nonstops");
    expectAbove(undated.board, NO_DATE, []);
    const dated = await send("LAX", "IAD", day(1), { lost: board });
    expect(dated.plan).toContain(CARD);
    expect(dated.board).toContain("We couldn't get the list of nonstops");
    expect(`${dated.board} ${dated.said}`).not.toContain("No date chosen");
  });

  test("a date that can't be read is said to be unread, never not chosen", async () => {
    const half = await send("LAX", "ORD", "", { badInput: true });
    expectAbove(half.board, UNREAD, ["Nonstop flights", "UA600"]);
    expect(half.said).toStartWith(UNREAD);
    const trips = await send("LAX", "IAD", "", {
      link: "?origin=LAX&destination=IAD&date=2027-02-30",
    });
    expect(trips.board).toBe(dateNoteHtml(UNREAD).replace("&#39;", "'"));
    expect(trips.plan).toContain(CARD);
    for (const a of [half, trips]) {
      expect(`${a.board} ${a.plan} ${a.said}`).not.toContain("No date chosen");
      expect(a.address).not.toContain("date=");
    }
  });

  test("a link with no date, and one with a date that is used, keep their own words", async () => {
    const none = await send("LAX", "IAD", "", { link: "?origin=LAX&destination=IAD" });
    expect(none.board).toBe(dateNoteHtml(NO_DATE).replace("&#39;", "'"));
    const dated = await send("LAX", "IAD", "", {
      link: `?origin=LAX&destination=IAD&date=${day(4)}`,
    });
    expect(dated.board).toBe(dateNoteHtml(IN_PART(day(4))));
    expect(dated.address).toContain(`date=${day(4)}`);
  });
});
