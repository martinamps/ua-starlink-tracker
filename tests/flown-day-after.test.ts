/**
 * A flown flight reads final the day after, wherever a traveller looks: the
 * calendar feed turns final once every logged leg is over and the date has
 * ended at each airport they touch (not two UTC dates on), and the past-date
 * page names every leg the dated page names, the ones we hold no aircraft for
 * included.
 *
 * Seeded on fresh databases: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { isoDay } from "./fixtures/flown-flights";
import { bodyOf, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const at = (day: string, hourUtc: number) =>
  Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + hourUtc * HOUR;

function log(
  db: Database,
  r: {
    fn: string;
    date: string;
    dep: string;
    arr: string;
    tail: string;
    starlink: 1 | 0 | null;
    departure: number;
    arrival?: number;
    /** When the row was last refreshed; an hour before departure unless given. */
    seen?: number;
    /** When a read of the feed says it really left; not known unless given. */
    left?: number;
  }
): void {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen, departed_at)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.fn,
    r.date,
    r.dep,
    r.arr,
    r.tail,
    r.starlink,
    r.departure,
    r.arrival ?? r.departure + 2 * HOUR,
    r.departure - 20 * HOUR,
    // Never the real clock: the feed holds last_seen against the departure, so
    // a stamp that moved with the hour the suite ran made a flown leg read
    // "not confirmed" for the first ninety minutes of each UTC day.
    r.seen ?? r.departure - HOUR,
    r.left ?? null
  );
}

const summaryOf = (ics: string) =>
  ics
    .replace(/\r\n /g, "")
    .split("\r\n")
    .find((l) => l.startsWith("SUMMARY"))
    ?.replace(/^[^:]*:/, "") ?? "";

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

describe("the calendar feed the day after", () => {
  // The clock is pinned inside the UTC day after `date`, so each case sits at
  // a known hour against the airports' local midnights whenever the suite runs.
  const date = isoDay(now - DAY);
  const next = isoDay(now);
  const clock = (hourUtc: number) => setSystemTime(new Date(at(next, hourUtc) * 1000));
  afterEach(() => setSystemTime());

  async function feedSummary(db: Database, fn: string): Promise<string> {
    const { status, text } = await bodyOf(createApp(db), `/cal/${fn}/${date}.ics`, UA);
    expect(status).toBe(200);
    return summaryOf(text);
  }
  const FINAL = /^(Flown|Date passed)/;

  test("is final once the flight is over and its date has ended locally", async () => {
    clock(9); // 01:00 PST: the date is over at DEN, SFO and SAN.
    const db = makeFreshDb();
    log(db, {
      fn: "UA1561",
      date,
      dep: "DEN",
      arr: "SFO",
      tail: "N14553",
      starlink: 1,
      departure: at(date, 15),
      left: at(date, 15.2),
    });
    log(db, {
      fn: "UA1561",
      date,
      dep: "SFO",
      arr: "SAN",
      tail: "N78285",
      starlink: 1,
      departure: at(date, 18),
      left: at(date, 18.1),
    });
    const { status, text } = await bodyOf(createApp(db), `/cal/UA1561/${date}.ics`, UA);
    expect(status).toBe(200);
    const summary = summaryOf(text);
    expect(summary).toMatch(/^Flown: UA1561/);
    expect(summary).toContain("N14553");
    expect(text).not.toMatch(/chance of Starlink|Current aircraft not confirmed/);
  });

  test("stays live while a departure of that date is still to leave", async () => {
    clock(1);
    const db = makeFreshDb();
    // A late-evening departure in the Americas leaves after 00:00Z.
    log(db, {
      fn: "UA1562",
      date,
      dep: "DEN",
      arr: "SFO",
      tail: "N14553",
      starlink: 1,
      departure: at(next, 3),
      seen: at(next, 0.5),
    });
    expect(await feedSummary(db, "UA1562")).not.toMatch(FINAL);
  });

  test("stays live for a delayed flight until the date ends at its airports", async () => {
    // Scheduled 18:00 EST, so the logged time has passed; the plane may still
    // be at the gate and swap.
    const db = makeFreshDb();
    log(db, {
      fn: "UA1563",
      date,
      dep: "EWR",
      arr: "ORD",
      tail: "N11111",
      starlink: 1,
      departure: at(date, 23),
      left: at(next, 1.5),
    });
    clock(2); // 21:00 EST
    expect(await feedSummary(db, "UA1563")).not.toMatch(FINAL);
    clock(7); // past midnight at EWR and ORD
    expect(await feedSummary(db, "UA1563")).toMatch(/^Flown: UA1563/);
  });

  test("stays live while a later leg we hold no plane for can still fly", async () => {
    // EWR→FLL and FLL→IAH logged; IAH→DFW leaves IAH later that evening.
    const db = makeFreshDb();
    log(db, {
      fn: "UA1338",
      date,
      dep: "EWR",
      arr: "FLL",
      tail: "N39461",
      starlink: 1,
      departure: at(date, 19),
      left: at(date, 19),
    });
    log(db, {
      fn: "UA1338",
      date,
      dep: "FLL",
      arr: "IAH",
      tail: "N39461",
      starlink: 1,
      departure: at(next, 0),
      left: at(next, 0),
    });
    clock(3); // both logged legs are in; 21:00 CST at IAH
    expect(await feedSummary(db, "UA1338")).not.toMatch(FINAL);
    clock(7); // the date is over at IAH too
    expect(await feedSummary(db, "UA1338")).toMatch(/^Flown: UA1338/);
  });

  test("stays live through an overnight leg until it lands", async () => {
    // A red-eye leaving SFO at 23:30 PST on the date, landing at EWR next morning.
    const db = makeFreshDb();
    log(db, {
      fn: "UA1564",
      date,
      dep: "SFO",
      arr: "EWR",
      tail: "N22222",
      starlink: 1,
      departure: at(next, 7.5),
      arrival: at(next, 13),
      left: at(next, 7.6),
    });
    clock(7.75); // departed, 23:45 PST: SFO is still on the date
    expect(await feedSummary(db, "UA1564")).not.toMatch(FINAL);
    clock(9); // the date is over at SFO, the plane is still in the air
    expect(await feedSummary(db, "UA1564")).not.toMatch(FINAL);
    clock(14);
    expect(await feedSummary(db, "UA1564")).toMatch(/^Flown: UA1564/);
  });
});

