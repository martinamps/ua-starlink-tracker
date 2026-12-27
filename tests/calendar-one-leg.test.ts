/**
 * The calendar entry of one leg. A number can fly several legs in a day, and
 * the page for one of them offered an entry that held the day's first: other
 * airports, other times and often another plane. The entry's address now names
 * its leg as the page does, and the entry stays with it as calendars fetch it
 * again: after a swap, a delay, a cancellation and the flight itself.
 *
 * Seeded through the real writers with the clock pinned; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, req, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const FN = "UA540";
const DATE = "2026-12-24";
/** ORD to DEN at 7 AM and DEN to SFO at noon, each on its own clock. */
const FIRST = utc("2026-12-24T13:00:00Z");
const SECOND = utc("2026-12-24T19:00:00Z");
const NOW = FIRST - 20 * HOUR;

type Leg = Parameters<typeof updateFlights>[2][number];
const leg = (from: string, to: string, departure_time: number, more: Partial<Leg> = {}): Leg => ({
  flight_number: FN,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 2 * HOUR,
  ...more,
});
const A = leg("ORD", "DEN", FIRST);
const B = leg("DEN", "SFO", SECOND);

let db: Database;
let lookups = 0;
const clock = (at: number) => setSystemTime(new Date(at * 1000));

function plane(tail: string, wifi: "Starlink" | "Viasat") {
  if (wifi === "Starlink") addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, tail, wifi === "Starlink" ? "confirmed" : "negative", {
    verifiedWifi: wifi,
    verifiedAt: NOW - DAY_SEC,
  });
}
/** A plane's own schedule, as one read of it leaves our rows. */
const flies = (tail: string, legs: Leg[]) => updateFlights(db, tail, legs);

