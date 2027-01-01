/**
 * Alaska's flight pages with no date open with the odds and one fact behind
 * them, in two short sentences. The whole account of the aircraft ("We name 12
 * of them by tail. That leaves none connected among the 8 we don't name.")
 * stays on the page, folded in the flight's history, and word for word in every
 * other answer that prints it.
 * Fixtures are built here; nothing reads the snapshot or the network.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { monthDay, sharePhrase } from "../src/components/ui/format";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createReaderFactory } from "../src/database/reader";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { carrierPrediction, describeCarrierPrediction } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { bodyOf, makeFreshDb, mcpTool, readableText, sectionOf } from "./helpers";

const AS = AIRLINES.AS;
const HOST = SITES.alaska.canonicalHost;
const DAY = 86400;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
// Midday in Seattle, so every fixture leg departs on its UTC day locally.
const midday = (daysBack: number) =>
  Math.floor(Date.parse(`${utcDay((now - daysBack * DAY) * 1000)}T20:00:00Z`) / 1000);
const CHART_DATE = utcDay((now - 30 * DAY) * 1000);

const TYPES = {
  b739: { type: "Boeing 737-900ER", n: 6, listed: 0 },
  max8: { type: "Boeing 737 MAX 8", n: 6, listed: 2 },
  max9: { type: "Boeing 737 MAX 9", n: 8, listed: 0 },
} as const;
type TypeKey = keyof typeof TYPES;
const tail = (key: TypeKey, i: number) => `N${Object.keys(TYPES).indexOf(key)}${i}XA`;
const MONTHS = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const CHART: Array<[string, string, string]> = [
  ["Boeing 737-900ER", "-", "6"],
  ["Boeing 737-8 MAX", "2", "4"],
  ["Boeing 737-9 MAX", "3", "5"],
];
const chartHtml = (rows: typeof CHART) =>
  `<p>This chart was last updated on ${MONTHS[Number(CHART_DATE.slice(5, 7)) - 1]} ${Number(CHART_DATE.slice(8))}, ${CHART_DATE.slice(0, 4)}.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

let db: Database;
let app: ReturnType<typeof createApp>;

function logged(on: Database, fn: string, tailNumber: string, daysBack: number, to = "LAX") {
  const departs = midday(daysBack);
  logFlightAssignments(
    on,
    "AS",
    tailNumber,
    [
      {
        flight_number: fn,
        departure_airport: "SEA",
        arrival_airport: to,
        departure_time: departs,
        arrival_time: departs + 3 * 3600,
      },
    ],
    now,
    now,
    "lookup"
  );
}

async function fleetDb(rows = CHART): Promise<Database> {
  const made = makeFreshDb();
  for (const key of Object.keys(TYPES) as TypeKey[]) {
    const t = TYPES[key];
    for (let i = 0; i < t.n; i++) {
      made
        .query(
          `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
           VALUES (?, ?, 'test', ?, ?, 'mainline', 'unknown', 'AS')`
        )
        .run(tail(key, i), t.type, now, now);
      if (i < t.listed) {
        made
          .query(
            `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
             VALUES (?, 'Starlink', 'test', 'test', '2026-01-01', ?, 'test', 'mainline', NULL, 'AS')`
          )
          .run(t.type, tail(key, i));
      }
    }
  }
  await runAlaskaTrackerSync(made, async () => chartHtml(rows));
  for (const fn of ["AS432", "AS434", "AS436", "AS438", "AS440", "AS1140", "AS1142"]) {
    made
      .query(
        `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, 'SEA', 'LAX', 9000, ?, ?, 9)`
      )
      .run(fn, now, now);
  }
  return made;
}

beforeAll(async () => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  db = await fleetDb();
  // The oldest day in the log opens the window that the odds are read over.
  logged(db, "AS999", tail("b739", 5), 9);
  // Two named Starlink planes on three of its days, a plane we don't name on two.
  for (const [d, i] of [
    [1, 0],
    [2, 1],
    [3, 5],
    [4, 0],
    [5, 4],
  ]) {
    logged(db, "AS432", tail("max8", i), d);
  }
  // The same type, and never one that we name.
  for (const d of [1, 2, 3]) logged(db, "AS434", tail("max8", 5), d);
  // A type the chart counts none of, and one it counts in part.
  for (const d of [1, 2]) logged(db, "AS436", tail("b739", 1), d);
  for (const d of [1, 2]) logged(db, "AS438", tail("max9", 1), d);
  // One departure of a plane we don't name: priced by all such planes.
  logged(db, "AS440", tail("max8", 5), 2);
  // Numbers whose block means a type that always has Starlink, on others.
  logged(db, "AS1140", tail("b739", 2), 1);
  logged(db, "AS1142", tail("b739", 2), 1);
  logged(db, "AS1142", tail("max9", 2), 2);
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const answerOf = (on: Database, fn: string) => {
  const a = carrierPrediction(AS, createReaderFactory(on)("AS"), fn);
  if (a.kind !== "penetration" && a.kind !== "no_model") throw new Error(a.kind);
  if (!a.aircraft) throw new Error(`${fn}: no aircraft`);
  return { ...a, aircraft: a.aircraft };
};
const oddsOf = (on: Database, fn: string) => {
  const a = answerOf(on, fn);
  if (a.kind !== "penetration") throw new Error(a.kind);
  return a.pen.pct;
};
const words = (html: string) =>
  readableText(html)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
/** The page's text above the form, and its folded account. */
async function page(fn: string, from = app) {
  const { status, text } = await bodyOf(from, `/check-flight/${fn}`, HOST);
  expect(status, fn).toBe(200);
  const main = text.slice(text.indexOf("<h1"));
  const account = main.match(/<details data-account="">([\s\S]*?)<\/details>/)?.[1] ?? "";
  return { text, top: words(main.slice(0, main.indexOf("<form"))), account: words(account) };
}
const CHOOSE =
  "Choose your day below: about 2 days before departure, we can usually see which plane flies it.";
