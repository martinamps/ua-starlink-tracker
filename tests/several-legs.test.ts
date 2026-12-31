/**
 * The live lookup of a flight number that flies several legs a day, and of one
 * that doesn't fly on the day asked. The stand-in feed answers as we believe
 * FR24 does, latest flight first from 12 days ahead, and in each other way it
 * may turn out to: refusing the longer list, cutting it, or in another order.
 *
 * Seeded on a fresh database with the clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { FlightRadar24API, resetFr24SlotClock } from "../src/api/flightradar24-api";
import {
  LIST_BARREN_MAX,
  LIST_HOLD_BASE_SEC,
  LIST_HOLD_MAX_SEC,
  LIST_LONG_MIN_MS,
  type ListRow,
  dayInList,
  listOrder,
  listRows,
  listRowsWithin,
  noteListReply,
  resetListRows,
} from "../src/api/fr24-listing";
import { type AnswerContext, renderFlightAnswer } from "../src/client/flight-answer";
import { updateFlights } from "../src/database/database";
import { COUNTERS, metrics, normalizeListRows } from "../src/observability/metrics";
import { verifyPlane } from "../src/scripts/fleet-discovery";
import { createApp } from "../src/server/app";
import type { FleetAircraft } from "../src/types";
import { addFleet, addPlane, jsonOf, makeFreshDb, mcpTool, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const NOW = utc("2026-12-24T18:00:00Z");
const TODAY = "2026-12-24";
const TOMORROW = "2026-12-25";
const PLANE = "N37502";

const clock = (at: number) => setSystemTime(new Date(at * 1000));

interface Row extends ListRow {
  aircraft: { registration: string | null; model: { text: string } };
}
const row = (
  origin: string,
  destination: string,
  departure: number,
  tail: string | null = null
): Row =>
  ({
    identification: { id: null, row: 1, number: { default: "UA225" }, callsign: null },
    status: { text: "Scheduled" },
    aircraft: { registration: tail, model: { text: "Boeing 737 MAX 9" } },
    airport: {
      origin: { code: { iata: origin, icao: `K${origin}` } },
      destination: { code: { iata: destination, icao: `K${destination}` } },
    },
    time: {
      scheduled: { departure, arrival: departure + 2 * HOUR },
      estimated: { departure: null, arrival: null },
      real: { departure: null, arrival: null },
    },
  }) as unknown as Row;

/** `daily` legs on each day from 12 ahead to 30 back, latest first, but for the days left out. */
const schedule = (daily: number, without: readonly string[] = []): Row[] => {
  const stops = ["RNO", "DEN", "PHL", "ORD"];
  const rows: Row[] = [];
  for (let d = 12; d >= -30; d--) {
    const day = new Date((NOW + d * DAY) * 1000).toISOString().slice(0, 10);
    if (without.includes(day)) continue;
    for (let l = daily - 1; l >= 0; l--) {
      const at = utc(`${day}T15:00:00Z`) + l * 4 * HOUR;
      rows.push(row(stops[l], stops[l + 1], at, d <= 1 ? PLANE : null));
    }
  }
  return rows;
};

type Service = {
  rows: Row[];
  /** Rows it answers at most, however many were asked. */
  cap?: number;
  /** It refuses a list longer than this, with FR24's bare 400. */
  refusesOver?: number;
  /** It answers a list longer than 25 with this many rows. */
  fallsBackTo?: number;
  /** Every reply is this instead. */
  reply?: { status?: number; body?: string; throws?: boolean };
};
let service: Service;
let asked: string[];

