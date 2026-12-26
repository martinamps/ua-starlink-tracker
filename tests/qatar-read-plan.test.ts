/**
 * Which pages an hourly Qatar read asks for (src/scripts/qatar-read-plan.ts).
 * It asked 9,216 times a day until December 2026. These hold what replaced
 * that: at most half of it on any day and about a third on an ordinary one,
 * with the flights that leave soonest still read every couple of hours.
 */

import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { QatarFlight, RouteCall, fetchByRoute } from "../src/api/qatar-status";
import { getMeta, getQatarFetchCoverage, recordQatarFetchCoverage } from "../src/database/database";
import { readerStatus } from "../src/database/reader-hold";
import { readSourceState } from "../src/database/source-health";
import { MAX_CALLS_PER_READ, planQatarRead, qatarPageDue } from "../src/scripts/qatar-read-plan";
import {
  ROUTES,
  ingestQatarSchedule,
  startQatarScheduleIngester,
} from "../src/scripts/qatar-schedule-ingester";
import { airportLocalDate } from "../src/utils/airport-tz";
import { makeSyntheticDb } from "./helpers";

// Days of reads each, near five seconds on Bun 1.3.13, the usual limit.
setDefaultTimeout(30_000);

const H = 3600;
const sec = (iso: string) => Date.parse(iso) / 1000;
const ASKED_A_DAY_BEFORE = 9216;

type Page = { origin: string; destination: string; date: string };
const keyOf = (p: Page) => `${p.origin}-${p.destination}-${p.date}`;

describe("when a page is read again", () => {
  const NOW = sec("2026-12-10T09:00:00Z");
  const page: Page = { origin: "DOH", destination: "LHR", date: "2026-12-10" };
  const leg = (departure_time: number, flight_status = "SCHEDULED") => ({
    fetch_origin: "DOH",
    fetch_destination: "LHR",
    fetch_date: page.date,
    departure_time,
    flight_status,
  });
  /** Hours from the last read to the next. */
  const wait = (legs: ReturnType<typeof leg>[], fetchedAt = NOW) => {
    const due = qatarPageDue(page, fetchedAt, legs, NOW);
    return due === null ? null : (due.at - fetchedAt) / H;
  };

  test.each([
    [0.5, 2],
    [6, 2],
    [12, 4],
    [24, 8],
    [36, 12],
    [140, 12],
  ])("a flight leaving in %p h: after %p h", (lead, hours) => {
    expect(wait([leg(NOW + lead * H)])).toBeCloseTo(hours, 5);
  });

  test("several flights a day: the next one to leave sets the pace", () => {
    expect(wait([leg(NOW - 5 * H, "DEPARTED"), leg(NOW + 12 * H), leg(NOW + 3 * H)])).toBe(2);
  });

  test("the last flight left: once more two hours later, then never", () => {
    const left = NOW - 3 * H;
    const before = left - H;
    expect(qatarPageDue(page, before, [leg(left)], NOW)?.at).toBe(left + 2 * H);
    expect(qatarPageDue(page, NOW, [leg(left, "DEPARTED")], NOW)).toBeNull();
    expect(qatarPageDue(page, NOW, [leg(left, "CANCELLED")], NOW)).toBeNull();
  });

  test("one Qatar still shows as not departed is asked again for a day, no longer", () => {
    expect(wait([leg(NOW - 3 * H, "DELAYED")])).toBe(6);
    expect(qatarPageDue(page, NOW - 7 * H, [leg(NOW - 24 * H, "DELAYED")], NOW)).toBeNull();
  });

  test("no flight that day: every 12 h, until the day is over at the origin", () => {
    expect(wait([])).toBe(12);
    const lax = { origin: "LAX", destination: "DOH", date: "2026-12-10" };
    // Midnight in Los Angeles is 08:00 UTC.
    const late = sec("2026-12-11T07:59:00Z");
    expect(qatarPageDue(lax, NOW, [], late)).not.toBeNull();
    expect(qatarPageDue(lax, NOW, [], late + 120)).toBeNull();
    expect(qatarPageDue(lax, null, [], late)).not.toBeNull();
    expect(qatarPageDue(lax, null, [], late + 120)).toBeNull();
  });
});

