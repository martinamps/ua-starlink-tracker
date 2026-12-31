/**
 * Qatar's new A321neo (its A321LR) is a "maybe" everywhere: one travel blog says
 * the first one has Starlink, names no source, and Qatar has said nothing we
 * hold. It once shared the A320's row in the phase table, which would have
 * answered a firm "No" from the day Qatar published the type for a flight. The
 * A320 stays a "No". Hermetic: fresh databases and a set clock.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  QATAR_A321_REPORT,
  qatarEquipment,
  qatarProgrammeState,
  wifiPhaseFamilies,
} from "../src/airlines/registry";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import { QATAR_A321_NOTE, addDaysISO, qatarA321RouteWords } from "../src/api/qatar-verdict";
import { checkAnyLead } from "../src/client/flight-search";
import {
  reconcileTypeDeterministicFleets,
  upsertQatarEquipmentHistory,
  upsertQatarSchedule,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb, mcpTool, readableText, req, utc } from "./helpers";

const HUB = "airlinestarlinktracker.com";
const QR_HOST = "qatarstarlinktracker.com";
const PUBLISHED = "2026-12-30T08:00:00Z";

afterEach(() => setSystemTime());

function leg(db: Database, fn: string, date: string, eq: string, to: string, now: number) {
  const dep = utc(`${date}T06:40:00Z`);
  const row = {
    flight_number: fn,
    departure_airport: "DOH",
    arrival_airport: to,
    departure_time: dep,
    arrival_time: dep + 6 * 3600,
    equipment_code: eq,
  };
  if (dep > now) {
    upsertQatarSchedule(db, {
      ...row,
      scheduled_date: date,
      wifi_verdict: qatarEquipmentToWifi(eq),
      flight_status: "SCHEDULED",
      last_updated: now,
    });
  }
  upsertQatarEquipmentHistory(
    db,
    {
      ...row,
      service_date: date,
      flight_status: dep > now ? "SCHEDULED" : "ARRIVED",
      fetch_origin: "DOH",
      fetch_destination: to,
      fetch_date: date,
    },
    now
  );
}

function appAt(nowIso: string, seed: (db: Database, now: number) => void) {
  setSystemTime(new Date(nowIso));
  const db = makeFreshDb();
  seed(db, utc(nowIso));
  return createApp(db);
}

/** One flight and date through every door a flight answer leaves by. */
async function answers(app: ReturnType<typeof createApp>, flight: string, date: string) {
  const query = `flight_number=${flight}&date=${date}`;
  const args = { flight_number: flight, date };
  return {
    any: await jsonOf(app, `/api/check-any-flight?${query}`, HUB),
    own: await jsonOf(app, `/api/check-flight?${query}`, QR_HOST),
    check: (await mcpTool(app, HUB, "check_flight", args)).text,
    predict: (await mcpTool(app, HUB, "predict_flight_starlink", args)).text,
    ownTool: (await mcpTool(app, QR_HOST, "check_flight", args)).text,
  };
}

async function pageText(app: ReturnType<typeof createApp>, path: string, host: string) {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  expect(res.status, `${host}${path}`).toBe(200);
  return readableText((await res.text()).replace(/<!-- -->/g, ""));
}

