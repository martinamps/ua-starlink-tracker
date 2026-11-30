/**
 * A flown flight reads final the day after, wherever a traveller looks: the
 * calendar feed turns final once every logged departure has left (not two
 * UTC dates on), and the past-date page names every leg the dated page
 * names, the ones we hold no aircraft for included.
 *
 * Seeded on fresh databases: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  }
): void {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    r.fn,
    r.date,
    r.dep,
    r.arr,
    r.tail,
    r.starlink,
    r.departure,
    r.departure + 2 * HOUR,
    r.departure - 20 * HOUR,
    Math.min(r.departure - HOUR, now)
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
  const yesterday = isoDay(now - DAY);

  test("is final once every logged departure has left", async () => {
    const db = makeFreshDb();
    log(db, {
      fn: "UA1561",
      date: yesterday,
      dep: "DEN",
      arr: "SFO",
      tail: "N14553",
      starlink: 1,
      departure: at(yesterday, 2),
    });
    log(db, {
      fn: "UA1561",
      date: yesterday,
      dep: "SFO",
      arr: "SAN",
      tail: "N78285",
      starlink: 1,
      departure: at(yesterday, 5),
    });
    const { status, text } = await bodyOf(createApp(db), `/cal/UA1561/${yesterday}.ics`, UA);
    expect(status).toBe(200);
    const summary = summaryOf(text);
    expect(summary).toMatch(/^Flown: UA1561/);
    expect(summary).toContain("N14553");
    expect(text).not.toMatch(/chance of Starlink|Current aircraft not confirmed/);
  });

  test("stays live while a departure of that date is still to leave", async () => {
    const db = makeFreshDb();
    // A late-evening departure in the Americas leaves after 00:00Z.
    log(db, {
      fn: "UA1561",
      date: yesterday,
      dep: "DEN",
      arr: "SFO",
      tail: "N14553",
      starlink: 1,
      departure: now + 2 * HOUR,
    });
    const { status, text } = await bodyOf(createApp(db), `/cal/UA1561/${yesterday}.ics`, UA);
    expect(status).toBe(200);
    expect(summaryOf(text)).not.toMatch(/^(Flown|Date passed)/);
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