/** Qatar on a moving clock: every route but two has a flight at a quarter past
 * some hour, and every third route a second one, twelve hours on. */
function standIn(db: Database, start: string) {
  let now = Date.parse(start);
  const asked: Array<{ page: string; at: number }> = [];
  const flightsOf = (page: Page) => {
    const i = ROUTES.findIndex(([o, d]) => o === page.origin && d === page.destination);
    if ([page.origin, page.destination].some((a) => a === "PEK" || a === "EZE")) return [];
    const day = sec(`${page.date}T00:00:00Z`);
    const times = [-1, 0, 1].flatMap((d) =>
      (i % 3 === 0 ? [0, 12] : [0]).map((h) => day + d * 24 * H + ((i * 7) % 12) * H + h * H + 900)
    );
    return times
      .filter((t) => airportLocalDate(page.origin, t) === page.date)
      .map((t) => ({
        fn: String(1 + i * 2 + (new Date(t * 1000).getUTCHours() >= 12 ? 1 : 0)),
        t,
      }));
  };
  let fails: (page: Page) => boolean = () => false;
  let failure: "lost" | "not found" | "error message" = "not found";
  let drops: () => boolean = () => false;
  let requests = 0;
  let empty = false;
  const fetch = (async (
    origin: string,
    destination: string,
    date: string,
    _site?: string,
    call?: RouteCall
  ) => {
    now += 500;
    requests++;
    const page = { origin, destination, date };
    asked.push({ page: keyOf(page), at: now / 1000 });
    if (fails(page)) {
      if (call && failure === "error message") call.answered = true;
      if (call && failure === "lost" && !call.once) {
        call.retries = 2;
        requests += 2;
        now += 15_000;
      }
      return null;
    }
    // As fetchByRoute does: a lost request is made again, twice at most.
    for (let tries = call?.once ? 1 : 3; drops(); requests++, now += 2000) {
      if (--tries === 0) return null;
      if (call) call.retries++;
    }
    if (call) call.answered = true;
    if (empty) return [];
    return flightsOf(page).map(
      ({ fn, t }): QatarFlight => ({
        flightNumber: fn,
        carrier: "QR",
        mktFlightNumber: fn,
        equipmentCode: "359",
        departureAirport: origin,
        arrivalAirport: destination,
        flightStatus: t < now / 1000 ? "DEPARTED" : "SCHEDULED",
        scheduledDeparture: t,
        scheduledArrival: t + 7 * H,
      })
    );
  }) as unknown as typeof fetchByRoute;
  const hourly = Date.parse(start);
  let hour = 0;
  /** One read on the hour; how many calls it made. */
  const read = async () => {
    now = hourly + hour++ * H * 1000;
    const before = asked.length;
    const stats = await ingestQatarSchedule(db, fetch, undefined, { clock: () => now, delayMs: 0 });
    return { calls: asked.length - before, stats };
  };
  return {
    asked,
    read,
    flightsOf,
    now: () => now / 1000,
    skipHours: (n: number) => {
      hour += n;
    },
    answerEmpty: (on: boolean) => {
      empty = on;
    },
    failWhen: (f: (page: Page) => boolean, how: typeof failure = "not found") => {
      fails = f;
      failure = how;
    },
    /** Loses requests one by one, at random but the same on every run. */
    dropShare: (share: number) => {
      let seed = 11;
      drops = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647 < share;
      };
    },
    requests: () => requests,
  };
}

/** A database and a site with three good days of hourly reads behind them.
 * They are read once and copied: replaying them for each test took most of
 * this file's time. */