const chance = (fn: string) => `The chance of Starlink on ${fn} is ${sharePhrase(oddsOf(db, fn))}.`;
const chartDay = formatFactDate(CHART_DATE);

describe("the page opens with two short sentences and what to do", () => {
  test("Starlink planes flew it: how many of its departures, of the days counted", async () => {
    const { top } = await page("AS432");
    expect(top).toContain(
      `${chance("AS432")} In the last 10 days, 3 of its departures likely had a plane with Starlink. ${CHOOSE}`
    );
    // The count is the whole account's own.
    expect(answerOf(db, "AS432").aircraft.sentence).toStartWith(
      "Planes that likely have Starlink flew 3 of its departures in the 10 days since"
    );
  });

  test("planes of a type that we name, and never one of them", async () => {
    expect(oddsOf(db, "AS434")).toBe(0);
    expect((await page("AS434")).top).toContain(
      `Not yet for AS434: in the last 10 days, we haven't seen it on a plane with Starlink. ${CHOOSE}`
    );
  });

  test("odds left over from connected planes that we don't name say so", async () => {
    expect(oddsOf(db, "AS440")).toBeGreaterThan(0);
    expect((await page("AS440")).top).toContain(
      `${chance("AS440")} In the last 10 days, we haven't seen it on a plane with Starlink, but we don't know every plane that has it. ${CHOOSE}`
    );
  });

  test("a type the airline counts: its count, whose it is, and its date", async () => {
    expect((await page("AS436")).top).toContain(
      `Not yet for AS436: we have seen it on 737-900s, and Alaska says none of those had Starlink on ${chartDay}. ${CHOOSE}`
    );
    expect((await page("AS438")).top).toContain(
      `${chance("AS438")} We have seen it on 737 MAX 9s, and Alaska says 3 of its 8 had Starlink on ${chartDay}. ${CHOOSE}`
    );
  });

  test("a number seen on planes its block doesn't mean", async () => {
    expect((await page("AS1140")).top).toContain(
      `Not yet for AS1140: we have seen it on a 737-900, and Alaska says none of those had Starlink on ${chartDay}. ${CHOOSE}`
    );
    // No one share to quote: the fact is the whole answer.
    expect((await page("AS1142")).top).toContain(
      `Wi-Fi? We have seen it on more than one type of plane, so Starlink depends on which one flies yours. ${CHOOSE}`
    );
  });

  test("a type the airline calls complete is its word, and says so", async () => {
    // One fewer than we hold, so the tracker's job doesn't settle ours by it.
    const done = await fleetDb(
      CHART.map((r) => (r[0].includes("8 MAX") ? [r[0], "5", "Update complete"] : r))
    );
    for (const d of [1, 2]) logged(done, "AS434", tail("max8", 5), d);
    const { top } = await page("AS434", createApp(done));
    expect(top).toContain(
      `Alaska says all of its 737 MAX 8s have Starlink, but we haven't confirmed each plane. ${CHOOSE}`
    );
    done.close();
  });

  test("every type complete, on planes whose type we don't know: no type is named, and none left blank", async () => {
    const done = await fleetDb(
      CHART.map(([type, on, off]) => [
        type,
        String(Number(on) || 0 + Number(off)),
        "Update complete",
      ])
    );
    for (const d of [1, 2]) logged(done, "AS434", `N99${d}ZZ`, d);
    const { top } = await page("AS434", createApp(done));
    expect(top).toContain("AS434");
    expect(top).not.toMatch(/all of its\s+have/);
    done.close();
  });

  test("beside a departure whose plane we know, the other dates read the same", async () => {
    const held = await fleetDb();
    logged(held, "AS999", tail("b739", 5), 9);
    for (const d of [1, 2]) logged(held, "AS434", tail("max8", 5), d);
    // Tomorrow's is held and today's, still to come, is not, at any hour the suite runs.
    setSystemTime(new Date(`${utcDay(NOW_MS)}T17:00:00Z`));
    const soon = midday(-1);
    held
      .query(
        `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
         VALUES (?, 'AS434', 'SEA', 'LAX', ?, ?, ?, 'AS')`
      )
      .run(tail("max8", 0), soon, soon + 9000, now);
    const { top, account } = await page("AS434", createApp(held));
    expect(top).toContain(
      "On other dates: not yet. In the last 10 days, we haven't seen it on a plane with Starlink."
    );
    expect(top).toContain("Other dates : No Starlink yet");
    // Sooner, with no plane held: the day's line and its sentence give one answer.
    expect(top).toMatch(
      /: No Starlink yet .*Choose your day Not yet for AS434 from SEA to LAX on [^:]*, by the airline's own count\. We have no /
    );
    expect(top).not.toContain("we don't name");
    expect(account).toContain("we don't name");
    held.close();
    setSystemTime(new Date(NOW_MS));
  });
});

