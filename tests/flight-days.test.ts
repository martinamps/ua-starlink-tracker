/**
 * The undated flight page's first lines: a day each, the day in front of its
 * answer. Search engines send most readers to that page with no date asked,
 * and one who flies tomorrow took today's yes as theirs.
 *
 * Every case sets its own clock and seeds its own rows.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { dayLabel, dayWordFor } from "../src/client/day-words";
import { dayWord } from "../src/components/check-flight/firm-lead";
import type { AssignedDeparture, UnheldDeparture } from "../src/components/check-flight/types";
import { logFlightAssignments } from "../src/database/assignment-log";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { createApp } from "../src/server/app";
import { type HeldDeparture, flightDays } from "../src/server/flight-days";
import { addFleet, addFlight, addPlane, makeSyntheticDb, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const FN = "UA5763";
const HOUR = 3600;
const DAY = 86400;
const sec = (iso: string) => Date.parse(iso) / 1000;
/** Friday, December 4, 2026, 7:00 AM in Denver. */
const NOW = sec("2026-12-04T14:00:00Z");

const plane = (hasStarlink: boolean, more: Partial<AssignedDeparture> = {}) =>
  ({
    hasStarlink,
    verified: true,
    tail: "N601UX",
    aircraft: "E175",
    wifi: hasStarlink ? "Starlink" : "Viasat",
    ...more,
  }) as AssignedDeparture;

function heldAt(departure: number, origin = "DEN", destination = "EWR"): HeldDeparture {
  return { origin, destination, departure, answer: () => plane(true) };
}
const unheldAt = (expected: number, date: string, more: Partial<UnheldDeparture> = {}) =>
  ({
    origin: "DEN",
    destination: "EWR",
    expected,
    date,
    zone: "America/Denver",
    ...more,
  }) as UnheldDeparture;

const days = (q: Partial<Parameters<typeof flightDays>[0]>) =>
  flightDays({
    now: NOW,
    lead: null,
    unheld: [],
    held: [],
    otherLegs: [],
    cancelledOn: () => [],
    ...q,
  });
const lead = (departure: number) => plane(true, { departure, origin: "DEN", destination: "EWR" });