describe("the past-date page names every leg the day had", () => {
  const date = isoDay(now - 3 * DAY);
  const earlier = isoDay(now - 5 * DAY);
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    const db = makeFreshDb();
    db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
      new Date((now - HOUR) * 1000).toISOString()
    );
    // On an earlier date the number was held on three legs together.
    for (const [dep, arr, hour] of [
      ["LAS", "SFO", 14],
      ["SFO", "SNA", 16],
      ["SNA", "IAH", 18],
    ] as const) {
      log(db, {
        fn: "UA643",
        date: earlier,
        dep,
        arr,
        tail: "N76515",
        starlink: 1,
        departure: at(earlier, hour),
      });
    }
    // On the date asked about, only the last leg has a row.
    log(db, {
      fn: "UA643",
      date,
      dep: "SNA",
      arr: "IAH",
      tail: "N76515",
      starlink: 1,
      departure: at(date, 18),
    });

    // Two of three legs held on the date: the third is named beside them.
    for (const [d, legs] of [
      [
        earlier,
        [
          ["EWR", "FLL", 14],
          ["FLL", "IAH", 17],
          ["IAH", "DFW", 21],
        ],
      ],
      [
        date,
        [
          ["EWR", "FLL", 14],
          ["FLL", "IAH", 17],
        ],
      ],
    ] as const) {
      for (const [dep, arr, hour] of legs) {
        log(db, {
          fn: "UA1338",
          date: d,
          dep,
          arr,
          tail: "N39461",
          starlink: 1,
          departure: at(d, hour),
        });
      }
    }
    app = createApp(db);
  });

  async function answer(path: string): Promise<string> {
    const html = await (await app.dispatch(req(path, UA))).text();
    const section = html.match(/<section id="flown-answer"[\s\S]*?<\/section>/)?.[0] ?? "";
    return readableText(section.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
  }

  test("a one-leg record names its route and the legs we hold no aircraft for", async () => {
    const text = await answer(`/check-flight/UA643/${date}`);
    expect(text).toMatch(/UA643 SNA → IAH on /);
    expect(text).toContain("may also have flown LAS → SFO and SFO → SNA that day");
    expect(text).toContain("We hold no aircraft for those legs");
  });

  test("a multi-leg record no longer says it shows every leg", async () => {
    const text = await answer(`/check-flight/UA1338/${date}`);
    expect(text).toContain("may also have flown IAH → DFW that day");
    expect(text).not.toContain("Each is shown with its own aircraft");
  });

  test("a page asked about one leg names only that leg", async () => {
    const text = await answer(`/check-flight/UA643/${date}?origin=SNA&destination=IAH`);
    expect(text).not.toContain("may also have flown");
  });
});