test("with a date whose plane we hold, the odds tool answers for that plane", async () => {
  const held = await fleetDb();
  logged(held, "AS999", tail("b739", 5), 9);
  for (const [d, i] of [
    [1, 0],
    [2, 5],
  ]) {
    logged(held, "AS432", tail("max8", i), d);
  }
  logged(held, "AS432", tail("max8", 5), -1);
  const on = createApp(held);
  const ask = async (tool: string, date?: string) =>
    (await mcpTool(on, HOST, tool, { flight_number: "AS432", ...(date ? { date } : {}) })).text;
  const date = utcDay(midday(-1) * 1000);
  const checked = await ask("check_flight", date);
  expect(checked).toContain(tail("max8", 5));
  expect(await ask("predict_flight_starlink", date)).toContain(checked);
  expect(await ask("predict_flight_starlink")).not.toContain(tail("max8", 5));
  held.close();
});

describe("nothing the long account said is lost", () => {
  test("the page keeps it whole, once, folded in the flight's history", async () => {
    for (const fn of ["AS432", "AS434", "AS436", "AS438", "AS1140", "AS1142"]) {
      const { text, top, account } = await page(fn);
      const whole = answerOf(db, fn).aircraft.sentence;
      expect(account, fn).toBe(` How we worked out the answer above ${whole} `);
      expect(top, fn).not.toMatch(/by tail|we don't name|own chart/);
      expect(sectionOf(text, `${fn} Starlink history`), fn).toContain("data-account");
    }
  });

  test("the search description is the one it had", async () => {
    const month = new Date(NOW_MS).toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
    const meta = (html: string, name: string) =>
      readableText(
        html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? ""
      );
    const { text } = await page("AS432");
    expect(meta(text, "description")).toStartWith(
      `${chance("AS432").slice(0, -1)}, as of ${month}. Enter your date`
    );
  });

  test("the public answers print the whole account and never the short one", async () => {
    const whole = answerOf(db, "AS432").aircraft.sentence;
    const brief = answerOf(db, "AS432").aircraft.brief as string;
    expect(describeCarrierPrediction(AS, answerOf(db, "AS432"))).toContain(whole.slice(1));
    const { text } = await mcpTool(app, HOST, "predict_flight_starlink", {
      flight_number: "AS432",
    });
    expect(text).toContain("We name 2 of them by tail.");
    expect(text).not.toContain(brief);
    const date = utcDay((now + 5 * DAY) * 1000);
    for (const path of [
      "/api/predict-flight?flight_number=AS432",
      `/api/check-flight?flight_number=AS432&date=${date}`,
      "/api/route-flights?origin=SEA&destination=LAX",
    ]) {
      const { status, text: body } = await bodyOf(app, path, HOST);
      expect(status, path).toBe(200);
      expect(body, path).not.toContain("brief");
      expect(body, path).not.toContain(brief);
    }
  });

  test("a dated page and a United page have no folded account", async () => {
    const date = utcDay((now + 5 * DAY) * 1000);
    const dated = await bodyOf(app, `/check-flight/AS432/${date}`, HOST);
    expect(dated.status).toBe(200);
    expect(dated.text).toContain(monthDay(date));
    expect(dated.text).not.toContain("data-account");
  });
});