describe("which days the page answers for", () => {
  const today = NOW + 6 * HOUR;

  test("today and tomorrow, each with its own departure", () => {
    const got = days({ lead: lead(today), held: [heldAt(today), heldAt(today + DAY)] });
    expect(got.map((d) => [d.date, d.departures.length])).toEqual([
      ["2026-12-04", 1],
      ["2026-12-05", 1],
    ]);
  });

  test("tomorrow has a line of its own with nothing held for it", () => {
    const got = days({ lead: lead(today), held: [heldAt(today)] });
    expect(got.map((d) => [d.date, d.departures])).toEqual([
      ["2026-12-04", expect.any(Array)],
      ["2026-12-05", []],
    ]);
  });

  test("tomorrow stands before a later day we do hold", () => {
    const got = days({ lead: lead(today), held: [heldAt(today), heldAt(today + 2 * DAY)] });
    expect(got.map((d) => d.date)).toEqual(["2026-12-04", "2026-12-05"]);
  });

  test("next departure days away: that day, then the next one held, with no day made up", () => {
    const far = today + 2 * DAY;
    expect(days({ lead: lead(far), held: [heldAt(far)] }).map((d) => d.date)).toEqual([
      "2026-12-06",
    ]);
    expect(
      days({ lead: lead(far), held: [heldAt(far), heldAt(far + 3 * DAY)] }).map((d) => d.date)
    ).toEqual(["2026-12-06", "2026-12-09"]);
  });

  test("a departure expected before the lead opens the list, unknown", () => {
    const [first, second] = days({
      lead: lead(today + DAY),
      unheld: [unheldAt(today, "2026-12-04")],
      held: [heldAt(today + DAY)],
    });
    expect(first.departures[0].unheld).toBeDefined();
    expect(first.departures[0].answer).toBeUndefined();
    expect(second.departures[0].answer?.hasStarlink).toBe(true);
  });

  test("a late flight can still open the page past midnight, with today after it", () => {
    // 12:20 AM on December 5 in Denver; the 11:50 PM is still on the list.
    const late = sec("2026-12-05T06:50:00Z");
    const got = days({ now: late + 30 * 60, unheld: [unheldAt(late, "2026-12-04")] });
    expect(got.map((d) => d.date)).toEqual(["2026-12-04", "2026-12-05"]);
  });

  test("the day is the departure airport's, either side of midnight UTC", () => {
    // 8:00 PM on Friday in Los Angeles, 1:00 PM on Saturday in Tokyo.
    const at = sec("2026-12-05T04:00:00Z");
    const from = (origin: string, destination: string) =>
      days({ lead: lead(at), held: [heldAt(at, origin, destination)] })[0];
    expect(from("LAX", "DEN")).toMatchObject({ date: "2026-12-04", zone: "America/Los_Angeles" });
    expect(from("NRT", "SFO")).toMatchObject({ date: "2026-12-05", zone: "Asia/Tokyo" });
  });

  test("a cancelled departure takes the place of the plane held for it", () => {
    const got = days({
      lead: lead(today),
      held: [heldAt(today), heldAt(today + DAY)],
      cancelledOn: (date) =>
        date === "2026-12-05"
          ? [{ origin: "DEN", destination: "EWR", departure_time: today + DAY, confirmed: true }]
          : [],
    });
    expect(got[1].departures).toHaveLength(1);
    expect(got[1].departures[0]).toMatchObject({ cancelled: { confirmed: true } });
    expect(got[1].departures[0].answer).toBeUndefined();
  });

  test("two legs a day: both on their day, soonest first, one we hold nothing for among them", () => {
    const boston = (at: number, date: string) =>
      unheldAt(at, date, { origin: "EWR", destination: "BOS", zone: "America/New_York" });
    const got = days({
      lead: lead(today),
      held: [heldAt(today + 5 * HOUR, "EWR", "BOS"), heldAt(today), heldAt(today + DAY)],
      otherLegs: [
        boston(today + 5 * HOUR, "2026-12-04"),
        boston(today + 29 * HOUR, "2026-12-05"),
        boston(today + 53 * HOUR, "2026-12-06"),
      ],
    });
    expect(got.map((d) => d.departures.map((x) => [x.origin, !!x.answer]))).toEqual([
      [
        ["DEN", true],
        ["EWR", true],
      ],
      [
        ["DEN", true],
        ["EWR", false],
      ],
    ]);
  });

  test("with the route of a departure not settled, no other leg is named beside it", () => {
    const [first] = days({
      unheld: [unheldAt(today, "2026-12-04", { origin: null, destination: null } as never)],
      otherLegs: [unheldAt(today + HOUR, "2026-12-04")],
    });
    expect(first.departures).toHaveLength(1);
  });

  test("nothing to open with: no lines", () => {
    expect(days({ held: [heldAt(today)] })).toEqual([]);
  });

  test("an answer is read only for a day shown", () => {
    let read = 0;
    const answer = () => {
      read++;
      return plane(true);
    };
    const far = { ...heldAt(today + 4 * DAY), answer };
    days({ lead: lead(today), held: [heldAt(today), far] });
    expect(read).toBe(0);
  });
});

describe("the answer beside a day's name", () => {
  const ahead = (unsure: boolean) => ({ brief: "This can still change.", unsure }) as never;

  test("says what it is an answer to, and that a plan hours ahead is one", () => {
    expect(dayWord(plane(true))).toBe("Yes");
    expect(dayWord(plane(false))).toBe("No");
    expect(dayWord(plane(true, { ahead: ahead(false) }))).toBe("Yes, as planned now");
    expect(dayWord(plane(false, { ahead: ahead(false) }))).toBe("No, as planned now");
    expect(dayWord(plane(true, { ahead: ahead(true) }))).toBe("Starlink planned for now");
    expect(dayWord(plane(false, { ahead: ahead(true) }))).toBe("No Starlink plane so far");
  });
});