describe("a flight Qatar schedules on the A321neo", () => {
  test.each(["321", "21N", "32Q"])("code %s: a maybe at every door, never a no", async (code) => {
    const app = appAt(PUBLISHED, (db, now) => leg(db, "QR189", "2027-01-04", code, "VIE", now));
    const a = await answers(app, "QR189", "2027-01-04");
    expect(a.any.hasStarlink).toBeNull();
    expect(a.any.confidence).toBe("type");
    expect(a.own.hasStarlink).not.toBe(true);
    const lead = checkAnyLead(a.any, false);
    expect(lead?.label).toBe("Depends on aircraft");
    for (const [door, text] of Object.entries({
      any: a.any.reason,
      own: a.own.reason,
      check: a.check,
      predict: a.predict,
      ownTool: a.ownTool,
    })) {
      expect(text, door).toContain(QATAR_A321_NOTE);
      expect(text, door).toContain("This aircraft may or may not be equipped.");
      expect(text, door).not.toMatch(/not part of|No Starlink|isn't one we recognise/);
    }
    expect(a.check).toStartWith("Maybe — ");
  });

  test("the A320 on the same route is still a no", async () => {
    const app = appAt(PUBLISHED, (db, now) => leg(db, "QR183", "2027-01-04", "320", "VIE", now));
    const a = await answers(app, "QR183", "2027-01-04");
    expect(a.any.hasStarlink).toBe(false);
    expect(a.check).toContain("❌ No Starlink");
    expect(a.any.reason).not.toContain("A321");
  });

  test("a code we don't know keeps its own sentence", async () => {
    const app = appAt(PUBLISHED, (db, now) => leg(db, "QR189", "2027-01-04", "32N", "VIE", now));
    const a = await answers(app, "QR189", "2027-01-04");
    expect(a.any.hasStarlink).toBeNull();
    expect(a.any.reason).toContain("recognise");
    expect(a.any.reason).not.toContain(QATAR_A321_NOTE);
  });

  test("the assistant's route line counts it apart and says what is held", async () => {
    const app = appAt(PUBLISHED, (db, now) => {
      leg(db, "QR189", "2027-01-04", "32Q", "VIE", now);
      leg(db, "QR183", "2027-01-04", "320", "VIE", now);
    });
    const { text } = await mcpTool(app, HUB, "predict_route_starlink", {
      origin: "DOH",
      destination: "VIE",
    });
    expect(text).toContain("0 of 2 scheduled departures");
    expect(text).toContain(
      ", 1 more on the A321neo. Not confirmed: QR189 (A321neo). Without Starlink: QR183 (A320)."
    );
    expect(text).toContain(QATAR_A321_NOTE);
    expect(qatarA321RouteWords(["320", "789", null])).toEqual({ count: "", sentence: "" });
  });
});

describe("a flight further out than Qatar publishes", () => {
  /** `days` past days of `eq` to `to`, ending the day before `nowIso`. */
  const past =
    (fn: string, to: string, eq: (i: number) => string, days = 28) =>
    (db: Database, now: number) => {
      const today = new Date(now * 1000).toISOString().slice(0, 10);
      for (let i = 1; i <= days; i++) leg(db, fn, addDaysISO(today, -i), eq(i), to, now);
    };
  const TODAY = "2026-12-24T08:00:00Z";

  test("QR189 after the reported change: no odds from its A320 days, and why", async () => {
    const app = appAt(
      TODAY,
      past("QR189", "VIE", () => "320")
    );
    const a = await answers(app, "QR189", "2027-01-05");
    expect(a.any.probability ?? null).toBeNull();
    expect(a.any.confidence).toBe("none");
    expect(checkAnyLead(a.any, false)?.label).toBe("Unknown");
    for (const text of [a.any.reason, a.own.reason, a.check, a.predict]) {
      expect(text).toContain(
        "From January 5, 2027, Qatar is reported to fly its new A321neo as QR189 (Simple Flying, November 23, 2026), so past days don't settle this one."
      );
      expect(text).toContain(QATAR_A321_NOTE);
      expect(text).not.toMatch(/unlikely|0%|high confidence|too few/);
    }
  });

  test("the day before the change, and a route with none, keep their odds", async () => {
    const app = appAt(TODAY, (db, now) => {
      past("QR189", "VIE", () => "320")(db, now);
      past("QR500", "BOM", () => "320")(db, now);
    });
    for (const [fn, date] of [
      ["QR189", "2027-01-04"],
      ["QR500", "2027-01-05"],
    ] as const) {
      const { any } = await answers(app, fn, date);
      expect(any.probability, fn).toBe(0);
      expect(any.confidence, fn).toBe("high");
      expect(any.reason, fn).not.toContain("A321");
    }
  });

  test("the other flights on those routes keep their odds", async () => {
    const app = appAt(TODAY, (db, now) => {
      past("QR183", "VIE", () => "359")(db, now);
      past("QR95", "ZRH", () => "359")(db, now);
    });
    for (const [fn, date] of [
      ["QR183", "2027-01-20"],
      ["QR95", "2027-02-20"],
    ] as const) {
      const { any } = await answers(app, fn, date);
      expect(any.probability, fn).toBeGreaterThan(0.8);
      expect(any.reason, fn).not.toContain("A321");
    }
  });

  test("a fitted type's good odds stop at the change too (Zurich, February 17)", async () => {
    const app = appAt(
      TODAY,
      past("QR93", "ZRH", () => "359")
    );
    const before = (await answers(app, "QR93", "2027-02-16")).any;
    expect(before.probability).toBeGreaterThan(0.8);
    const after = (await answers(app, "QR93", "2027-02-17")).any;
    expect(after.probability ?? null).toBeNull();
    expect(after.reason).toContain("as QR93 (Terminair, December 16, 2026)");
  });

  test("the reported change lapses by itself once a whole window has passed", async () => {
    const seed = past("QR189", "VIE", () => "320");
    const last = (await answers(appAt("2027-02-01T08:00:00Z", seed), "QR189", "2027-02-20")).any;
    expect(last.reason).toContain("is reported to fly");
    const done = (await answers(appAt("2027-02-02T08:00:00Z", seed), "QR189", "2027-02-20")).any;
    expect(done.reason).not.toContain("A321");
    expect(done.probability).toBe(0);
  });

  test("past days on the A321neo are never counted as a no", async () => {
    const at = "2027-02-10T08:00:00Z";
    const all = appAt(
      at,
      past("QR189", "VIE", () => "32Q")
    );
    const every = await answers(all, "QR189", "2027-03-01");
    expect(every.any.probability ?? null).toBeNull();
    expect(every.any.reason).toContain("28 on a type we can't answer for.");
    expect(every.any.reason).toContain(QATAR_A321_NOTE);
    expect(every.check).not.toContain("unlikely");

    // One stray day in 28 leaves the other 27 to speak.
    const stray = appAt(
      at,
      past("QR189", "VIE", (i) => (i === 9 ? "32Q" : "320"))
    );
    const one = (await answers(stray, "QR189", "2027-03-01")).any;
    expect(one.probability).toBe(0);
    expect(one.reason).toContain(QATAR_A321_NOTE);
  });
});

describe("the aircraft itself and the pages", () => {
  const seedRoster = (db: Database) => {
    const add = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source, first_seen_at, last_seen_at, starlink_status, airline)
       VALUES (?, ?, 'mainline', 'test', 1, 1, 'negative', 'QR')`
    );
    // As production holds them: settled "negative" when every A321 was a no.
    add.run("A7-AJH", "Airbus A321-253NY(LR)");
    add.run("A7-AHA", "Airbus A320-232");
    reconcileTypeDeterministicFleets(db);
  };

  test("a stored no on an A321neo is taken back; the A320's stays", () => {
    const db = makeFreshDb();
    seedRoster(db);
    const status = (tail: string) =>
      (
        db
          .query("SELECT starlink_status AS s FROM united_fleet WHERE tail_number = ?")
          .get(tail) as {
          s: string;
        }
      ).s;
    expect(status("A7-AJH")).toBe("unknown");
    expect(status("A7-AHA")).toBe("negative");
  });

  test("the assistant's fleet figures give the type no 0%", async () => {
    const app = appAt(PUBLISHED, seedRoster);
    const { text } = await mcpTool(app, QR_HOST, "get_fleet_stats", {});
    expect(text).toContain("- A321: not confirmed either way\n");
    expect(text).toContain("- A320: 0 of 1 (0%)");
  });

  test("no page or tool says Qatar's narrowbodies have none, and each names the report", async () => {
    const app = appAt(PUBLISHED, seedRoster);
    for (const [path, host] of [
      ["/", QR_HOST],
      ["/", HUB],
      ["/airlines/qatar", HUB],
      ["/llms.txt", HUB],
      ["/llms.txt", QR_HOST],
    ] as const) {
      const text = await pageText(app, path, host);
      expect(text, `${host}${path}`).toContain(QATAR_A321_REPORT);
      expect(text, `${host}${path}`).not.toMatch(/Qatar[^.]*narrowbod|narrowbodies (are|aren't)/i);
    }
  });
});

// The note, the route line and the family sentence name the A321neo by hand.
// When Qatar says something of it, or the phase table moves it, rewrite them
// (QATAR_A321_REPORT and its uses): no clock does that.
test("the A321neo is the one type the phase table lists as unconfirmed", () => {
  expect(qatarProgrammeState(wifiPhaseFamilies("QR") ?? {}, []).unconfirmed).toEqual(["A321"]);
  expect(qatarEquipment("32Q")?.family).toBe("A321");
  expect(qatarEquipment("320")?.family).toBe("A320");
});
