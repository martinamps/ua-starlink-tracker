/**
 * A no that an earlier lookup logged for a date, read back on the hub. The
 * dated page and the calendar feed name the plane from the log; the hub's
 * check-any-flight, check-flight and MCP check_flight answered the same date
 * "No schedule data for this date" with the flight's odds (UA893 on 20 Dec:
 * the page said no on N229UA, the hub 8%). They now read the same log, with
 * no lookup of their own and no tail moved up the check queue.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { approxProb, probLabel } from "../src/components/ui/format";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { addFleet, jsonOf, makeFreshDb, mcpTool, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

// 08:00 in Los Angeles, at least two hours out: one local date everywhere.
const laHour = (sec: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(sec * 1000))
  );
const DEP = (() => {
  let t = now + 2 * HOUR;
  t -= t % HOUR;
  while (laHour(t) !== 8) t += HOUR;
  return t;
})();
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
  new Date(DEP * 1000)
);

let db: Database;
let app: ReturnType<typeof createApp>;
let lookups = 0;

const nextCheck = () =>
  (
    db
      .query("SELECT next_check_after AS n FROM united_fleet WHERE tail_number = 'N1OLD'")
      .get() as {
      n: number | null;
    }
  ).n;

beforeAll(() => {
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  // Settled over a week ago: a live answer naming it would queue a fresh check.
  addFleet(db, "N1OLD", "negative", {
    aircraftType: "Boeing 757-200",
    verifiedWifi: "Panasonic",
    verifiedAt: now - 10 * DAY,
  });
  db.query("UPDATE united_fleet SET next_check_after = ? WHERE tail_number = 'N1OLD'").run(
    now + 30 * DAY
  );
  db.query(
    `INSERT OR IGNORE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('UA457', 'LAX', 'ORD', 10800, ?, ?, 30)`
  ).run(now - 30 * DAY, now - HOUR);
  logFlightAssignments(
    db,
    "UA",
    "N1OLD",
    [
      {
        flight_number: "UA457",
        departure_airport: "LAX",
        arrival_airport: "ORD",
        departure_time: DEP,
        arrival_time: DEP + 3 * HOUR,
      },
    ],
    now - 5 * HOUR
  );
  // One leg on the checked plane, the next on a tail we hold no status for.
  logFlightAssignments(
    db,
    "UA",
    "N1OLD",
    [
      {
        flight_number: "UA458",
        departure_airport: "LAX",
        arrival_airport: "ORD",
        departure_time: DEP,
        arrival_time: DEP + 3 * HOUR,
      },
    ],
    now - 5 * HOUR
  );
  logFlightAssignments(
    db,
    "UA",
    "N1UNK",
    [
      {
        flight_number: "UA458",
        departure_airport: "ORD",
        arrival_airport: "CLE",
        departure_time: DEP + 5 * HOUR,
        arrival_time: DEP + 7 * HOUR,
      },
    ],
    now - 5 * HOUR
  );
  setAssignmentFetcher(async () => {
    lookups++;
    return [];
  });
  app = createApp(db);
});

afterAll(() => setAssignmentFetcher(null));

describe("the hub reads the logged no that the page and calendar read", () => {
  test("hub check-any-flight answers no on the logged plane, in its scheduled-no shape", async () => {
    const body = (await jsonOf(
      app,
      `/api/check-any-flight?flight_number=UA457&date=${DATE}`,
      HUB
    )) as Record<string, unknown>;
    expect(body.hasStarlink).toBe(false);
    expect(typeof body.airline).toBe("string");
    expect(body.reason).toContain("N1OLD");
    expect(body.reason).not.toContain("No schedule data");
    expect(Array.isArray(body.flights)).toBe(true);
    expect(body).not.toHaveProperty("probability");
    expect(body.confidence).toBe("verified");
    for (const key of Object.keys(body)) {
      expect([
        "hasStarlink",
        "airline",
        "confidence",
        "reason",
        "leg",
        "flights",
        "sameDayAlternatives",
      ]).toContain(key);
    }
  });

  test("a leg sent keeps the logged no for that leg", async () => {
    const body = (await jsonOf(
      app,
      `/api/check-any-flight?flight_number=UA457&date=${DATE}&origin=LAX&destination=ORD`,
      HUB
    )) as Record<string, unknown>;
    expect(body.hasStarlink).toBe(false);
    expect(body.leg).toBeDefined();
  });

  test("hub check-flight and hub MCP check_flight say the same no", async () => {
    const rest = (await jsonOf(
      app,
      `/api/check-flight?flight_number=UA457&date=${DATE}`,
      HUB
    )) as Record<string, unknown>;
    expect(rest.hasStarlink).toBe(false);
    const { text } = await mcpTool(app, HUB, "check_flight", {
      flight_number: "UA457",
      date: DATE,
    });
    expect(text).toContain("N1OLD");
    expect(text).toContain("No Starlink");
  });

  test("a logged leg on a tail we hold no status for leaves the hub's estimate as it was", async () => {
    const body = (await jsonOf(
      app,
      `/api/check-any-flight?flight_number=UA458&date=${DATE}`,
      HUB
    )) as Record<string, unknown>;
    expect(body.hasStarlink).toBeNull();
    expect(typeof body.probability).toBe("number");
  });

  test("no hub answer made a lookup or moved the plane up the check queue", () => {
    expect(lookups).toBe(0);
    expect(nextCheck()).toBe(now + 30 * DAY);
  });

  // Last: the calendar's own answer moves a stale plane up the queue, as it did before.
  test("the dated page and the calendar name the logged plane", async () => {
    const page = await (await app.dispatch(req(`/check-flight/UA457/${DATE}`, UA))).text();
    expect(page).toContain("N1OLD");
    const ics = await (await app.dispatch(req(`/cal/UA457/${DATE}.ics`, UA))).text();
    expect(ics).toContain("N1OLD");
  });
});

describe("MCP check_flight prints odds over 99% as the other surfaces do", () => {
  let hi: ReturnType<typeof createApp>;
  // Six days out: past every lookup window, so each surface answers by odds.
  const later = new Date((DEP + 6 * DAY) * 1000).toISOString().slice(0, 10);

  beforeAll(() => {
    const d = makeFreshDb();
    const check = d.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
    );
    // 80 Starlink reads of UA5579 against an express fleet two-thirds fitted:
    // odds a little short of certain, as UA5579's own were (99.6%).
    for (let k = 1; k <= 80; k++) check.run("N1STR", now - k * HOUR, 1, "Starlink", "UA5579");
    for (let k = 1; k <= 20; k++) {
      const yes = k % 3 ? 1 : 0;
      check.run("N1MIX", now - k * DAY, yes, yes ? "Starlink" : "Gogo", "UA5000");
    }
    hi = createApp(d);
  });

  test("never ~100% where the API's odds are short of certain", async () => {
    const api = (await jsonOf(hi, `/api/check-flight?flight_number=UA5579&date=${later}`, UA)) as {
      prediction?: { probability: number; n_observations: number };
    };
    const p = api.prediction?.probability ?? 0;
    expect(p).toBeGreaterThan(0.99);
    expect(p).toBeLessThan(1);
    for (const host of [UA, HUB]) {
      const { text } = await mcpTool(hi, host, "check_flight", {
        flight_number: "UA5579",
        date: later,
      });
      expect(text).toContain(">99% Starlink probability");
      expect(text).not.toContain("~100%");
    }
  });

  test("approxProb keeps probLabel's edges and puts ~ on a rounded figure only", () => {
    expect(approxProb(0.996)).toBe(">99%");
    expect(approxProb(0.004)).toBe("<1%");
    expect(approxProb(1)).toBe("100%");
    expect(approxProb(0)).toBe("0%");
    for (let k = 1; k < 1000; k++) {
      const p = k / 1000;
      const label = probLabel(p);
      expect(approxProb(p)).toBe(/^\d/.test(label) ? `~${label}` : label);
    }
  });
});