let goodDays: Promise<Buffer> | undefined;
async function afterGoodDays() {
  const start = "2026-12-10T17:49:55Z";
  goodDays ??= (async () => {
    const db = makeSyntheticDb();
    const q = standIn(db, start);
    for (let h = 0; h < 3 * 24; h++) await q.read();
    const copy = db.serialize();
    db.close();
    return copy;
  })();
  const db = Database.deserialize(await goodDays);
  const q = standIn(db, start);
  q.skipHours(3 * 24);
  return { db, q };
}

describe("ten days of reads", () => {
  test.each(["2026-12-10T17:49:55Z", "2026-12-28T02:10:00Z"])(
    "from %s: about a third of the calls, and no answer rests on an old read",
    async (start) => {
      const db = makeSyntheticDb();
      const q = standIn(db, start);
      const perHour: number[] = [];
      for (let h = 0; h < 10 * 24; h++) perHour.push((await q.read()).calls);

      expect(Math.max(...perHour)).toBeLessThanOrEqual(MAX_CALLS_PER_READ);
      expect(MAX_CALLS_PER_READ * 24).toBe(ASKED_A_DAY_BEFORE / 2);
      for (let day = 3; day < 10; day++) {
        const calls = perHour.slice(day * 24, day * 24 + 24).reduce((a, b) => a + b, 0);
        expect(calls).toBeGreaterThan(1000);
        expect(calls).toBeLessThan(ASKED_A_DAY_BEFORE / 3);
      }

      const readsOf = new Map<string, number[]>();
      for (const { page, at } of q.asked) {
        const reads = readsOf.get(page);
        if (reads) reads.push(at);
        else readsOf.set(page, [at]);
      }
      // The flights of three middle days, each looked up every hour of its
      // last four days: how old is the read its answer rests on?
      const from = sec(start) + 6 * 24 * H;
      let flights = 0;
      let lastHours = 0;
      let waitedAnHour = 0;
      for (const [origin, destination] of ROUTES) {
        for (let d = 0; d < 3; d++) {
          const date = new Date((from + d * 24 * H) * 1000).toISOString().slice(0, 10);
          const page = { origin, destination, date };
          const reads = readsOf.get(keyOf(page)) ?? [];
          for (const { t } of q.flightsOf(page)) {
            flights++;
            for (let lead = 1; lead <= 4 * 24; lead++) {
              const at = t - lead * H;
              const last = Math.max(...reads.filter((r) => r <= at));
              if (lead <= 5) {
                lastHours++;
                if ((at - last) / H > 2.1) waitedAnHour++;
              }
              const oldest = lead <= 5 ? 2.5 : lead <= 24 ? 9.1 : 14.1;
              expect([keyOf(page), lead, (at - last) / H <= oldest]).toEqual([
                keyOf(page),
                lead,
                true,
              ]);
            }
            // And read once more after it left: what flew goes on record.
            expect(reads.some((r) => r > t + H)).toBe(true);
          }
        }
      }
      expect(flights).toBeGreaterThan(300);
      // Two hours mean two: a page read a minute into its hour is due at the
      // second hour after, not the third, nor behind a new date's pages.
      expect(waitedAnHour / lastHours).toBeLessThan(0.03);
      db.close();
    },
    60_000
  );

  test("a flight home that leaves after Doha's midnight is read to the end", async () => {
    const db = makeSyntheticDb();
    const q = standIn(db, "2026-12-10T17:49:55Z");
    for (let h = 0; h < 5 * 24; h++) await q.read();
    // The Doha date turns at 21:00 UTC; Los Angeles has 11 more hours of its own.
    const page = { origin: "LAX", destination: "DOH", date: "2026-12-14" };
    const last = Math.max(...q.flightsOf(page).map((f) => f.t));
    expect(last).toBeGreaterThan(sec("2026-12-14T21:00:00Z"));
    const reads = q.asked.filter((c) => c.page === keyOf(page)).map((c) => c.at);
    expect(last - Math.max(...reads.filter((r) => r <= last))).toBeLessThan(3.1 * H);
    db.close();
  });
});

