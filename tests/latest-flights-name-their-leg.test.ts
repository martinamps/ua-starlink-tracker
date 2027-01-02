/**
 * Which flight a count of past departures is of, on a number that covers more
 * than one. UA837's page read "7 of the last 8 UA837 departures": all eight
 * were Tokyo to Kaohsiung on a 737, and a traveller from San Francisco, on a
 * 777 without Starlink, could take them as theirs. The route cache held only the
 * second flight, and the log both.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, readableText, req, sectionOf } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const today = Math.floor(now / DAY_SEC) * DAY_SEC;
const ON = "N111UA";
const OFF = "N222UA";

let db: Database;
let app: ReturnType<typeof createApp>;

type Pair = [from: string, to: string];

/** Departed at `hourZ` on each of the days `ago`, on `tail`. */
function fly(
  fn: string,
  [from, to]: Pair,
  hourZ: number,
  ago: number[],
  tail: string,
  airline = "UA"
) {
  for (const d of ago) {
    const dep = today - d * DAY_SEC + hourZ * 3600;
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      airline,
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      tail,
      dep,
      dep + 5 * 3600,
      dep - DAY_SEC,
      dep
    );
  }
}

/** On the route cache, which feeds "Routes … flies"; last seen `daysAgo`. */
function route(fn: string, [from, to]: Pair, daysAgo = 0, times = 20) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 18000, ?, ?, ?)`
  ).run(fn, from, to, now - 90 * DAY_SEC, now - 3600 - daysAgo * DAY_SEC, times);
}

/** Checks of the number's planes, which name no flight of it. */
function check(fn: string, tail: string, on: 0 | 1, [source, airline] = ["united", "UA"]) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number,
        error, tail_confirmed, airline)
     VALUES (?, ?, ?, ?, ?, 'E175', ?, NULL, 1, ?)`
  ).run(tail, source, now - 3 * DAY_SEC, on, on ? "Starlink" : "None", fn, airline);
}

const page = async (path: string, host = UA) =>
  readableText(
    await (
      await app.dispatch(
        req(`/check-flight/${path}`, host, {
          headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" },
        })
      )
    ).text()
  ).replace(/<!-- -->/g, "");