describe("Today and Tomorrow, said by the open page", () => {
  /** Runs `fn` for a reader whose own clock is set to `zone`. */
  function reading<T>(zone: string, fn: () => T): T {
    const was = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    process.env.TZ = zone;
    try {
      return fn();
    } finally {
      process.env.TZ = was;
    }
  }
  const noon = new Date("2026-12-27T20:00:00Z");
  const words = (reader: string, airport: string, now: Date) =>
    reading(reader, () =>
      ["2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29"].map((d) =>
        dayWordFor(d, airport, now)
      )
    );

  test("on the airport's date and the reader's alike", () => {
    expect(words("America/Los_Angeles", "America/New_York", noon)).toEqual([
      "Yesterday",
      "Today",
      "Tomorrow",
      null,
    ]);
  });

  test("the reader and the airport on two dates: neither word, for any day", () => {
    // 10:00 PM on the 27th in Los Angeles, 1:00 AM on the 28th in New York.
    const night = new Date("2026-12-28T06:00:00Z");
    expect(words("America/Los_Angeles", "America/New_York", night)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(words("America/New_York", "Asia/Tokyo", noon)).toEqual([null, null, null, null]);
  });

  test("past midnight, yesterday's today is said to be yesterday", () => {
    const next = new Date("2026-12-28T20:00:00Z");
    expect(words("America/Denver", "America/Denver", next)).toEqual([
      null,
      "Yesterday",
      "Today",
      "Tomorrow",
    ]);
  });

  test("across a clock change and the end of a year", () => {
    const at = (iso: string, day: string) =>
      reading("America/Chicago", () => dayWordFor(day, "America/Chicago", new Date(iso)));
    // Clocks go back on November 1, 2026 and forward on March 14, 2027.
    expect(at("2026-11-01T05:30:00Z", "2026-11-02")).toBe("Tomorrow");
    expect(at("2027-03-14T06:30:00Z", "2027-03-15")).toBe("Tomorrow");
    expect(at("2027-01-01T05:30:00Z", "2027-01-01")).toBe("Tomorrow");
  });

  test("the date always stands beside the word", () => {
    reading("America/Denver", () => {
      expect(dayLabel("2026-12-27", "America/Denver", noon)).toEqual(["Today", "Sun, Dec 27"]);
      expect(dayLabel("2026-12-30", "America/Denver", noon)).toEqual(["Wednesday", "Dec 30"]);
    });
  });
});

describe("the lines on the page", () => {
  let db: Database | undefined;
  afterEach(() => {
    setSystemTime();
    setAssignmentFetcher(null);
    setRouteFetcher(null);
    db?.close();
    db = undefined;
  });

  function seeded(now = NOW): Database {
    setSystemTime(new Date(now * 1000));
    db = makeSyntheticDb();
    addPlane(db, "N601UX", "Starlink", { aircraft: "ERJ-175" });
    addFleet(db, "N601UX", "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
    addFleet(db, "N202UA", "negative", {
      aircraftType: "Boeing 737-700",
      verifiedWifi: "Viasat",
    });
    return db;
  }
  const hold = (d: Database, tail: string, at: number, dep = "DEN", arr = "EWR") =>
    addFlight(d, tail, FN, dep, at, { arrivalAirport: arr, lastUpdated: NOW - 1800 });

  /** A plane that a look-up named for the day, kept in our log. */
  const found = (d: Database, tail: string, at: number, dep = "DEN", arr = "EWR") =>
    logFlightAssignments(
      d,
      "UA",
      tail,
      [
        {
          flight_number: FN,
          departure_airport: dep,
          arrival_airport: arr,
          departure_time: at,
          arrival_time: at + 3 * HOUR,
        },
      ],
      NOW - 1800,
      NOW - 1800,
      "lookup"
    );

  async function page(d: Database, path = `/check-flight/${FN}`, host = UA_HOST) {
    const res = await createApp(d).dispatch(req(path, host));
    const html = (await res.text()).replace(/<!-- -->/g, "");
    const list = html.match(/<ul id="flight-days".*?<\/ul>/s)?.[0] ?? "";
    const text = (s: string) =>
      s
        .replace(/<[^>]+>/g, "")
        .replace(/&#x27;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
    return { html, list, lines: [...list.matchAll(/<li.*?<\/li>/gs)].map((m) => text(m[0])) };
  }
  const TODAY = NOW + 6 * HOUR;

  test("two days that differ: each answer behind its own day, under the heading", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    found(d, "N202UA", TODAY + DAY);
    const p = await page(d);
    expect(p.lines[0]).toMatch(/^Friday Dec 4: Yes/);
    // The no that a look-up stored, which that day's own page opens with.
    expect(p.lines[1]).toMatch(/^Saturday Dec 5: No\b(?!t known)/);
    expect(p.list).not.toContain("Check Saturday");
    expect((await page(d, `/check-flight/${FN}/2026-12-05`)).html).toMatch(/<h2[^>]*>No\b/);
    expect(p.lines[2]).toMatch(/^Other dates: .*Choose your day$/);
    const header = p.html.slice(p.html.indexOf("<h1"), p.html.indexOf("</header>"));
    // A green yes, for today, was read first by people who fly tomorrow.
    expect(header).toContain(p.list);
    expect(header).not.toContain("text-success");
    expect(header.indexOf("flight-days")).toBeLessThan(header.indexOf("as of "));
  });

  test("no copy of the page can say today or tomorrow, nor quote the lines as its answer", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    const p = await page(d);
    expect(p.lines.join(" ")).not.toMatch(/today|tomorrow/i);
    expect(p.html).toMatch(/<div data-nosnippet="[^"]*"><ul id="flight-days"/);
  });

  test("tomorrow not held: the chance that day's page gives, and a link to its check, with nothing looked up", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    let looked = 0;
    setAssignmentFetcher(async () => {
      looked++;
      return [];
    });
    setRouteFetcher(async () => {
      looked++;
      return [];
    });
    const p = await page(d);
    const chance = p.lines[1].match(/^Saturday Dec 5: (About \d+% chance) Check Saturday, Dec 5$/);
    expect(chance).not.toBeNull();
    expect(p.list).toContain(`href="/check-flight/${FN}/2026-12-05"`);
    expect((await page(d, `/check-flight/${FN}/2026-12-05`)).html).toContain(
      `${chance?.[1]} ${FN}`
    );
    expect(looked).toBe(0);
  });

  test("a number that flies two legs names the leg of each answer, and the one it holds nothing for", async () => {
    const d = seeded();
    for (const [dep, arr, at] of [
      ["DEN", "EWR", TODAY - 2 * DAY],
      ["EWR", "BOS", TODAY - 2 * DAY + 6 * HOUR],
    ] as const) {
      logFlightAssignments(
        d,
        "UA",
        "N601UX",
        [
          {
            flight_number: FN,
            departure_airport: dep,
            arrival_airport: arr,
            departure_time: at,
            arrival_time: at + 3 * HOUR,
          },
        ],
        at - HOUR
      );
    }
    hold(d, "N601UX", TODAY);
    const p = await page(d);
    expect(p.lines[0]).toMatch(
      /^Friday Dec 4: Denver to Newark Yes.* Newark to Boston ((About|Over) )?\d+% chance Check Dec 4$/
    );
    expect(p.list).toContain(
      `href="/check-flight/${FN}/2026-12-04?origin=EWR&amp;destination=BOS"`
    );
  });

  test("a leg asked for is answered alone", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    hold(d, "N601UX", TODAY + 6 * HOUR, "EWR", "BOS");
    const p = await page(d, `/check-flight/${FN}?origin=EWR&destination=BOS`);
    expect(p.lines[0]).toMatch(/^Friday Dec 4: Yes, as planned now( Newark to Boston)?$/);
    expect(p.list).not.toContain("Denver");
  });

  test("one airport asked: tomorrow's line is for its leg, and never another's answer", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    for (const back of [2, 3]) {
      found(d, "N601UX", TODAY - back * DAY);
      found(d, "N601UX", TODAY - back * DAY + 6 * HOUR, "EWR", "BOS");
    }
    found(d, "N202UA", TODAY + DAY + 6 * HOUR, "EWR", "BOS");
    const p = await page(d, `/check-flight/${FN}?origin=DEN`);
    expect(p.lines[1]).toMatch(/^Saturday Dec 5: .*chance Check Saturday, Dec 5$/);
    expect(p.list).toContain(
      `href="/check-flight/${FN}/2026-12-05?origin=DEN&amp;destination=EWR"`
    );

    // Two legs from that airport: no telling which, so the line only links.
    hold(d, "N601UX", TODAY + 3 * HOUR, "DEN", "BOS");
    const either = await page(d, `/check-flight/${FN}?origin=DEN`);
    expect(either.lines[1]).toBe("Saturday Dec 5: Not known yet Check Saturday, Dec 5");
  });

  test("a departure listed as cancelled says so on its day", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    const at = TODAY + DAY;
    const listed = {
      origin: "DEN",
      destination: "EWR",
      departure_time: at,
      arrival_time: at + 3 * HOUR,
      tail_number: null,
      aircraft_model: null,
      cancelled: true,
    };
    noteLookupCancellations(d, ["UA"], FN, [listed], NOW - 600);
    const p = await page(d);
    expect(p.lines[1]).toMatch(/^Saturday Dec 5: (Listed as|May be) cancelled/);
  });

  test("where every plane that flies the number has Starlink, a day not held says yes, as its page does", async () => {
    const d = seeded();
    addPlane(d, "N623QX", "Starlink", { aircraft: "ERJ-175", airline: "AS" });
    addFleet(d, "N623QX", "confirmed", {
      aircraftType: "ERJ-175",
      verifiedWifi: "Starlink",
      airline: "AS",
    });
    addFlight(d, "N623QX", "AS2003", "SEA", TODAY, {
      arrivalAirport: "GEG",
      lastUpdated: NOW - 1800,
      airline: "AS",
    });
    const host = "alaskastarlinktracker.com";
    const p = await page(d, "/check-flight/AS2003", host);
    expect(p.lines[0]).toMatch(/^Friday Dec 4: Yes/);
    expect(p.lines[1]).toBe("Saturday Dec 5: Yes");
    expect(p.lines[2]).toMatch(/^Other dates: Yes/);
    expect((await page(d, "/check-flight/AS2003/2026-12-05", host)).html).toMatch(
      /<h2[^>]*>Yes[^<]*every aircraft that flies AS2003 has Starlink/
    );
  });

  test("the last flight of a day is named, also past the five departures the page lists", async () => {
    const d = seeded();
    for (const day of [0, 1]) {
      hold(d, "N601UX", TODAY + day * DAY);
      hold(d, "N601UX", TODAY + day * DAY + 5 * HOUR, "EWR", "BOS");
      hold(d, "N601UX", TODAY + day * DAY + 8 * HOUR, "BOS", "ORD");
    }
    const p = await page(d);
    expect(p.lines[0]).toMatch(/Denver to Newark.*Newark to Boston.*Boston to Chicago/);
    expect(p.lines[1]).toMatch(/Denver to Newark.*Newark to Boston.*Boston to Chicago/);
  });

  test("a dated page has no such lines, and neither has a page that opens on odds", async () => {
    const d = seeded();
    hold(d, "N601UX", TODAY);
    expect((await page(d, `/check-flight/${FN}/2026-12-04`)).list).toBe("");
    expect((await page(d, "/check-flight/UA9")).list).toBe("");
    expect((await page(d, "/check-flight")).list).toBe("");
  });
});