describe("while Qatar's site gives nothing", () => {
  const settled = async () => {
    const { db, q } = await afterGoodDays();
    const day = async () => {
      let calls = 0;
      for (let h = 0; h < 24; h++) calls += (await q.read()).calls;
      return calls;
    };
    return { db, q, day };
  };

  test("it drops every connection: one read finds out, then one page an hour, then one a day", async () => {
    const { db, q, day } = await settled();
    q.failWhen(() => true);
    expect((await q.read()).calls).toBe(15);
    expect(await day()).toBeLessThanOrEqual(5 + 1);
    expect(await day()).toBeLessThanOrEqual(2);
    db.close();
  });

  test("it drops all but a read's first calls: short reads come down to the daily try too", async () => {
    const { db, q } = await settled();
    let left = 0;
    q.failWhen(() => --left < 0);
    const calls: number[] = [];
    for (let h = 0; h < 24; h++) {
      left = 50;
      calls.push((await q.read()).calls);
    }
    expect(readerStatus(db, "qatar_schedule").state).toBe("paused");
    // A quiet hour's read can end before the silence is long enough to count;
    // what it missed makes the next one longer.
    expect(calls.reduce((a, b) => a + b, 0)).toBeLessThan(700);
    db.close();
  });

  test.each([
    [0.8, 200, "paused"],
    [2 / 3, 200, "paused"],
    [1 / 3, 4000, "reading"],
    [0.1, 3500, "reading"],
  ])(
    "it drops %p of the requests, here and there: under %p a day, retries and all, and %s",
    async (share, most, state) => {
      const { db, q, day } = await settled();
      q.dropShare(share);
      for (let d = 0; d < 3; d++) {
        const before = q.requests();
        await day();
        expect(q.requests() - before).toBeLessThan(most);
      }
      expect(readerStatus(db, "qatar_schedule").state).toBe(state as "paused" | "reading");
      db.close();
    }
  );

  test.each([1, 0.8, 0.5, 0.2])(
    "a bad four hours, %p of the requests lost, pause nobody: the reads after them are whole",
    async (share) => {
      const { db, q } = await settled();
      q.dropShare(share);
      for (let h = 0; h < 4; h++) await q.read();
      q.dropShare(0);
      const { stats } = await q.read();
      expect(stats).toMatchObject({ outcome: "success", routes_failed: 0, breaker_tripped: false });
      expect(readerStatus(db, "qatar_schedule")).toMatchObject({ state: "reading", silentRuns: 0 });
      db.close();
    }
  );

  test("where a third is lost, the flights about to leave are still read", async () => {
    const { db, q, day } = await settled();
    q.dropShare(1 / 3);
    await day();
    const from = q.now();
    await day();
    const ages: number[] = [];
    for (const [origin, destination] of ROUTES) {
      for (const date of ["2026-12-14", "2026-12-15"]) {
        const page = { origin, destination, date };
        const reads = q.asked.filter((c) => c.page === keyOf(page)).map((c) => c.at);
        for (const { t } of q.flightsOf(page)) {
          if (t < from || t > q.now()) continue;
          ages.push((t - Math.max(...reads.filter((r) => r <= t))) / H);
        }
      }
    }
    expect(ages.length).toBeGreaterThan(100);
    expect(Math.max(...ages)).toBeLessThan(8);
    db.close();
  });

  test("it answers empty: each read stops early, and a day holds far fewer calls than a good one", async () => {
    const { db, q, day } = await settled();
    const good = await day();
    q.answerEmpty(true);
    const { calls, stats } = await q.read();
    expect(stats.breaker_tripped).toBe(true);
    expect(calls).toBeLessThan(40);
    expect(await day()).toBeLessThan(good / 3);
    db.close();
  });

  test("it answers empty for an hour: the pages it emptied are read again as soon as any other", async () => {
    const { db, q } = await settled();
    q.answerEmpty(true);
    const from = q.asked.length;
    await q.read();
    const emptied = new Set(q.asked.slice(from).map((c) => c.page));
    const since = q.now();
    q.answerEmpty(false);
    for (let h = 0; h < 4; h++) await q.read();
    const again = new Set(q.asked.slice(from + emptied.size).map((c) => c.page));
    let soon = 0;
    for (const [origin, destination] of ROUTES) {
      for (const date of ["2026-12-13", "2026-12-14"]) {
        const page = { origin, destination, date };
        if (!emptied.has(keyOf(page))) continue;
        const next = q.flightsOf(page).find((f) => f.t > since);
        if (!next || next.t - since > 12 * H || next.t - since < 4 * H) continue;
        soon++;
        expect([keyOf(page), again.has(keyOf(page))]).toEqual([keyOf(page), true]);
      }
    }
    expect(soon).toBeGreaterThan(0);
    db.close();
  });
});

