/**
 * "Not in Qatar's published schedule" needs evidence. Qatar's site can answer
 * a read with nothing, for everything, for one airport, or from some call on,
 * and such an answer looks like a day without flights. These tests run the
 * real ingester hour by hour against a stand-in timetable that breaks in each
 * of those ways, and read the answers a visitor gets after every hour.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { type LegQuery, resolveFlightVerdict } from "../src/api/check-flight-core";
import { type QatarFlight, dohDateISO, type fetchByRoute } from "../src/api/qatar-status";
import { addDaysISO, qatarHistoryReason, qatarNoDataReason } from "../src/api/qatar-verdict";
import { getQatarPageReads, recordQatarFetchCoverage, setupTables } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { ingestQatarSchedule } from "../src/scripts/qatar-schedule-ingester";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb, makeSyntheticDb, mcpTool, utc } from "./helpers";

const HOUR = 3600;
const START = utc("2026-12-01T08:00:00Z");
/** Days of hourly reads take seconds, and more on a busy machine. */
const LONG = 60_000;
const NOT_SCHEDULED = "Not in Qatar's published schedule";

interface Timetabled {
  from: string;
  to: string;
  hourZ: number;
  /** UTC weekdays it flies; absent is daily. */
  days?: number[];
}

/** QR755 has DOH-ATL to itself and flies three days a week; DOH-LHR has five
 * a day; QR773 goes on from Sao Paulo to Buenos Aires. */
const TIMETABLE: Record<string, Timetabled[]> = {
  QR1: [{ from: "DOH", to: "LHR", hourZ: 5 }],
  QR3: [{ from: "DOH", to: "LHR", hourZ: 7 }],
  QR5: [{ from: "DOH", to: "LHR", hourZ: 11 }],
  QR7: [{ from: "DOH", to: "LHR", hourZ: 14 }],
  QR9: [{ from: "DOH", to: "LHR", hourZ: 20 }],
  QR2: [{ from: "LHR", to: "DOH", hourZ: 9 }],
  QR701: [{ from: "DOH", to: "JFK", hourZ: 6 }],
  QR755: [{ from: "DOH", to: "ATL", hourZ: 6, days: [1, 3, 5] }],
  QR773: [
    { from: "DOH", to: "GRU", hourZ: 4 },
    { from: "GRU", to: "EZE", hourZ: 20 },
  ],
};
const FLIGHTS = Object.keys(TIMETABLE);

const flies = (fn: string, date: string) => {
  const days = TIMETABLE[fn][0].days;
  return !days || days.includes(new Date(`${date}T00:00:00Z`).getUTCDay());
};

interface Call {
  origin: string;
  destination: string;
  date: string;
  /** Its place in the hour's read. */
  index: number;
  hour: number;
}
type Fault = (list: QatarFlight[], call: Call) => QatarFlight[] | null;

function timetable({ origin, destination, date }: Call): QatarFlight[] {
  const out: QatarFlight[] = [];
  for (const [fn, legs] of Object.entries(TIMETABLE)) {
    if (!flies(fn, date)) continue;
    // Like Qatar's, the page of the second leg's pair lists that leg alone.
    for (const leg of legs) {
      const onward = fn === "QR773" && leg.to === "EZE";
      if (leg.to !== destination || (onward ? "DOH" : leg.from) !== origin) continue;
      const dep = utc(`${date}T${String(leg.hourZ).padStart(2, "0")}:00:00Z`);
      out.push({
        flightNumber: fn.slice(2),
        carrier: "QR",
        mktFlightNumber: fn.slice(2),
        equipmentCode: "351",
        departureAirport: leg.from,
        arrivalAirport: leg.to,
        flightStatus: "SCHEDULED",
        scheduledDeparture: dep,
        scheduledArrival: dep + 4 * HOUR,
      });
    }
  }
  return out;
}