beforeEach(() => {
  clock(NOW);
  lookups = 0;
  setAssignmentFetcher(async () => {
    lookups++;
    return [];
  });
  db = makeFreshDb();
  plane("N1YES", "Starlink");
  plane("N2YES", "Starlink");
  plane("N3YES", "Starlink");
  plane("N1NO", "Viasat");
  plane("N2NO", "Viasat");
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

interface Entry {
  body: string;
  title: string;
  said: string;
  uid: string;
  start: string;
  end: string | undefined;
  version: number;
  url: string;
  name: string;
}
const legOf = (from?: string, to?: string) => {
  const q = new URLSearchParams();
  if (from !== undefined) q.set("origin", from);
  if (to !== undefined) q.set("destination", to);
  return q.size ? `?${q}` : "";
};
function read(ics: string): Entry {
  const lines = ics.replace(/\r\n /g, "").split("\r\n");
  const prop = (name: string) =>
    lines
      .find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name};`))
      ?.replace(/^[^:]*:/, "")
      .replace(/\\([,;])/g, "$1");
  return {
    body: ics,
    title: prop("SUMMARY") ?? "",
    said: (prop("DESCRIPTION") ?? "").replaceAll("\\n", "\n"),
    uid: prop("UID") ?? "",
    start: prop("DTSTART") ?? "",
    end: prop("DTEND"),
    version: Number(prop("SEQUENCE")),
    url: prop("URL") ?? "",
    name: prop("X-WR-CALNAME") ?? "",
  };
}
async function entry(query = "", { fn = FN, date = DATE } = {}): Promise<Entry> {
  const { status, text } = await bodyOf(createApp(db), `/cal/${fn}/${date}.ics${query}`, UA);
  expect(status).toBe(200);
  return read(text);
}
const stamp = (at: number) =>
  `${new Date(at * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;

const ORD_DEN = legOf("ORD", "DEN");
const DEN_SFO = legOf("DEN", "SFO");

/** The page's three calendar addresses, each as the calendar gets it. */
async function offered(path: string) {
  const { text } = await bodyOf(createApp(db), path, UA);
  const link = (kind: string) =>
    text.match(new RegExp(`<a href="([^"]*)" data-watch="${kind}"[^>]*>`));
  const url = (kind: string) => (link(kind)?.[1] ?? "").replaceAll("&amp;", "&");
  return {
    webcal: url("webcal"),
    google: new URL(url("google")).searchParams.get("cid"),
    file: url("ics"),
    fileTag: link("ics")?.[0] ?? "",
  };
}
const times = (l: Leg) => ({ start: stamp(l.departure_time), end: stamp(l.arrival_time) });
const later = (l: Leg, hours: number): Leg => ({
  ...l,
  departure_time: l.departure_time + hours * HOUR,
  arrival_time: l.arrival_time + hours * HOUR,
});
/** Both legs on their planes, as the page would show them a day before. */
const seed = (first = "N1YES", second = "N2YES") => {
  flies(first, [A]);
  flies(second, [B]);
};

describe("the entry of the leg on the page", () => {
  test("holds that leg's airports, times, plane and verdict", async () => {
    seed("N1YES", "N1NO");
    const first = await entry(ORD_DEN);
    const second = await entry(DEN_SFO);
    expect(first).toMatchObject({ ...times(A), name: "Starlink Watch UA540 ORD→DEN" });
    expect(first.title).toContain("ORD→DEN · Starlink ✅ N1YES");
    expect(second).toMatchObject({ ...times(B), name: "Starlink Watch UA540 DEN→SFO" });
    expect(second.title).toContain("DEN→SFO · No Starlink so far (N1NO");
    expect(second.said).not.toContain("N1YES");
    expect(second.said).toContain(`/check-flight/${FN}/${DATE}${DEN_SFO}`);
  });

  test("is the one all three of the page's buttons ask for", async () => {
    seed();
    for (const query of [ORD_DEN, DEN_SFO]) {
      const links = await offered(`/check-flight/${FN}/${DATE}${query}`);
      const path = `/cal/${FN}/${DATE}.ics${query}`;
      expect(links).toMatchObject({
        webcal: `webcal://${UA}${path}`,
        google: `webcal://${UA}${path}`,
        file: path,
      });
      expect(links.fileTag).toContain('rel="nofollow"');
    }
  });

  test("links back to the page of its leg", async () => {
    seed();
    expect((await entry(DEN_SFO)).url).toBe(
      `https://${UA}/check-flight/${FN}/${DATE}${DEN_SFO}&utm_source=cal`
    );
  });

  test("keeps apart from the number's other entries that day", async () => {
    seed();
    const all = [await entry(), await entry(ORD_DEN), await entry(DEN_SFO)];
    expect(all.map((e) => e.uid)).toEqual([
      `${FN}-${DATE}@${UA}`,
      `${FN}-${DATE}-ORD-DEN@${UA}`,
      `${FN}-${DATE}-DEN-SFO@${UA}`,
    ]);
    const app = createApp(db);
    const names = [];
    for (const query of ["", ORD_DEN, DEN_SFO]) {
      const res = await app.dispatch(req(`/cal/${FN}/${DATE}.ics${query}`, UA));
      names.push(res.headers.get("content-disposition"));
    }
    expect(new Set(names).size).toBe(3);
  });

  test("a page and an address without a leg stay the whole number's", async () => {
    seed();
    const links = await offered(`/check-flight/${FN}/${DATE}`);
    expect(links.file).toBe(`/cal/${FN}/${DATE}.ics`);
    expect(links.fileTag).not.toContain("nofollow");
    const plain = await entry();
    expect(plain).toMatchObject({ ...times(A), name: "Starlink Watch UA540" });
    for (const query of ["?origin=&destination=", "?utm_source=x", "?origin=%20"]) {
      expect((await entry(query)).body).toBe(plain.body);
    }
  });
});

describe("the entry stays with its leg", () => {
  /** Each leg's entry, whose version may never fall and whose identity may not change. */
  const held = new Map<string, Entry>();
  beforeEach(() => held.clear());
  async function fetchAgain(query: string) {
    const now = await entry(query);
    const before = held.get(query);
    if (before) {
      expect(now.uid).toBe(before.uid);
      expect(now.version).toBeGreaterThanOrEqual(before.version);
    }
    held.set(query, now);
    return { now, before };
  }

  test("through a swap, a delay, a cancellation and the flight", async () => {
    seed();
    await fetchAgain(ORD_DEN);
    await fetchAgain(DEN_SFO);

    clock(NOW + HOUR);
    flies("N2YES", []);
    flies("N3YES", [B]);
    const swapped = await fetchAgain(DEN_SFO);
    expect(swapped.now.title).toStartWith("Swapped: UA540 DEN→SFO · Starlink ✅ N3YES");
    expect(swapped.now.version).toBeGreaterThan(swapped.before?.version ?? 0);
    const beside = await fetchAgain(ORD_DEN);
    expect(beside.now.title).toBe(beside.before?.title ?? "");
    expect(beside.now.title).not.toContain("Swapped");

    flies("N3YES", [later(B, 3)]);
    expect((await fetchAgain(DEN_SFO)).now).toMatchObject(times(later(B, 3)));
    expect((await fetchAgain(ORD_DEN)).now).toMatchObject(times(A));

    flies("N3YES", [{ ...B, cancelled: true }]);
    const off = (await fetchAgain(DEN_SFO)).now;
    expect(off).toMatchObject({ ...times(B), title: "UA540 DEN→SFO · May be cancelled" });
    expect((await fetchAgain(ORD_DEN)).now.title).toContain("Starlink ✅ N1YES");

    clock(NOW + 2 * HOUR);
    flies("N3YES", [B]);
    expect((await fetchAgain(DEN_SFO)).now.title).toContain("DEN→SFO · Starlink ✅ N3YES");

    clock(FIRST + HOUR);
    flies("N1YES", [A]);
    noteLeftDepartures(db, ["UA"], [{ ...A, departed_at: FIRST + 600 }], FIRST + HOUR, "N1YES");
    clock(FIRST + 3 * HOUR);
    flies("N1YES", []);
    for (const [query, l] of [
      [ORD_DEN, A],
      [DEN_SFO, B],
    ] as const) {
      expect((await fetchAgain(query)).now).toMatchObject(times(l));
    }

    clock(SECOND + HOUR);
    flies("N3YES", [B]);
    noteLeftDepartures(db, ["UA"], [{ ...B, departed_at: SECOND + 600 }], SECOND + HOUR, "N3YES");
    // Past midnight in Denver and not yet in San Francisco, then days later.
    for (const at of ["2026-12-25T07:30:00Z", "2026-12-25T08:30:00Z", "2026-12-27T08:30:00Z"]) {
      clock(utc(at));
      expect((await fetchAgain(ORD_DEN)).now).toMatchObject(times(A));
      expect((await fetchAgain(DEN_SFO)).now).toMatchObject(times(B));
    }
    expect(held.get(ORD_DEN)?.title).toBe("Flown: UA540 ORD→DEN · Starlink ✅ N1YES");
    expect(held.get(DEN_SFO)?.title).toBe("Flown: UA540 DEN→SFO · Starlink ✅ N3YES");
    expect(held.get(DEN_SFO)?.said).toContain(`${FN}${DEN_SFO}&utm_source=cal`);
    expect(lookups).toBe(0);
  });

  test("a leg cancelled for the whole day ends as cancelled, the other as flown", async () => {
    seed();
    flies("N2YES", [{ ...B, cancelled: true }]);
    clock(FIRST + HOUR);
    flies("N1YES", [A]);
    noteLeftDepartures(db, ["UA"], [{ ...A, departed_at: FIRST + 600 }], FIRST + HOUR, "N1YES");
    clock(utc("2026-12-27T08:30:00Z"));
    expect((await entry(ORD_DEN)).title).toBe("Flown: UA540 ORD→DEN · Starlink ✅ N1YES");
    expect(await entry(DEN_SFO)).toMatchObject({
      ...times(B),
      title: "UA540 DEN→SFO · May be cancelled",
    });
  });
});

describe("legs around midnight, on each airport's own date", () => {
  /** 10 PM to 1 AM at SFO, landing at DEN on the 25th, and on from there at 6 AM. */
  const NIGHT = leg("SFO", "DEN", utc("2026-12-25T06:00:00Z"));
  const MORNING = leg("DEN", "ORD", utc("2026-12-25T13:00:00Z"));
  /** 12:30 AM on the 24th at SFO: still the 24th in UTC, and the 24th at the gate. */
  const EARLY = leg("SFO", "LAX", utc("2026-12-24T08:30:00Z"));
  /** 11:30 PM on the 23rd at SFO, when it is the 24th in UTC. */
  const EVE = leg("SFO", "LAX", utc("2026-12-24T07:30:00Z"));

  test("a leg that lands on the next day is on the day it leaves, the next one on the 25th", async () => {
    flies("N1YES", [NIGHT]);
    flies("N2YES", [MORNING]);
    expect(await entry(legOf("SFO", "DEN"))).toMatchObject(times(NIGHT));
    expect(await entry(legOf("DEN", "ORD"), { date: "2026-12-25" })).toMatchObject(times(MORNING));
    const notThatDay = await entry(legOf("DEN", "ORD"));
    expect(notThatDay.start).toBe("20261224");
    expect(notThatDay.title).not.toContain("Starlink ✅");
  });

  test("a leg just after midnight and one just before the next hold their own day", async () => {
    flies("N1YES", [EARLY]);
    flies("N2YES", [NIGHT]);
    expect(await entry(legOf("SFO", "LAX"))).toMatchObject(times(EARLY));
    expect((await entry(legOf("SFO", "LAX"))).title).toContain("N1YES");
    expect(await entry(legOf("SFO", "DEN"))).toMatchObject(times(NIGHT));
    expect((await entry(legOf("SFO", "DEN"))).title).toContain("N2YES");
  });

  test("the same leg on two days in a row is two entries, each with its plane", async () => {
    clock(EVE.departure_time - 10 * HOUR);
    flies("N1YES", [EVE]);
    flies("N2YES", [{ ...NIGHT, arrival_airport: "LAX" }]);
    const eve = await entry(legOf("SFO", "LAX"), { date: "2026-12-23" });
    const next = await entry(legOf("SFO", "LAX"));
    expect(eve).toMatchObject(times(EVE));
    expect(eve.title).toContain("N1YES");
    expect(next).toMatchObject({ start: stamp(NIGHT.departure_time) });
    expect(next.title).toContain("N2YES");
    expect(eve.uid).not.toBe(next.uid);
  });

  test("the night leg's entry ends as its own", async () => {
    flies("N1YES", [EARLY]);
    flies("N2YES", [NIGHT]);
    clock(utc("2026-12-27T12:00:00Z"));
    const flown = await entry(legOf("SFO", "DEN"));
    expect(flown).toMatchObject(times(NIGHT));
    expect(flown.title).toContain("SFO→DEN");
    expect(flown.said).toContain("N2YES");
    expect(flown.said).not.toContain("N1YES");
  });
});

describe("a leg whose plane or destination changed", () => {
  /** The plane is read on another flight at that hour, and nobody takes over. */
  const takenOff = (tail: string) =>
    flies(tail, [{ ...leg("DEN", "PHX", SECOND + HOUR / 2), flight_number: "UA777" }]);

  test("its plane came off and none is known: the leg isn't said to be missing", async () => {
    seed();
    clock(NOW + HOUR);
    takenOff("N2YES");
    const e = await entry(DEN_SFO);
    expect(e).toMatchObject(times(B));
    expect(e.title).toStartWith("UA540 DEN→SFO · ");
    expect(e.title).not.toContain("Starlink ✅");
    expect(e.said).toContain("N2YES first seen assigned");
    expect(e.said).not.toMatch(/We have no|isn't in our/);
  });

  test("odds with another leg's times go by that leg's name, and say so", async () => {
    flies("N2YES", [B]);
    clock(NOW + HOUR);
    takenOff("N2YES");
    const e = await entry(legOf("DEN", "ORD"));
    expect(e).toMatchObject(times(B));
    expect(e.title).toStartWith("UA540 DEN→SFO · ");
    expect(e.said).toContain("We hold no DEN → ORD leg");
  });

  test("another plane takes it to another airport: that plane, and a word on it", async () => {
    seed();
    clock(NOW + HOUR);
    takenOff("N2YES");
    const diverted = leg("DEN", "LAX", SECOND);
    logFlightAssignments(db, "UA", "N1NO", [diverted], NOW + HOUR, NOW + HOUR, "poll");
    const live = await entry(DEN_SFO);
    expect(live).toMatchObject(times(diverted));
    expect(live.title).toStartWith("Swapped: UA540 DEN→LAX · No Starlink so far (N1NO");
    expect(live.said).toContain("We hold no DEN → SFO leg");
    clock(utc("2026-12-27T08:30:00Z"));
    const flown = await entry(DEN_SFO);
    expect(flown.title).toContain("UA540 DEN→LAX");
    expect(flown.title).not.toContain("N2YES");
    expect(flown.said).toContain("We hold no DEN → SFO leg");
    expect([flown.uid, flown.version > live.version]).toEqual([live.uid, true]);
  });

  test("a cancelled leg that isn't the one asked for says so", async () => {
    flies("N2YES", [{ ...B, cancelled: true }]);
    const e = await entry(legOf("DEN", "ORD"));
    expect(e.title).toBe("UA540 DEN→SFO · May be cancelled");
    expect(e.said).toContain("We hold no DEN → ORD leg");
    expect((await entry(DEN_SFO)).said).not.toContain("We hold no");
  });
});

describe("one airport left twice in a day, neither plane on our list", () => {
  const OUT = leg("ORD", "DEN", FIRST);
  const AGAIN = leg("ORD", "IAH", SECOND + 4 * HOUR);
  test("each entry has its own plane and time", async () => {
    logFlightAssignments(db, "UA", "N1NO", [OUT], NOW, NOW, "poll");
    logFlightAssignments(db, "UA", "N2NO", [AGAIN], NOW, NOW, "poll");
    const first = await entry(legOf("ORD", "DEN"));
    const second = await entry(legOf("ORD", "IAH"));
    expect(first).toMatchObject(times(OUT));
    expect(first.title).toContain("ORD→DEN · No Starlink (N1NO");
    expect(second).toMatchObject(times(AGAIN));
    expect(second.title).toContain("ORD→IAH · No Starlink so far (N2NO");
  });
});

describe("a leg we can't take", () => {
  test("wrong, unknown and made up: no error, and never another flight's times or plane", async () => {
    seed();
    for (const query of [legOf("LAX", "BOS"), legOf("SFO"), legOf("", "ORD")]) {
      const e = await entry(query);
      expect([query, e.start]).toEqual([query, "20261224"]);
      expect(e.title).not.toMatch(/Starlink ✅|N\dYES/);
      expect(e.said).toContain("We have no ");
    }
    clock(utc("2026-12-27T08:30:00Z"));
    const flown = await entry(legOf("LAX", "BOS"));
    expect(flown.title).toBe("Date passed: UA540 LAX→BOS · no aircraft record");
    expect(flown.said).not.toMatch(/N\dYES/);
  });

  test("one that leaves the airport for elsewhere is named by where it goes, as the check does", async () => {
    seed();
    const e = await entry(legOf("DEN", "ORD"));
    expect(e).toMatchObject(times(B));
    expect(e.title).toContain("DEN→SFO");
    expect(e.said).toContain("DEN → ORD");
    expect(e.uid).toContain("-DEN-ORD@");
  });

  test("unreadable: the whole number's entry, saying so", async () => {
    seed();
    const plain = await entry();
    for (const query of [legOf("XXX", "BOS"), legOf("ORD", "ORD"), legOf("12", "'><b>")]) {
      const e = await entry(query);
      expect(e).toMatchObject({ uid: plain.uid, title: plain.title, start: plain.start });
      expect(e.said).toContain("Couldn't scope to one leg");
      expect(e.body).not.toContain("<b>");
    }
  });

  test("the whole journey: the number's entry, with a note", async () => {
    seed();
    const e = await entry(legOf("ORD", "SFO"));
    expect(e.title).toBe((await entry()).title);
    expect(e.said).toContain("Couldn't scope to one leg");
  });

  test("half given, small letters and ICAO codes find the leg", async () => {
    seed();
    expect(await entry(legOf("DEN"))).toMatchObject(times(B));
    expect(await entry(legOf(undefined, "DEN"))).toMatchObject(times(A));
    const same = await entry(DEN_SFO);
    for (const query of [legOf("den", "sfo"), legOf("KDEN", "KSFO")]) {
      expect((await entry(query)).body).toBe(same.body);
    }
  });

  test("made-up legs cost no look-up and are not for search engines", async () => {
    seed();
    const app = createApp(db);
    const ends = ["LAX", "BOS", "IAH", "EWR", "SEA", "XXX"];
    for (const from of ends) {
      for (const to of ends) {
        const res = await app.dispatch(req(`/cal/${FN}/${DATE}.ics${legOf(from, to)}`, UA));
        expect(res.status).toBe(200);
        expect(res.headers.get("x-robots-tag")).toBe("noindex");
      }
    }
    expect(lookups).toBe(0);
    const unknown = await app.dispatch(req(`/cal/UA9999/${DATE}.ics${legOf("LAX", "BOS")}`, UA));
    const unasked = await app.dispatch(req(`/cal/UA9999/${DATE}.ics`, UA));
    expect(unknown.status).toBe(unasked.status);
  });
});

describe("the page without a date", () => {
  const offer = async () =>
    (await bodyOf(createApp(db), `/check-flight/${FN}`, UA)).text
      .match(/href="([^"]*#[^"]*)"[^>]*>[^<]*calendar/i)?.[1]
      .replaceAll("&amp;", "&");

  test("leads to the day's page of the departure it shows", async () => {
    seed();
    clock(FIRST + 3 * HOUR);
    flies("N1YES", []);
    flies("N2YES", [B]);
    expect(await offer()).toStartWith(`/check-flight/${FN}/${DATE}${DEN_SFO}#`);
  });

  test("a number of one leg keeps the address it had", async () => {
    flies("N1YES", [A]);
    expect(await offer()).toStartWith(`/check-flight/${FN}/${DATE}#`);
  });
});