/** The list's sentences, and each row's day, flight and word. */
async function latest(path: string) {
  const list = sectionOf(await page(path), `Latest ${path.match(/^UA\d+/)?.[0]} flights`);
  const text = (html: string) => html.replace(/<[^>]+>/g, "").trim();
  return {
    count: text(list.match(/<p [^>]*>(.*?)<\/p>/s)?.[1] ?? ""),
    rows: [...list.matchAll(/<li .*?<\/li>/gs)].map(([li]) => ({
      leg: li.match(/ · ([A-Z]{3} → [A-Z]{3})</)?.[1] ?? null,
      day: text(li.match(/text-primary">([^<]*)/)?.[1] ?? ""),
      on: text(li).endsWith("Starlink") && !text(li).endsWith("No Starlink"),
    })),
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const FAR = isoDateDaysAgo(-20, now);

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, ON, "Starlink", { aircraft: "Boeing 737 MAX 8" });
  addFleet(db, ON, "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY_SEC,
    aircraftType: "Boeing 737 MAX 8",
  });
  addFleet(db, OFF, "negative", { aircraftType: "Boeing 777-222" });

  // UA710: UA837's case. Both flights logged, the route cache lacks the first,
  // which was last seen before the second's latest eight.
  fly("UA710", ["SFO", "NRT"], 18, [10, 11, 12], OFF);
  fly("UA710", ["NRT", "KHH"], 1, range(1, 10), ON);
  route("UA710", ["NRT", "KHH"]);
  check("UA710", ON, 1);
  check("UA710", OFF, 0);
  // UA711: the same number, but no departure of its first flight is on record.
  fly("UA711", ["NRT", "KHH"], 1, range(1, 10), ON);
  route("UA711", ["SFO", "NRT"]);
  route("UA711", ["NRT", "KHH"]);
  // UA719: each plane logged for its first flight was taken off it again.
  fly("UA719", ["SFO", "NRT"], 18, [2, 3, 4], OFF);
  db.run(
    "UPDATE flight_assignment_log SET withdrawn_at = first_seen WHERE flight_number = 'UA719'"
  );
  fly("UA719", ["NRT", "KHH"], 1, range(1, 10), ON);
  route("UA719", ["NRT", "KHH"]);
  // UA712: both on record each day, and on the route cache; UA713 the same
  // two airports, out and back.
  for (const [fn, out, back] of [
    ["UA712", ["SFO", "ORD"], ["ORD", "IAD"]],
    ["UA713", ["SFO", "DEN"], ["DEN", "SFO"]],
  ] as Array<[string, Pair, Pair]>) {
    fly(fn, out, 14, range(1, 9), OFF);
    fly(fn, back, 20, range(1, 9), ON);
    route(fn, out);
    route(fn, back);
  }
  // UA714: over the date line and back over it. It leaves Tokyo at 08:00Z, that
  // day there, and Honolulu at 22:00Z the same day; Guam at 20:00Z is a day ahead.
  fly("UA714", ["GUM", "NRT"], 20, range(2, 9), ON);
  fly("UA714", ["NRT", "HNL"], 8, range(1, 8), OFF);
  route("UA714", ["NRT", "HNL"]);
  // UA715: one flight, and a route it left two months ago. UA716: one flight,
  // diverted once this week.
  for (const fn of ["UA715", "UA716"]) {
    fly(fn, ["SFO", "ORD"], 14, [1, 2, 3], ON);
    fly(fn, ["SFO", "ORD"], 14, range(4, 10), OFF);
    route(fn, ["SFO", "ORD"]);
    check(fn, ON, 1);
  }
  route("UA715", ["DEN", "IAH"], 60);
  route("UA716", ["SFO", "MDW"], 2, 1);
  // UA717: it moved to a new route, which we hold no departure of yet.
  fly("UA717", ["SFO", "ORD"], 14, range(1, 10), ON);
  route("UA717", ["SFO", "ORD"]);
  route("UA717", ["SFO", "BOS"]);

  // UA718: two flights, and once this month a route that is neither.
  fly("UA718", ["SFO", "ORD"], 14, range(1, 3), OFF);
  fly("UA718", ["ORD", "IAD"], 20, range(1, 3), ON);
  fly("UA718", ["IAH", "MSY"], 14, [12], ON);
  for (const leg of [
    ["SFO", "ORD"],
    ["ORD", "IAD"],
    ["IAH", "MSY"],
  ] as Pair[])
    route("UA718", leg);

  // Alaska's page counts sightings of the plane: AS2720 out and back, AS2721 one way.
  addPlane(db, "N620QX", "Starlink", { airline: "AS", aircraft: "E175" });
  addFleet(db, "N620QX", "confirmed", { airline: "AS", aircraftType: "E175" });
  for (const fn of ["AS2720", "AS2721"]) {
    fly(fn, ["SEA", "BOI"], 14, range(1, 6), "N620QX", "AS");
    route(fn, ["SEA", "BOI"]);
    check(fn, "N620QX", 1, ["alaska", "AS"]);
  }
  fly("AS2720", ["BOI", "SEA"], 20, range(1, 6), "N620QX", "AS");
  route("AS2720", ["BOI", "SEA"]);
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const all = (leg: string, n: number, k = n) =>
  `${k} of the last ${n} ${leg} departures we saw were on a plane that has Starlink now.`;

describe("a number that covers several flights says which one a count is of", () => {
  for (const path of ["UA710", `UA710/${FAR}`]) {
    test(`${path}: a flight the route cache lacks is counted on its own`, async () => {
      const { count, rows } = await latest(path);
      expect(count).toBe(
        `The last UA710 SFO → NRT departure we saw was on a plane that doesn't have Starlink now. ${all("UA710 NRT → KHH", 7)}`
      );
      expect(rows).toHaveLength(8);
      expect(rows.map((r) => r.leg)).toEqual([...Array(7).fill("NRT → KHH"), "SFO → NRT"]);
      expect(rows.map((r) => r.on)).toEqual([...Array(7).fill(true), false]);
    });
  }

  test("asked for one of them, the count is that flight's, by name", async () => {
    const first = await latest("UA710?origin=SFO&destination=NRT");
    expect(first.count).toStartWith("0 of the last 3 UA710 SFO → NRT departures we saw were");
    expect(first.rows.map((r) => r.leg)).toEqual(Array(3).fill("SFO → NRT"));
    const second = await latest(`UA710/${FAR}?origin=NRT&destination=KHH`);
    expect(second.count).toStartWith(all("UA710 NRT → KHH", 8));
    expect(second.count).not.toContain("SFO");
  });

  for (const path of ["UA711", `UA711/${FAR}`, "UA719"]) {
    const fn = path.slice(0, 5);
    test(`${path}: a flight we hold no departure of is named as missing`, async () => {
      const { count, rows } = await latest(path);
      expect(count).toStartWith(
        `${all(`${fn} NRT → KHH`, 8)} This list has no SFO → NRT departures.`
      );
      expect(new Set(rows.map((r) => r.leg))).toEqual(new Set(["NRT → KHH"]));
    });
  }

  test("asked for the other flight, the missing one isn't brought up", async () => {
    const { count } = await latest("UA711?origin=NRT&destination=KHH");
    expect(count).toStartWith(all("UA711 NRT → KHH", 8));
    expect(count).not.toContain("This list");
  });

  test("both on record: each count stands with its flight, in flying order", async () => {
    expect((await latest("UA712")).count).toBe(
      `${all("UA712 SFO → ORD", 4, 0)} ${all("UA712 ORD → IAD", 4)}`
    );
  });

  test("a route flown once is a row, and no flight with a count of its own", async () => {
    const { count, rows } = await latest("UA718");
    expect(count).toBe(`${all("UA718 SFO → ORD", 3, 0)} ${all("UA718 ORD → IAD", 3)}`);
    expect(rows.at(-1)?.leg).toBe("IAH → MSY");
  });

  test("two airports flown both ways are two flights", async () => {
    const { count, rows } = await latest("UA713");
    expect(count).toBe(`${all("UA713 SFO → DEN", 4, 0)} ${all("UA713 DEN → SFO", 4)}`);
    for (const r of rows) expect(r.on).toBe(r.leg === "DEN → SFO");
  });

  test("over the date line, each row's day is its own airport's", async () => {
    const { count, rows } = await latest("UA714");
    expect(count).toContain("4 of the last 4 UA714 GUM → NRT departures we saw were");
    expect(count).toContain("0 of the last 4 UA714 NRT → HNL departures we saw were");
    const day = (ago: number) =>
      new Date((today - ago * DAY_SEC) * 1000).toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      });
    // Left Guam at 20:00Z two days ago, which was already yesterday there: the
    // day of the flight that left Tokyo yesterday at 08:00Z.
    expect(rows.slice(0, 2)).toEqual([
      { leg: "NRT → HNL", day: expect.stringContaining(day(1)), on: false },
      { leg: "GUM → NRT", day: expect.stringContaining(day(1)), on: true },
    ]);
  });

  test("a new route we hold no departure of leaves the count to the old one", async () => {
    expect((await latest("UA717")).count).toStartWith(
      `${all("UA717 SFO → ORD", 8)} This list has no SFO → BOS departures.`
    );
  });
});