/** Qatar's site and our reader of it, an hour at a time. */
class World {
  hour = 0;
  constructor(readonly db: Database = makeSyntheticDb()) {}
  get now() {
    return START + this.hour * HOUR;
  }
  /** The date `days` from Doha's today. */
  day(days: number) {
    return addDaysISO(dohDateISO(this.now), days);
  }
  async read(fault: Fault = (l) => l, hours = 1) {
    this.hour += hours;
    let index = 0;
    const fetchRoute = (async (origin: string, destination: string, date: string) => {
      const call = { origin, destination, date, index: index++, hour: this.hour };
      return fault(timetable(call), call);
    }) as unknown as typeof fetchByRoute;
    // The clock runs on within a read, as pages of one route are told apart by it.
    let ms = this.now * 1000;
    return ingestQatarSchedule(this.db, fetchRoute, undefined, {
      clock: () => {
        ms += 100;
        return ms;
      },
      delayMs: 0,
    });
  }
  /** A long stretch, read every `every` hours to keep the test short. On an hourly
   * read a date two or more days off comes round every five. */
  async reads(hours: number, fault?: Fault, every = 1) {
    for (let i = 0; i < hours; i += every) await this.read(fault, every);
  }
  /** Hour by hour until the page of `to` on `date` has been asked for `times`
   * times, however often the reader asks for a page. */
  async readPage(to: string, date: string, fault: Fault, times = 1) {
    let asked = 0;
    const counted: Fault = (l, c) => {
      if (c.destination === to && c.date === date) asked++;
      return fault(l, c);
    };
    for (let h = 0; asked < times; h++) {
      if (h > 48) throw new Error(`${to} on ${date} was asked for ${asked} times`);
      await this.read(counted);
    }
  }
  verdict(fn: string, date: string, leg?: LegQuery) {
    return resolveFlightVerdict(
      AIRLINES.QR,
      createReaderFactory(this.db)("QR"),
      fn,
      date,
      // Past the read's own last moment.
      { now: this.now + 600, lookupTail: null, ...(leg ? { leg } : {}) }
    );
  }
  async says(fn: string, date: string, leg?: LegQuery): Promise<string> {
    const v = await this.verdict(fn, date, leg);
    if (v.kind === "qatar") return v.reason;
    if (v.kind === "qatar_no_data") return qatarNoDataReason(v);
    if (v.kind === "qatar_history") return qatarHistoryReason(v);
    throw new Error(v.kind);
  }
  /** What is wrongly said not to be scheduled, of every flight and date. */
  async wrong(): Promise<string[]> {
    const out: string[] = [];
    for (let d = 0; d <= 6; d++) {
      for (const fn of FLIGHTS) {
        const date = this.day(d);
        if (flies(fn, date) && (await this.says(fn, date)).startsWith(NOT_SCHEDULED)) {
          out.push(`hour ${this.hour}: ${fn} on ${date}`);
        }
      }
    }
    return out;
  }
  /** A date in the next five days that QR755 doesn't fly. */
  offDay() {
    for (let d = 2; d <= 5; d++) if (!flies("QR755", this.day(d))) return this.day(d);
    throw new Error("none");
  }
}

/** A day of good reads, made once and copied. */
let firstDay: Promise<Uint8Array> | undefined;
async function readWorld(): Promise<World> {
  firstDay ??= (async () => {
    const first = new World();
    await first.reads(24);
    return first.db.serialize();
  })();
  const w = new World(Database.deserialize(await firstDay));
  w.hour = 24;
  return w;
}

const EMPTY: Fault = () => [];

describe("a site that answers as it should", () => {
  test(
    "a day the route has no flight reads as not scheduled, at every hour",
    async () => {
      const w = await readWorld();
      for (let h = 0; h < 15; h++) {
        await w.read(undefined, 2);
        for (let d = 0; d <= 5; d++) {
          const date = w.day(d);
          const said = await w.says("QR755", date);
          if (flies("QR755", date)) expect(said, `${w.hour} ${date}`).toStartWith("Scheduled ");
          else expect(said, `${w.hour} ${date}`).toStartWith(NOT_SCHEDULED);
        }
      }
    },
    LONG
  );

  test(
    "a flight gone from a page that lists the others is not scheduled once it is read",
    async () => {
      const w = await readWorld();
      const date = w.day(1);
      const withoutQR3: Fault = (l, c) =>
        c.date === date ? l.filter((f) => f.flightNumber !== "3") : l;
      await w.readPage("LHR", date, withoutQR3);
      expect(await w.says("QR3", date)).toStartWith(NOT_SCHEDULED);
      expect(await w.says("QR1", date)).toStartWith("Scheduled ");
    },
    LONG
  );

  test(
    "the only flight of a page gone: its plane stays for one more read, then not scheduled",
    async () => {
      const w = await readWorld();
      const date = w.day(1);
      const gone: Fault = (l, c) => (c.date === date && c.destination === "JFK" ? [] : l);
      await w.readPage("JFK", date, gone);
      expect(await w.says("QR701", date)).toStartWith("Scheduled ");
      await w.readPage("JFK", date, gone);
      expect(await w.says("QR701", date)).toStartWith(NOT_SCHEDULED);
    },
    LONG
  );
});