describe("while Qatar's site fails on a few routes only", () => {
  test.each(["lost", "not found", "error message"] as const)(
    "a dozen directions that fail every time (%s) cost the others nothing",
    async (how) => {
      const { db, q } = await afterGoodDays();
      const bad = new Set(ROUTES.slice(20, 32).map((r) => r.join("-")));
      const isBad = (p: Omit<Page, "date">) => bad.has(`${p.origin}-${p.destination}`);
      q.failWhen(isBad, how);
      const before = q.requests();
      for (let h = 0; h < 3 * 24; h++) await q.read();
      expect(readerStatus(db, "qatar_schedule").state).toBe("reading");
      expect(q.requests() - before).toBeLessThan(3 * 3600);

      const dates = [0, 1, 2, 3, 4].map((d) =>
        new Date((q.now() + d * 24 * H) * 1000).toISOString().slice(0, 10)
      );
      const pairs = ROUTES.map(([origin, destination]) => ({ origin, destination }));
      const read = getQatarFetchCoverage(db, pairs, dates);
      let pages = 0;
      for (const pair of pairs.filter((p) => !isBad(p))) {
        for (const date of dates) {
          const page = { ...pair, date };
          if (!q.flightsOf(page).some((f) => f.t > q.now())) continue;
          pages++;
          const age = (q.now() - (read.get(keyOf(page)) ?? 0)) / H;
          expect([keyOf(page), age < 14.1]).toEqual([keyOf(page), true]);
        }
      }
      expect(pages).toBeGreaterThan(400);

      // And once the site answers for them, they are read within half a day.
      q.failWhen(() => false);
      const from = q.asked.length;
      for (let h = 0; h < 13; h++) await q.read();
      const again = new Set(q.asked.slice(from).map((c) => c.page));
      for (const pair of pairs.filter(isBad)) {
        const page = { ...pair, date: dates[2] };
        expect([keyOf(page), again.has(keyOf(page))]).toEqual([keyOf(page), true]);
      }
      db.close();
    },
    30_000
  );

  /** Three good days, then `days` more in which `n` directions, from the
   * `from`th on, fail in the hours that `when` names. */
  const withFailing = async (n: number, when: (hour: number) => boolean, days = 4, from = 20) => {
    const { db, q } = await afterGoodDays();
    const bad = new Set(ROUTES.slice(from, from + n).map((r) => r.join("-")));
    for (let h = 0; h < days * 24; h++) {
      q.failWhen((p) => when(h) && bad.has(`${p.origin}-${p.destination}`), "lost");
      await q.read();
      if (readerStatus(db, "qatar_schedule").state !== "reading") break;
    }
    return { db, q };
  };

  test.each([
    ["fail by day and answer by night", 12, (h: number) => h % 24 < 12],
    ["fail by day and answer by night", 24, (h: number) => h % 24 < 12],
    ["fail every other hour", 24, (h: number) => h % 2 === 0],
    ["fail every time", 24, () => true],
  ])("directions that %s, %p of them, pause nobody", async (_what, n, when) => {
    for (const from of [20, 50]) {
      const { db } = await withFailing(n, when, 3, from);
      expect([from, readerStatus(db, "qatar_schedule").state]).toEqual([from, "reading"]);
      db.close();
    }
  });

  test("within one read, a direction's second failing page doesn't count", async () => {
    const db = makeSyntheticDb();
    const q = standIn(db, "2026-12-10T17:49:55Z");
    // An empty database: a page of each direction, then a second one of many.
    // Eight that fail lose 24 requests, and their second pages would be more
    // than the 30 that end a read.
    const bad = new Set(ROUTES.filter((_, i) => i % 16 === 8).map((r) => r.join("-")));
    q.failWhen((p) => bad.has(`${p.origin}-${p.destination}`), "lost");
    const { calls, stats } = await q.read();
    expect(calls).toBe(MAX_CALLS_PER_READ);
    expect(stats.breaker_tripped).toBe(false);
    expect(stats.routes_failed).toBeGreaterThan(8 + 2);
    db.close();
  });

  test("half of all directions failing is the site's silence, and pauses the reader", async () => {
    const { db } = await withFailing(ROUTES.length / 2, () => true, 1);
    expect(readerStatus(db, "qatar_schedule").state).toBe("paused");
    db.close();
  });

  // An error message is an answer, so nothing else ends such a read early: the
  // failing directions themselves have to be asked less.
  test.each([
    ["half", (i: number) => i % 2 === 0, 1900],
    ["two in three", (i: number) => i % 3 !== 0, 1500],
  ])(
    "%s of the directions sending errors for twelve days: asked ever less, the others fresh, and well again within a day",
    async (_what, isBad, most) => {
      const { db, q } = await afterGoodDays();
      const bad = new Set(ROUTES.filter((_, i) => isBad(i)).map((r) => r.join("-")));
      q.failWhen((p) => bad.has(`${p.origin}-${p.destination}`), "error message");
      for (let d = 0; d < 12; d++) {
        const from = q.asked.length;
        for (let h = 0; h < 24; h++) await q.read();
        const toBad = q.asked.slice(from).filter((c) => bad.has(c.page.slice(0, 7)));
        expect(q.asked.length - from).toBeLessThan(d === 0 ? ASKED_A_DAY_BEFORE / 3 : most);
        if (d > 1) expect(toBad.length).toBeLessThan(bad.size * 4);
      }
      expect(readerStatus(db, "qatar_schedule").state).toBe("reading");

      const dates = [0, 1, 2].map((d) =>
        new Date((q.now() + d * 24 * H) * 1000).toISOString().slice(0, 10)
      );
      const pairs = ROUTES.map(([origin, destination]) => ({ origin, destination }));
      /** The flights of the next two days whose page was last read too long ago. */
      const stale = (hours: number) => {
        const read = getQatarFetchCoverage(db, pairs, dates);
        return pairs.flatMap((pair) =>
          dates.flatMap((date) => {
            const page = { ...pair, date };
            const old = (q.now() - (read.get(keyOf(page)) ?? 0)) / H > hours;
            const flies = q.flightsOf(page).some((f) => f.t > q.now() && f.t < q.now() + 48 * H);
            return old && flies ? [keyOf(page)] : [];
          })
        );
      };
      expect(stale(14.1).filter((page) => !bad.has(page.slice(0, 7)))).toEqual([]);
      expect(stale(14.1).length).toBeGreaterThan(50);

      q.failWhen(() => false);
      for (let h = 0; h < 24; h++) await q.read();
      expect(stale(14.1)).toEqual([]);
      db.close();
    },
    60_000
  );

  test("six in ten of all pages sending errors, here and there, is a refusal too, until it ends", async () => {
    const { db, q } = await afterGoodDays();
    let seed = 7;
    const unlucky = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647 < 0.6;
    };
    q.failWhen(unlucky, "error message");
    for (let h = 0; h < 24; h++) await q.read();
    expect(readerStatus(db, "qatar_schedule").state).toBe("paused");
    const before = q.requests();
    for (let h = 0; h < 10 * 24; h++) await q.read();
    expect((q.requests() - before) / 10).toBeLessThan(300);

    q.failWhen(() => false);
    for (let h = 0; h < 24; h++) await q.read();
    expect(readerStatus(db, "qatar_schedule").state).toBe("reading");
    db.close();
  }, 60_000);

  test("directions whose nearest dates alone fail are still read for the later ones", async () => {
    const { db, q } = await afterGoodDays();
    // The nearest pages are the most urgent, and would be the ones asked each time.
    const bad = new Set(ROUTES.slice(20, 60).map((r) => r.join("-")));
    const day = (n: number) => new Date((q.now() + n * 24 * H) * 1000).toISOString().slice(0, 10);
    q.failWhen((p) => bad.has(`${p.origin}-${p.destination}`) && p.date <= day(1), "error message");
    for (let h = 0; h < 7 * 24; h++) await q.read();
    const pairs = ROUTES.map(([origin, destination]) => ({ origin, destination }));
    const read = getQatarFetchCoverage(db, pairs, [day(3)]);
    for (const direction of bad) {
      const page = `${direction}-${day(3)}`;
      expect([page, (q.now() - (read.get(page) ?? 0)) / H < 24]).toEqual([page, true]);
    }
    db.close();
  });

  test("a failed page is forgotten once its date is past", async () => {
    const { db, q } = await withFailing(12, () => true, 1);
    q.failWhen((p) => p.origin === "DOH" && p.destination === "LHR", "lost");
    for (let h = 0; h < 9 * 24; h++) await q.read();
    const stored = Object.keys(JSON.parse(getMeta(db, "qatarPageMisses", "QR") ?? "{}"));
    const yesterday = new Date((q.now() - 24 * H) * 1000).toISOString().slice(0, 10);
    expect(stored.length).toBeGreaterThan(0);
    for (const page of stored) {
      expect(page).toStartWith("DOH-LHR-");
      expect(page.slice(8) >= yesterday).toBe(true);
    }
    db.close();
  });
});