describe("what is counted by number says that it takes every flight together", () => {
  const history = async (path: string, host = UA) =>
    sectionOf(await page(path, host), `${path.match(/^[A-Z]+\d+/)?.[0]} Starlink history`).replace(
      /<[^>]+>/g,
      ""
    );

  test("the checks", async () => {
    for (const path of ["UA710", "UA710?origin=SFO&destination=NRT"])
      expect(await history(path)).toContain("The checks count every route of UA710 together.");
  });

  // Readers took a count there for one of the two odds above it.
  test("but the odds' flights, which a page for a date gives no count of", async () => {
    expect(await page(`UA712/${FAR}`)).toContain("Based on the aircraft on recent UA712 flights.");
  });

  test("Alaska's sightings", async () => {
    expect(await history("AS2720", AS_HOST)).toContain(
      "The sightings count every route of AS2720 together."
    );
    expect(await history("AS2721", AS_HOST)).not.toContain("every route");
  });
});

describe("a number with one flight reads as before", () => {
  for (const fn of ["UA715", "UA716"]) {
    for (const path of [fn, `${fn}/${FAR}`, `${fn}?origin=SFO&destination=ORD`]) {
      test(path, async () => {
        const { count, rows } = await latest(path);
        expect(count).toStartWith(all(fn, 8, 3));
        expect(count).not.toContain("This list");
        expect(rows.map((r) => r.leg)).toEqual(Array(8).fill(null));
        expect(await page(path)).not.toContain("every route");
      });
    }
  }
});