describe("a site that answers with nothing", () => {
  test(
    "for everything: no flight is said to be unscheduled, in five days",
    async () => {
      const w = await readWorld();
      const wrong: string[] = [];
      for (let h = 0; h < 120; h += 3) {
        const s = await w.read(EMPTY, 3);
        // The days QR755 doesn't fly were found empty before, and are now again.
        expect(s.pages_doubted).toBeGreaterThan(0.95 * s.routes_attempted - 1);
        wrong.push(...(await w.wrong()));
      }
      expect(wrong).toEqual([]);
    },
    LONG
  );

  test(
    "what we read before stands for a day and a half, and then we say when that was",
    async () => {
      const w = await readWorld();
      const lastGood = "December 2, 2026";
      const date = w.day(4);
      const off = w.offDay();
      await w.reads(12, EMPTY, 3);
      expect(await w.says("QR1", date)).toStartWith("Scheduled ");
      expect(await w.says("QR755", off)).toStartWith(NOT_SCHEDULED);
      await w.reads(36, EMPTY);
      for (const [fn, on] of [
        ["QR1", date],
        ["QR755", off],
      ]) {
        const v = await w.verdict(fn, on);
        expect(v.kind, fn).toBe("qatar_history");
        if (v.kind === "qatar_history") expect(v.grade).toBe("low");
        expect(await w.says(fn, on), fn).toContain(
          `We last got Qatar's full schedule for this date on ${lastGood}, so we don't know what it has scheduled now.`
        );
      }
      // The first good read puts both right, whichever date it reaches first.
      await w.reads(15);
      expect(await w.says("QR1", date)).toStartWith("Scheduled ");
      expect(await w.says("QR755", off)).toStartWith(NOT_SCHEDULED);
    },
    LONG
  );

  test(
    "for one airport: its flights are not called unscheduled, the others answer as before",
    async () => {
      const w = await readWorld();
      const noLondon: Fault = (l, c) => (c.origin === "LHR" || c.destination === "LHR" ? [] : l);
      for (let h = 0; h < 72; h += 3) {
        await w.read(noLondon, 3);
        expect(await w.wrong()).toEqual([]);
      }
      const date = w.day(3);
      expect(await w.says("QR1", date)).toContain("so we don't know what it has scheduled now");
      expect(await w.says("QR701", date)).toStartWith("Scheduled ");
      expect(await w.says("QR755", w.offDay())).toStartWith(NOT_SCHEDULED);
    },
    LONG
  );

  test(
    "from some call of a read on, wherever that is, and for as long as it lasts",
    async () => {
      // DOH-JFK, DOH-ATL and DOH-LHR are read at calls 0-2, 48-50 and 72-74.
      for (const from of [1, 49, 73, 200]) {
        const w = await readWorld();
        const broken: Fault = (l, c) => (c.hour > 25 || c.index >= from ? [] : l);
        for (let h = 0; h < 4; h++) {
          await w.read(broken);
          expect(await w.wrong(), `from call ${from}`).toEqual([]);
        }
        // It answers again, and breaks off at the same place.
        await w.read();
        await w.read((l, c) => (c.index >= from ? [] : l));
        expect(await w.wrong(), `again from call ${from}`).toEqual([]);
      }
    },
    LONG
  );

  test(
    "with lists that stop after the first flight: the dates we knew keep theirs for a day",
    async () => {
      const w = await readWorld();
      for (let h = 0; h < 24; h++) {
        await w.read((l) => l.slice(0, 1));
        expect(await w.wrong()).toEqual([]);
      }
    },
    LONG
  );

  test(
    "a day that really lost most of its flights is believed on the second read",
    async () => {
      const w = await readWorld();
      const date = w.day(1);
      const cut: Fault = (l, c) => (c.date === date && c.destination === "LHR" ? l.slice(0, 1) : l);
      await w.readPage("LHR", date, cut);
      expect(await w.says("QR5", date)).toStartWith("Scheduled ");
      await w.readPage("LHR", date, cut);
      expect(await w.says("QR5", date)).toStartWith(NOT_SCHEDULED);
      expect(await w.says("QR1", date)).toStartWith("Scheduled ");
    },
    LONG
  );

  test(
    "with flights that carry nothing we can read",
    async () => {
      const w = await readWorld();
      const reshaped: Fault = (l) =>
        l.map((f) => ({ ...f, flightNumber: "", scheduledDeparture: null }));
      await w.reads(3, reshaped);
      expect(await w.wrong()).toEqual([]);
    },
    LONG
  );

  test(
    "no answer at all for two days: an old read is no evidence either",
    async () => {
      const w = await readWorld();
      const off = w.offDay();
      await w.reads(48, () => null);
      expect(await w.says("QR755", off)).toContain(
        "We last got Qatar's full schedule for this date on December 2, 2026"
      );
    },
    LONG
  );
});