describe("what a read asks first", () => {
  test("on an empty database: today, then tomorrow, each page once", async () => {
    const db = makeSyntheticDb();
    const plan = planQatarRead(db, ROUTES, sec("2026-12-10T09:00:00Z"));
    expect(plan.pages).toHaveLength(MAX_CALLS_PER_READ);
    expect(plan.due).toBe(ROUTES.length * 7);
    expect(plan.pages.slice(0, ROUTES.length).every((p) => p.date === "2026-12-10")).toBe(true);
    expect(plan.pages.slice(ROUTES.length).every((p) => p.date === "2026-12-11")).toBe(true);
    expect(new Set(plan.pages.map(keyOf)).size).toBe(MAX_CALLS_PER_READ);
    db.close();
  });

  test("after hours without a read, the flights that leave soonest", async () => {
    const db = makeSyntheticDb();
    const q = standIn(db, "2026-12-10T00:49:55Z");
    for (let h = 0; h < 48; h++) await q.read();
    q.skipHours(13);
    const before = q.asked.length;
    const { stats } = await q.read();
    expect(stats.pages_due).toBeGreaterThan(MAX_CALLS_PER_READ);
    const asked = new Set(q.asked.slice(before).map((c) => c.page));
    expect(asked.size).toBe(MAX_CALLS_PER_READ);
    const start = q.asked[before].at;
    for (const [origin, destination] of ROUTES) {
      for (const date of ["2026-12-12", "2026-12-13"]) {
        const page = { origin, destination, date };
        const next = q.flightsOf(page).filter((f) => f.t > start)[0];
        if (next && next.t - start < 9 * H)
          expect([keyOf(page), asked.has(keyOf(page))]).toEqual([keyOf(page), true]);
      }
    }
    db.close();
  });

  test("a page that failed again and again waits twice as long each time, up to its own pace", () => {
    const db = makeSyntheticDb();
    const now = sec("2026-12-10T12:00:00Z");
    recordQatarFetchCoverage(db, "DOH", "JFK", "2026-12-15", now - 24 * H);
    recordQatarFetchCoverage(db, "DOH", "JFK", "2026-12-14", now - 60);
    const page = "DOH-JFK-2026-12-15";
    const due = (times: number, hoursAgo: number) =>
      planQatarRead(db, [["DOH", "JFK"]], now, {
        [page]: { at: now - hoursAgo * H, times },
      }).pages.some((p) => keyOf(p) === page);
    for (const [times, hours] of [
      [1, 1],
      [2, 2],
      [3, 4],
      [4, 8],
      [5, 12],
      [50, 12],
    ]) {
      expect([times, due(times, hours - 0.5), due(times, hours)]).toEqual([times, false, true]);
    }
    db.close();
  });

  test("a page that failed is asked again the next hour", async () => {
    const db = makeSyntheticDb();
    const q = standIn(db, "2026-12-10T00:49:55Z");
    for (let h = 0; h < 48; h++) await q.read();
    const isLhr = (p: { origin: string; destination: string }) =>
      p.origin === "DOH" && p.destination === "LHR";
    q.failWhen(isLhr);
    const failed: string[] = [];
    while (failed.length === 0) {
      const before = q.asked.length;
      await q.read();
      failed.push(
        ...q.asked
          .slice(before)
          .map((c) => c.page)
          .filter((k) => k.startsWith("DOH-LHR"))
      );
    }
    q.failWhen(() => false);
    const before = q.asked.length;
    await q.read();
    const next = q.asked.slice(before).map((c) => c.page);
    for (const page of failed) expect(next).toContain(page);
    db.close();
  });
});