const fetchList = async (url: string) => {
  asked.push(url);
  const limit = Number(new URL(url).searchParams.get("limit"));
  const { reply } = service;
  if (reply?.throws) throw new Error("fr24 browser evaluate timeout");
  if (reply) {
    const status = reply.status ?? 200;
    return { status, ok: status === 200, body: reply.body ?? "" };
  }
  if (service.refusesOver && limit > service.refusesOver) {
    return { status: 400, ok: false, body: "" };
  }
  const most = limit > 25 ? (service.fallsBackTo ?? limit) : limit;
  const data = service.rows.slice(0, Math.min(most, service.cap ?? limit));
  return { status: 200, ok: true, body: JSON.stringify({ result: { response: { data } } }) };
};
const limits = () => asked.map((u) => Number(new URL(u).searchParams.get("limit")));

let db: Database;
/** The real reader behind the request path's guards, on the stand-in feed. */
const useFeed = () => {
  const api = new FlightRadar24API(fetchList);
  setAssignmentFetcher((fn, at) => api.getFlightAssignments(fn, at, { maxRetries: 0 }));
};

beforeEach(() => {
  clock(NOW);
  asked = [];
  service = { rows: schedule(3) };
  db = makeFreshDb();
  addPlane(db, PLANE, "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, PLANE, "confirmed", { aircraftType: "Boeing 737 MAX 9", verifiedWifi: "Starlink" });
  useFeed();
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

/** Three seconds on from the last, so no lookup waits for its slot. */
const check = (date: string, more = "", fn = "UA225") => {
  setSystemTime(new Date(Date.now() + 3000));
  return jsonOf(createApp(db), `/api/check-flight?flight_number=${fn}&date=${date}${more}`, UA);
};

/** Odds, as before this change: nothing says that the number isn't flying. */
function expectOdds(body: Record<string, unknown>): void {
  expect(body.hasStarlink).toBeNull();
  expect(body.prediction).toBeDefined();
  expect(body).not.toHaveProperty("not_listed");
  expect(String(body.message)).not.toContain("We find no");
}

describe("a number that flies three legs a day", () => {
  test("finds the plane today and tomorrow, one request each", async () => {
    for (const date of [TODAY, TOMORROW]) {
      const body = await check(date);
      expect(body.hasStarlink).toBe(true);
      const legs = body.flights as Array<Record<string, unknown>>;
      expect(legs.map((l) => `${l.departure_airport}-${l.arrival_airport}`)).toEqual([
        "RNO-DEN",
        "DEN-PHL",
        "PHL-ORD",
      ]);
      expect(legs.every((l) => l.tail_number === PLANE)).toBe(true);
    }
    expect(limits()).toEqual([50, 50]);
  });

  test("a feed that cuts the list to 25 leaves the answer as it was", async () => {
    service.cap = 25;
    for (const date of [TODAY, TOMORROW]) expectOdds(await check(date));
    expect(asked).toHaveLength(2);
  });

  test("a feed that lists the earliest first, cut or whole, never says it isn't flying", async () => {
    service.rows.reverse();
    service.cap = 25;
    expectOdds(await check(TODAY));
    service = { rows: schedule(1).reverse() };
    expect((await check(TOMORROW)).hasStarlink).toBe(true);
  });
});

describe("a feed that refuses the longer list", () => {
  test("costs one answer, then is asked for 25 again, with no ask repeated", async () => {
    service = { rows: schedule(1), refusesOver: 25 };
    const first = await check(TODAY);
    expectOdds(first);
    expect(limits()).toEqual([50]);

    // The guard that follows any refusal: nobody asks for five minutes.
    clock(NOW + 60);
    expectOdds(await check(TOMORROW));
    expect(limits()).toEqual([50]);

    clock(NOW + 6 * 60);
    expect((await check(TOMORROW)).hasStarlink).toBe(true);
    expect(limits()).toEqual([50, 25]);
  });

  test("is tried again after an hour, then after two, up to a day", () => {
    const refuse = (at: number) => noteListReply("assignments", 50, "refused", "united", at);
    resetListRows();
    let at = NOW;
    const holds: number[] = [];
    for (let i = 0; i < 7; i++) {
      expect(listRows(at)).toBe(50);
      refuse(at);
      // Another ask under way at the same moment is the same refusal.
      refuse(at + 1);
      // The short list is answered, so the length was why.
      noteListReply("assignments", 25, schedule(1), "united", at + 2);
      let wait = LIST_HOLD_BASE_SEC;
      while (listRows(at + wait) === 25) wait += LIST_HOLD_BASE_SEC;
      expect(listRows(at + wait - 1)).toBe(25);
      holds.push(wait);
      at += wait;
    }
    expect(holds.map((h) => h / HOUR)).toEqual([1, 2, 4, 8, 16, 24, 24]);
    expect(LIST_HOLD_MAX_SEC).toBe(DAY);

    // One long list answered, and the next refusal starts from an hour again.
    noteListReply("assignments", 50, schedule(1), "united", at);
    refuse(at);
    expect(listRows(at + HOUR - 1)).toBe(25);
    expect(listRows(at + HOUR)).toBe(50);
  });

  test("is asked again at once when the short list is refused too", () => {
    resetListRows();
    // Everything refused for a day: each short ask shows the length isn't why.
    for (let at = NOW; at < NOW + DAY; at += 10 * 60) {
      noteListReply("assignments", listRows(at), "refused", "united", at);
    }
    noteListReply("routes", listRows(NOW + DAY), "refused", "united", NOW + DAY);
    expect(listRows(NOW + DAY + HOUR)).toBe(50);
  });

  test("a short ask that is late, or that finds no such number, leaves the hold be", () => {
    resetListRows();
    noteListReply("assignments", 50, "refused", "united", NOW);
    noteListReply("assignments", 25, "failed", "united", NOW + 1);
    noteListReply("assignments", 25, [], "united", NOW + 2);
    noteListReply("flights", 25, schedule(1), "united", NOW + 3);
    expect(listRows(NOW + HOUR - 1)).toBe(25);
    // Answered once, a later refusal is a throttle and lifts nothing.
    noteListReply("assignments", 25, schedule(1), "united", NOW + 4);
    noteListReply("assignments", 25, "refused", "united", NOW + 5);
    expect(listRows(NOW + HOUR - 1)).toBe(25);
  });

  test("a plane's own list, answered as ever, is no test of the length", () => {
    resetListRows();
    noteListReply("assignments", 50, "refused", "united", NOW);
    noteListReply("flights", 25, schedule(1), "united", NOW + 1);
    noteListReply("assignments", 25, "refused", "united", NOW + 2);
    expect(listRows(NOW + 2)).toBe(50);
  });

  test("a lookup with little time left asks for 25, as it did", async () => {
    resetListRows();
    expect(listRowsWithin(LIST_LONG_MIN_MS, NOW)).toBe(50);
    expect(listRowsWithin(LIST_LONG_MIN_MS - 1, NOW)).toBe(25);
    const at = utc("2026-12-25T12:00:00Z");
    const ask = (deadlineMs: number) => {
      resetFr24SlotClock();
      return new FlightRadar24API(fetchList).getFlightAssignments("UA225", at, {
        maxRetries: 0,
        deadlineMs,
      });
    };
    await ask(1000);
    await ask(9000);
    expect(limits()).toEqual([25, 50]);
  });

  test("a throttle on the short list changes nothing", () => {
    resetListRows();
    noteListReply("assignments", 25, "refused", "united", NOW);
    noteListReply("routes", 20, "refused", "united", NOW);
    noteListReply("flights", 25, "refused", "united", NOW);
    expect(listRows(NOW)).toBe(50);
  });
});

describe("a long list that keeps coming to nothing", () => {
  test("or that comes back shorter than 25 and short of the day costs four answers", async () => {
    service = { rows: schedule(1), fallsBackTo: 10 };
    for (let i = 0; i < LIST_BARREN_MAX; i++) expectOdds(await check(TODAY, "", `UA${300 + i}`));
    for (let i = 0; i < 3; i++) {
      expect((await check(TODAY, "", `UA${310 + i}`)).hasStarlink).toBe(true);
    }
    expect(limits()).toEqual([50, 50, 50, 50, 25, 25, 25]);
  });

  test("or that comes in a form we can't read costs four answers", async () => {
    service = { rows: schedule(1) };
    const changed = (change: object) => schedule(1).map((r) => ({ ...r, ...change }));
    const forms: Record<string, unknown> = {
      "no planes": changed({ aircraft: null }),
      "no airports": changed({ airport: null }),
      "no times": changed({ time: null }),
      "a row that is none": [null, ...schedule(1)],
      "not a list": { rows: schedule(1) },
    };
    for (const [form, data] of Object.entries(forms)) {
      resetListRows();
      resetFr24SlotClock();
      asked = [];
      const long = JSON.stringify({ result: { response: { data } } });
      const api = new FlightRadar24API(async (url: string) =>
        url.endsWith("limit=50") ? { status: 200, ok: true, body: long } : fetchList(url)
      );
      const at = utc("2026-12-24T12:00:00Z");
      const named: boolean[] = [];
      for (let i = 0; i < LIST_BARREN_MAX + 2; i++) {
        setSystemTime(new Date(Date.now() + 3000));
        const legs = await api.getFlightAssignments("UA225", at, { maxRetries: 0 }).catch(() => []);
        named.push(legs.some((l) => l.tail_number === PLANE));
      }
      expect([form, ...named]).toEqual([form, false, false, false, false, true, true]);
    }
  });

  test("a short list that reaches the day is no sign of it", () => {
    resetListRows();
    const few = schedule(1).slice(0, 20);
    for (let i = 0; i < 9; i++) {
      noteListReply("assignments", 50, few, "united", NOW, TODAY);
    }
    expect(listRows(NOW)).toBe(50);
  });

  test("only a list longer than 25 shows that long asks work", () => {
    const asksAfter = (rows: number) => {
      resetListRows();
      for (let i = 1; i < LIST_BARREN_MAX; i++) {
        noteListReply("assignments", 50, "failed", "united", NOW, TODAY);
      }
      noteListReply("assignments", 50, schedule(1).slice(0, rows), "united", NOW, TODAY);
      noteListReply("assignments", 50, "failed", "united", NOW, TODAY);
      return listRows(NOW);
    };
    expect(asksAfter(25)).toBe(25);
    expect(asksAfter(26)).toBe(50);
  });

  test("goes back to 25 after four in a row, not after one", () => {
    resetListRows();
    for (let i = 1; i < LIST_BARREN_MAX; i++) {
      noteListReply("assignments", 50, i % 2 ? "failed" : [], "united", NOW);
    }
    expect(listRows(NOW)).toBe(50);
    noteListReply("assignments", 50, schedule(1), "united", NOW);
    for (let i = 1; i < LIST_BARREN_MAX; i++) {
      noteListReply("assignments", 50, "failed", "united", NOW);
    }
    expect(listRows(NOW)).toBe(50);
    noteListReply("assignments", 50, [], "united", NOW);
    expect(listRows(NOW)).toBe(25);
  });

  test("comes back when the short list brings nothing either", () => {
    // Someone trying numbers that don't exist.
    resetListRows();
    for (let i = 0; i < LIST_BARREN_MAX; i++) {
      noteListReply("assignments", 50, [], "united", NOW);
    }
    expect(listRows(NOW)).toBe(25);
    noteListReply("assignments", 25, [], "united", NOW + 1);
    expect(listRows(NOW + 1)).toBe(50);
  });
});

describe("a number that doesn't fly on the day asked", () => {
  const SAID =
    "We find no UA225 on 2026-12-25. The schedule we read has it on 2026-12-24 and next on 2026-12-26, so 2026-12-25 may be a day it doesn't fly. We could be missing it: check the date and number with United.";
  beforeEach(() => {
    service.rows = schedule(1, [TOMORROW]);
  });

  test("the API says so with one new key, and gives no odds", async () => {
    expect(await check(TOMORROW)).toEqual({
      hasStarlink: null,
      confidence: "no_data",
      message: SAID,
      not_listed: { previous: "2026-12-24", next: "2026-12-26" },
      flights: [],
    });
    expect(asked).toHaveLength(1);
    // The days it does fly answer as ever.
    expect((await check(TODAY)).hasStarlink).toBe(true);
  });

  test("a partner's flight sold under our number is never said not to fly", async () => {
    expect(await check(TOMORROW, "", "UA6379")).toHaveProperty("not_listed");
    expect(await check(TOMORROW, "", "UA6380")).not.toHaveProperty("not_listed");
  });

  test("a leg asked for gets the same answer", async () => {
    const body = await check(TOMORROW, "&origin=RNO&destination=DEN");
    expect(body).toMatchObject({ message: SAID, leg: { match: "no_data", otherLegs: [] } });
    expect(body).not.toHaveProperty("prediction");
  });

  test("an assistant is told the same", async () => {
    const { text } = await mcpTool(createApp(db), UA, "check_flight", {
      flight_number: "UA225",
      date: TOMORROW,
    });
    expect(text).toContain(SAID);
    expect(text).not.toMatch(/\d%|probability/);
    expect(asked).toHaveLength(1);
  });

  test("the card names the days it does fly, and links them", async () => {
    const body = await check(TOMORROW);
    const ctx = {
      flightNumber: "UA225",
      date: TOMORROW,
      nowSec: NOW,
      daysOut: 1,
      airlineName: "United",
    } as unknown as AnswerContext;
    const answer = renderFlightAnswer(body as never, ctx);
    expect(answer).toMatchObject({
      headline: "We find no UA225 on Dec 25",
      tone: "unknown",
      firm: false,
    });
    expect(answer.html).toContain('href="/check-flight/UA225/2026-12-24"');
    expect(answer.html).toContain('href="/check-flight/UA225/2026-12-26"');
    expect(answer.html).toContain("may be a day it doesn't fly");
    expect(answer.html).toContain("check the date and number with United");
    expect(answer.html).not.toMatch(/\d%/);
  });

  test("several days off at once name the nearest day on each side", async () => {
    service.rows = schedule(1, ["2026-12-23", TODAY, TOMORROW, "2026-12-26"]);
    expect((await check(TOMORROW)).not_listed).toEqual({
      previous: "2026-12-22",
      next: "2026-12-27",
    });
  });

  test("a list cut to 25 that still passes the day counts", async () => {
    service.cap = 25;
    expect(await check(TOMORROW)).toHaveProperty("not_listed");
  });

  describe("anything newer or our own that says it flies outweighs the list", () => {
    const leg = {
      flight_number: "UA225",
      departure_airport: "RNO",
      arrival_airport: "DEN",
      departure_time: utc("2026-12-25T15:00:00Z"),
      arrival_time: utc("2026-12-25T17:00:00Z"),
    };
    /** One lookup that lists tomorrow's flight on this plane, two hours before the list drops it. */
    const seenEarlier = async (tail: string) => {
      const dropped = service.rows;
      const at = dropped.findIndex((r) => dayInList([r], TODAY).reach === "date");
      service.rows = dropped.toSpliced(at, 0, row("RNO", "DEN", leg.departure_time, tail));
      const body = await check(TOMORROW);
      expect(body).not.toHaveProperty("not_listed");
      service.rows = dropped;
      clock(NOW + 2 * HOUR);
      return body;
    };

    test("a plane put on it, then settled as not having Starlink", async () => {
      addPlane(db, "N37503", "Starlink", { aircraft: "Boeing 737 MAX 9" });
      addFleet(db, "N37503", "negative", {
        aircraftType: "Boeing 737 MAX 9",
        verifiedWifi: "Viasat",
      });
      updateFlights(db, "N37503", [leg]);
      const body = await check(TOMORROW);
      expect(body.hasStarlink).toBe(false);
      expect(body).not.toHaveProperty("not_listed");
    });

    test("a plane put on it after the list was read, while that read is still in use", async () => {
      expect(await check(TOMORROW)).toHaveProperty("not_listed");
      updateFlights(db, PLANE, [leg]);
      const body = await check(TOMORROW);
      expect(asked).toHaveLength(1);
      expect(body.hasStarlink).toBe(true);
      expect(body).not.toHaveProperty("not_listed");
    });

    test("a plane an earlier lookup saw on it, since taken off", async () => {
      expect((await seenEarlier(PLANE)).hasStarlink).toBe(true);
      db.query("DELETE FROM upcoming_flights").run();
      expectOdds(await check(TOMORROW));
      expect(asked).toHaveLength(2);
    });

    test("a plane an earlier lookup saw on it and couldn't read", async () => {
      await seenEarlier("not a tail");
      expect(db.query("SELECT 1 FROM flight_assignment_log").all()).toHaveLength(0);
      expectOdds(await check(TOMORROW));
      expect(asked).toHaveLength(2);
    });

    test("a newer lookup of the day after, while the older list is still in use", async () => {
      expect(await check(TOMORROW)).toHaveProperty("not_listed");
      // The flight is added, and has no plane yet.
      const at = service.rows.findIndex((r) => dayInList([r], TODAY).reach === "date");
      service.rows.splice(at, 0, row("RNO", "DEN", leg.departure_time));
      await check("2026-12-26");
      expectOdds(await check(TOMORROW));
      expect(asked).toHaveLength(2);
    });

    test("a row that flies beside old ones that don't, in the same reply", async () => {
      const old = row("RNO", "DEN", leg.departure_time, "N37504") as unknown as {
        status: unknown;
      };
      old.status = { text: "Canceled", generic: { status: { text: "canceled" } } };
      const at = service.rows.findIndex((r) => dayInList([r], TODAY).reach === "date");
      for (const both of [
        [old as unknown as Row, row("RNO", "DEN", leg.departure_time, PLANE)],
        [row("RNO", "DEN", leg.departure_time, PLANE), old as unknown as Row],
      ]) {
        resetFr24SlotClock();
        useFeed();
        const without = service.rows;
        service.rows = without.toSpliced(at, 0, ...both);
        const body = await check(TOMORROW);
        service.rows = without;
        expect(body.hasStarlink).toBe(true);
        expect(body).not.toHaveProperty("not_listed");
      }
    });
  });
});

describe("every other reply leaves the odds standing", () => {
  const cases: Array<[string, () => void]> = [
    [
      "a row that day with no plane",
      () => {
        service.rows = schedule(1, [TOMORROW]);
        const at = service.rows.findIndex((r) => dayInList([r], TODAY).reach === "date");
        service.rows.splice(at, 0, row("RNO", "DEN", utc("2026-12-25T15:00:00Z")));
      },
    ],
    [
      "a row that day with no destination",
      () => {
        service.rows = schedule(1, [TOMORROW]);
        const lost = row("RNO", "DEN", utc("2026-12-25T15:00:00Z"));
        (lost.airport as Record<string, unknown>).destination = null;
        service.rows.unshift(lost);
      },
    ],
    [
      "a row with no time",
      () => {
        service.rows = [...schedule(1, [TOMORROW]), row("RNO", "DEN", 0)];
      },
    ],
    [
      "a row with no scheduled time, expected the day after",
      () => {
        const late = row("RNO", "DEN", 0) as unknown as Record<string, Record<string, unknown>>;
        late.time.estimated = { departure: utc("2026-12-26T08:40:00Z"), arrival: null };
        service.rows = [...schedule(1, [TOMORROW]), late as unknown as Row];
      },
    ],
    [
      "a row from an airport we can't place",
      () => {
        service.rows = [...schedule(1, [TOMORROW]), row("QQQ", "DEN", NOW + DAY)];
      },
    ],
    [
      "only later days",
      () => {
        service.rows = schedule(1, [TOMORROW]).slice(0, 5);
      },
    ],
    [
      "only earlier days",
      () => {
        service.rows = schedule(1, [TOMORROW]).slice(11);
      },
    ],
    [
      "days in no order, which a cut could have left out of",
      () => {
        const [a, b, ...rest] = schedule(1, [TOMORROW]);
        service.rows = [a, rest[15], b, rest[16]];
      },
    ],
    [
      "days that jump once, over a cut that could hold this one",
      () => {
        // 30, 26, 28, 24, 22: the day before or after may have been cut with 25.
        const all = schedule(1, [TOMORROW]);
        service.rows = [6, 9, 7, 10, 12].map((i) => all[i]);
      },
    ],
    [
      "no rows",
      () => {
        service.rows = [];
      },
    ],
    [
      "a body with no list",
      () => {
        service.reply = { body: '{"errors":{"message":"limit"}}' };
      },
    ],
    [
      "a page instead of a list",
      () => {
        service.reply = { body: "<!DOCTYPE html>" };
      },
    ],
    [
      "a server error",
      () => {
        service.reply = { status: 503 };
      },
    ],
    [
      "a refusal",
      () => {
        service.reply = { status: 402 };
      },
    ],
    [
      "a reply that never comes",
      () => {
        service.reply = { throws: true };
      },
    ],
  ];
  for (const [name, set] of cases) {
    test(name, async () => {
      set();
      expectOdds(await check(TOMORROW));
      expect(asked).toHaveLength(1);
    });
  }
});

describe("the day a row is on", () => {
  test("is the local date where the flight leaves", () => {
    const at = (origin: string, time: string) => row(origin, "DEN", utc(time));
    const around = [at("SFO", "2026-12-28T20:00:00Z"), at("SFO", "2026-12-22T20:00:00Z")];
    const on = (r: Row) => dayInList([around[0], r, around[1]], TOMORROW).reach;
    // 11:30 PM on the 25th in San Francisco and in Honolulu, 00:30 on it in Guam.
    expect(on(at("SFO", "2026-12-26T07:30:00Z"))).toBe("date");
    expect(on(at("HNL", "2026-12-26T09:30:00Z"))).toBe("date");
    expect(on(at("GUM", "2026-12-24T14:30:00Z"))).toBe("date");
    // The same UTC day, and another local one.
    expect(on(at("SFO", "2026-12-25T07:30:00Z"))).toBe("gap");
    expect(on(at("GUM", "2026-12-25T14:30:00Z"))).toBe("gap");
  });

  test("a time or an airport that isn't one is no day, and breaks nothing", () => {
    const odd = [
      {},
      { airport: { origin: null }, time: {} },
      { airport: { origin: { code: { iata: 7 } } }, time: { scheduled: { departure: NOW } } },
      { airport: { origin: { code: { iata: "SFO" } } }, time: { scheduled: { departure: 1e18 } } },
      { airport: { origin: { code: { iata: "SFO" } } }, time: { scheduled: { departure: "x" } } },
    ];
    for (const r of odd) expect(dayInList([r], TODAY)).toEqual({ reach: "unplaced" });
    // Among days that would otherwise be a gap, it may be the day's own.
    const around = schedule(1, [TOMORROW]);
    expect(dayInList(around, TOMORROW).reach).toBe("gap");
    for (const r of odd) {
      expect(dayInList([...around, r], TOMORROW)).toEqual({ reach: "unplaced" });
    }
    expect(dayInList(around.slice(11), TOMORROW)).toEqual({ reach: "earlier" });
    expect(dayInList(around.slice(0, 5), TOMORROW)).toEqual({ reach: "later" });
  });
});

describe("what is asked, and the counter", () => {
  type Tags = Record<string, string>;
  const counted = async (run: () => Promise<unknown>): Promise<Tags[]> => {
    const spy = spyOn(metrics, "increment");
    try {
      await run();
      return spy.mock.calls
        .filter(([name]) => name === COUNTERS.FR24_LIST_REPLY)
        .map(([, tags]) => tags as Tags);
    } finally {
      spy.mockRestore();
    }
  };
  const api = () => {
    resetFr24SlotClock();
    return new FlightRadar24API(fetchList);
  };

  test("a lookup counts the rows, their order and whether they reach the day", async () => {
    const base = { type: "assignments", asked: "50", airline: "united" };
    const whole = { ...base, rows: "50", order: "latest_first" };
    expect(await counted(() => check(TODAY))).toEqual([{ ...whole, reach: "date" }]);
    service.cap = 25;
    expect(await counted(() => check(TOMORROW))).toEqual([
      { ...base, rows: "25", order: "latest_first", reach: "later" },
    ]);
    service = { rows: schedule(1, [TOMORROW]) };
    expect(await counted(() => check(TOMORROW, "", "UA226"))).toEqual([
      { ...base, rows: "26-49", order: "latest_first", reach: "gap" },
    ]);
    service.refusesOver = 25;
    expect(await counted(() => check(TOMORROW, "", "UA227"))).toEqual([
      { ...base, rows: "refused", order: "none", reach: "none" },
    ]);
  });

  test("a plane's own list is asked as before, and says if it was cut", async () => {
    service.rows = schedule(3);
    const seen = await counted(() => api().getUpcomingFlights(PLANE, { airlineCode: "UA" }));
    expect(asked[0]).toEndWith(`query=${PLANE}&fetchBy=reg&page=1&limit=25`);
    expect(seen).toMatchObject([{ type: "flights", asked: "25", rows: "25", reach: "ahead" }]);
    service.rows = [row("RNO", "DEN", 0), ...schedule(3).slice(0, 24)];
    expect(await counted(() => api().getUpcomingFlights(PLANE))).toMatchObject([
      { rows: "25", reach: "ahead" },
    ]);
    service.rows = schedule(3).slice(-20);
    expect(await counted(() => api().getUpcomingFlights(PLANE))).toMatchObject([
      { rows: "20", reach: "departed" },
    ]);
  });

  test("fleet discovery's look-up of a plane is counted as United's", async () => {
    service.rows = [];
    const plane = db.query("SELECT * FROM united_fleet WHERE tail_number = ?").get(PLANE);
    const standIn = api();
    const read = FlightRadar24API.prototype.getUpcomingFlights;
    const lookup = spyOn(FlightRadar24API.prototype, "getUpcomingFlights").mockImplementation(
      (...asks) => read.apply(standIn, asks)
    );
    try {
      const seen = await counted(() => verifyPlane(db, plane as FleetAircraft));
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(seen).toMatchObject([{ type: "flights", rows: "0", airline: "united" }]);
    } finally {
      lookup.mockRestore();
    }
  });

  test("a number's routes on a date reach the day; undated they are asked as before", async () => {
    const at = utc("2026-12-25T12:00:00Z");
    let routes: unknown[] = [];
    const seen = await counted(async () => {
      routes = await api().getFlightRoutes("UA225", at);
    });
    expect(routes).toHaveLength(3);
    expect(seen).toMatchObject([{ type: "routes", asked: "50", reach: "date" }]);
    await api().getFlightRoutes("UA225");
    expect(limits()).toEqual([50, 20]);
  });

  test("the lengths a list may be cut to stand alone", () => {
    const words = [0, 1, 19, 20, 24, 25, 26, 49, 50, 51].map(normalizeListRows);
    expect(words.join(" ")).toBe("0 1-19 1-19 20 21-24 25 26-49 26-49 50 over_50");
  });

  test("a list's order is read from its times", () => {
    const rows = schedule(1);
    expect(listOrder(rows)).toBe("latest_first");
    expect(listOrder([...rows].reverse())).toBe("earliest_first");
    expect(listOrder([rows[0], rows[2], rows[1]])).toBe("mixed");
    expect(listOrder(rows.slice(0, 1))).toBe("none");
  });
});