describe("a server that starts with an empty table", () => {
  test(
    "an empty site: we haven't seen the flight, and don't say it isn't scheduled",
    async () => {
      const w = new World();
      await w.reads(8, EMPTY);
      for (let d = 0; d <= 6; d++) {
        expect(await w.says("QR1", w.day(d))).toStartWith("We haven't observed QR1");
      }
    },
    LONG
  );

  test(
    "a good site: nothing wrong is said from the first hour, and off days settle",
    async () => {
      const w = new World();
      for (let h = 0; h < 16; h++) {
        await w.read();
        expect(await w.wrong()).toEqual([]);
      }
      expect(await w.says("QR755", w.offDay())).toStartWith(NOT_SCHEDULED);
    },
    LONG
  );

  test(
    "a site that goes empty in the first read: no page's first word is taken",
    async () => {
      const w = new World();
      await w.read((l, c) => (c.index > 72 ? [] : l));
      expect(await w.wrong()).toEqual([]);
      const v = await w.verdict("QR1", w.day(1));
      expect(v.kind).toBe("qatar_history");
      expect(await w.says("QR1", w.day(1))).toContain(
        "Qatar's site hasn't given us a full schedule for this date"
      );
    },
    LONG
  );
});

describe("a leg of a flight that goes on", () => {
  const onward = { origin: "GRU", destination: "EZE" };

  test(
    "its page came back empty: we don't say the flight doesn't operate it",
    async () => {
      const w = new World();
      // Buenos Aires stops answering after two days, before this date was out.
      await w.reads(48, undefined, 3);
      await w.reads(72, (l, c) => (c.destination === "EZE" ? [] : l), 3);
      const date = w.day(4);
      expect(await w.says("QR773", date)).toStartWith("Scheduled ");
      expect(await w.says("QR773", date, onward)).not.toContain("doesn't operate");
      // A leg it never flies needs no page to be told.
      expect(await w.says("QR773", date, { origin: "LHR" })).toContain("doesn't operate from LHR");
    },
    LONG
  );

  test(
    "its page is good and the leg isn't there: it doesn't operate",
    async () => {
      const w = await readWorld();
      const date = w.day(1);
      const gone: Fault = (l, c) => (c.date === date && c.destination === "EZE" ? [] : l);
      await w.readPage("EZE", date, gone, 2);
      expect(await w.says("QR773", date, onward)).toContain("doesn't operate GRU→EZE on this date");
    },
    LONG
  );
});

test("rows read before the columns existed keep what they proved", () => {
  const db = makeFreshDb();
  recordQatarFetchCoverage(db, "DOH", "LHR", "2026-12-03", START);
  db.exec("ALTER TABLE qatar_fetch_coverage DROP COLUMN good_at");
  db.exec("ALTER TABLE qatar_fetch_coverage DROP COLUMN thin_at");
  setupTables(db);
  const page = { origin: "DOH", destination: "LHR" };
  expect(getQatarPageReads(db, [page], ["2026-12-03"]).get("DOH-LHR-2026-12-03")).toEqual(
    {
      fetchedAt: START,
      goodAt: START,
    },
    LONG
  );
});

describe("every door a visitor or an assistant comes through", () => {
  const hub = SITES.airline.canonicalHost;
  afterEach(() => setSystemTime());

  test(
    "says we don't know after an empty site, and not scheduled after a good one",
    async () => {
      const w = new World(makeFreshDb());
      await w.reads(24, undefined, 3);
      const date = w.day(4);
      const off = w.offDay();
      const ask = async (fn: string, on: string) => {
        setSystemTime(new Date((w.now + 600) * 1000));
        const app = createApp(w.db);
        const query = `flight_number=${fn}&date=${on}`;
        const any = await jsonOf(app, `/api/check-any-flight?${query}`, hub);
        const own = await jsonOf(app, `/api/check-flight?${query}`, "qatarstarlinktracker.com");
        const args = { flight_number: fn, date: on };
        const check = await mcpTool(app, hub, "check_flight", args);
        const predict = await mcpTool(app, hub, "predict_flight_starlink", args);
        return { any, own, texts: [any.reason, own.reason, check.text, predict.text] };
      };
      for (const text of (await ask("QR755", off)).texts) expect(text).toContain(NOT_SCHEDULED);

      await w.reads(48, EMPTY, 3);
      for (const [fn, on] of [
        ["QR1", date],
        ["QR755", off],
      ]) {
        const { any, own, texts } = await ask(fn, on);
        for (const text of texts) {
          expect(text).not.toContain(NOT_SCHEDULED);
          expect(text).toContain("so we don't know what it has scheduled now");
        }
        for (const body of [any, own]) {
          expect(body.hasStarlink).toBeNull();
          expect(["low", "none"]).toContain(body.confidence);
          expect(body.flights).toEqual([]);
        }
      }
    },
    LONG
  );
});