describe("a read with little or nothing to ask", () => {
  const NOW = Date.parse("2026-12-10T12:00:00Z");
  /** Every page read an hour ago, with no flight on any. */
  function allRead(db: Database, except: number) {
    const plan: Page[] = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(NOW + d * 24 * H * 1000).toISOString().slice(0, 10);
      for (const [origin, destination] of ROUTES) plan.push({ origin, destination, date });
    }
    for (const p of plan.slice(except)) {
      recordQatarFetchCoverage(db, p.origin, p.destination, p.date, NOW / 1000 - H);
    }
  }
  const run = async (db: Database) => {
    let asked = 0;
    const fetch = (async () => {
      asked++;
      return [];
    }) as unknown as typeof fetchByRoute;
    const timers: Array<() => void> = [];
    const job = startQatarScheduleIngester(db, {
      fetchRoute: fetch,
      delayMs: 0,
      clock: {
        now: () => NOW,
        setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
        setTimeout: (fn) => {
          timers.push(fn);
          return 0 as unknown as ReturnType<typeof setTimeout>;
        },
        clearInterval: () => {},
        clearTimeout: () => {},
      },
    });
    await job?.tick();
    job?.stop();
    return asked;
  };

  test("nothing due: nothing asked, and nothing said about the source", async () => {
    const db = makeSyntheticDb();
    allRead(db, 0);
    expect(await run(db)).toBe(0);
    expect(readSourceState(db, "qatar_schedule", "QR")).toBeNull();
    db.close();
  });

  test("a few pages without a flight don't make the source look empty; a long read does", async () => {
    const db = makeSyntheticDb();
    allRead(db, 5);
    expect(await run(db)).toBe(5);
    expect(readSourceState(db, "qatar_schedule", "QR")?.lastFailureAt ?? null).toBeNull();
    const pairs = [{ origin: "DOH", destination: "JFK" }];
    expect(getQatarFetchCoverage(db, pairs, ["2026-12-10"]).get("DOH-JFK-2026-12-10")).toBe(
      NOW / 1000
    );
    db.close();

    const other = makeSyntheticDb();
    allRead(other, 60);
    expect(await run(other)).toBe(60);
    expect(readSourceState(other, "qatar_schedule", "QR")?.lastFailureKind).toBe("empty");
    other.close();
  });
});
