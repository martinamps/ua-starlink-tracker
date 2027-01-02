/**
 * The undated flight page opens with the soonest departure we hold an
 * aircraft for. Our rows hold a number's Starlink days and miss its others,
 * so that departure is often a later day's while the number's next flight,
 * on a plane we do not follow, is still to leave. Then the page must not
 * open with the later day's yes: it opens with the leg and day it has no
 * answer for, and offers that date's lookup.
 *
 * Every case sets its own clock and seeds its own rows.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  firmDescription,
  firmLead,
  unheldAnswer,
  unheldDateHref,
} from "../src/components/check-flight/firm-lead";
import type {
  AssignedDeparture,
  FlightFacts,
  UnheldDeparture,
} from "../src/components/check-flight/types";
import { logFlightAssignments, pruneAssignmentLog } from "../src/database/assignment-log";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { createApp } from "../src/server/app";
import { unheldDeparturesBefore } from "../src/server/unheld-departures";
import {
  addFleet,
  addFlight,
  addPlane,
  jsonIsland,
  legRows,
  makeSyntheticDb,
  req,
  sectionOf,
} from "./helpers";
import { expectLastingDescription } from "./lasting-description";

const UA_HOST = "unitedstarlinktracker.com";
const FN = "UA5763";
const HOUR = 3600;
const DAY = 86400;
const sec = (iso: string) => Date.parse(iso) / 1000;

let db: Database | undefined;

afterEach(() => {
  setSystemTime();
  db?.close();
  db = undefined;
});

/** A fresh database with the clock at `now`; rows are seeded against it. */
function at(now: number): Database {
  setSystemTime(new Date(now * 1000));
  db = makeSyntheticDb();
  return db;
}

function starlinkTail(d: Database, tail: string) {
  addPlane(d, tail, "Starlink", { aircraft: "ERJ-175" });
  addFleet(d, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
}

function otherTail(d: Database, tail: string, wifi: string) {
  addPlane(d, tail, wifi, { aircraft: "Boeing 737-700" });
  addFleet(d, tail, "negative", { aircraftType: "Boeing 737-700", verifiedWifi: wifi });
}

/** The schedule holds `tail` on the departure, read `ago` seconds before now. */
function held(d: Database, tail: string, dep: string, arr: string, departure: number, now: number) {
  addFlight(d, tail, FN, dep, departure, { arrivalAirport: arr, lastUpdated: now - 1800 });
}

async function page(d: Database, path = `/check-flight/${FN}`) {
  const res = await createApp(d).dispatch(req(path, UA_HOST));
  const html = (await res.text()).replace(/<!-- -->/g, "");
  // The day lines over the opening are read apart: there each day's answer
  // stands beside its own name, a later day's yes included.
  const top = html.match(/<h1[^>]*>.*?<\/h1>(.*?)<\/header>/s)?.[1] ?? "";
  const list = top.includes("data-legs")
    ? ""
    : (top.match(/<ul id="flight-days".*?<\/ul>/s)?.[0] ?? "");
  const header = top.replace(list, "");
  const paragraphs = [...header.matchAll(/<p[^>]*>(.*?)<\/p>/gs)].map((m) =>
    m[1].replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'")
  );
  const meta = (name: string) =>
    (html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? "")
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&");
  return {
    status: res.status,
    html,
    header,
    dayLines: list.match(/<li.*?<\/li>/gs) ?? [],
    opening: paragraphs[0] ?? "",
    caveat: paragraphs.slice(1).join(" "),
    /** The share text, which answers for the same day as the opening. */
    shared: meta("og:description"),
    /** The search description, which never does. */
    search: meta("description"),
    title: html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "",
  };
}

/** The opening is the assigned aircraft's own verdict, as it always was. */
function expectVerdictOpening(p: Awaited<ReturnType<typeof page>>, word: "Yes" | "No") {
  expect(p.status).toBe(200);
  expect(p.opening).toMatch(new RegExp(`^${word}: as of `));
  expect(p.header).toContain(`data-verdict="${word.toLowerCase()}"`);
  // The view count reads the same verdict.
  expect(jsonIsland(p.html, "check-flight-undated")).toEqual({ kind: word.toLowerCase() });
  expect(p.shared).toMatch(new RegExp(`^${word}: as of `));
  expectLastingDescription(p.search);
  expect(p.html).not.toContain("data-unheld-departure");
  expect(p.html).not.toContain('id="check-unheld-date"');
}

const CHANCE = /^(About )?(&[lg]t;)?\d+% chance$/;

/** The opening is a departure we hold nothing for, and no verdict word leads any line. */
function expectUnheldOpening(
  p: Awaited<ReturnType<typeof page>>,
  want: { day: string; date: string; from: string; to: string; fn?: string; word?: RegExp }
) {
  const fn = want.fn ?? FN;
  expect(p.status).toBe(200);
  expect(p.opening).toStartWith(
    `Not known yet for ${fn} from ${want.from} to ${want.to} on ${want.day}: we have no `
  );
  // Another day's clock time shows no flight on this one, so nothing says it flies.
  expect(p.opening).toMatch(/: we have no (schedule or )?aircraft for it\. On /);
  expect(p.opening).toMatch(
    new RegExp(
      `\\. On [A-Z][a-z]+day, [A-Z][a-z]+ \\d{1,2}(, \\d{4})?, ${fn}( from [A-Z]{3} to [A-Z]{3})? is assigned N\\w+, an? .+, as of [A-Z][a-z]{2} \\d{1,2}, \\d{4}, `
    )
  );
  // The words set apart as the answer name the leg and the day, and stop there.
  expect(p.header).toContain(
    `data-verdict="unknown"><strong class="font-normal">Not known yet for ${fn} from ${want.from} to ${want.to} on ${want.day}</strong>`
  );
  // The answer colour belongs to a verdict; this opening is none.
  expect(p.header).not.toContain("text-success");
  expect(p.dayLines[0]).toContain(`data-day="${want.date}"`);
  // The day's line gives the chance that the day's own page does.
  expect(
    p.dayLines[0].match(
      /<strong id="next-flight-word" class="block font-semibold text-primary">([^<]*)<\/strong>/
    )?.[1]
  ).toMatch(want.word ?? CHANCE);
  // The page looks that same leg and day up itself (tests/next-flight.test.ts).
  expect(jsonIsland(p.html, "check-flight-undated")).toMatchObject({
    kind: "unknown",
    ask: { flightNumber: fn, next: { origin: want.from, destination: want.to, date: want.date } },
  });
  for (const said of [p.opening, p.shared]) {
    expect(said).not.toMatch(/^(Yes|No|Likely yes)\b/);
  }
  // The share text names the flight and the leg it has nothing for, then the assigned one.
  expect(p.shared).toStartWith(`Not known yet for ${fn} ${want.from}–${want.to} on `);
  expect(p.shared).toContain(" is assigned N");
  expect(p.shared.length).toBeLessThanOrEqual(158);
  expectLastingDescription(p.search);
  // The dated check for that day and that leg, one tap away, in the caveat and
  // in the list. Without the leg the dated page answers the day's held leg.
  const href = `/check-flight/${fn}/${want.date}?origin=${want.from}&amp;destination=${want.to}`;
  expect(p.header).toContain(`<a id="check-unheld-date" href="${href}" rel="nofollow"`);
  expect(p.caveat).toMatch(
    /^Check [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2} and we'll look for its plane right away\. /
  );
  const first = rows(p, fn)[0];
  expect(first).toContain("data-unheld-departure");
  expect(first).toContain(`${want.from} → ${want.to}`);
  expect(first).toMatch(/No (schedule or )?aircraft on record yet/);
  expect(first).toContain(`href="${href}" rel="nofollow"`);
  expect(first).toMatch(/rel="nofollow"[^>]*>Check [A-Z][a-z]{2} \d{1,2}</);
}

/** The opening is a day we hold nothing for and cannot name a route for. */
function expectUnroutedOpening(
  p: Awaited<ReturnType<typeof page>>,
  want: { day: string; date: string; fn?: string }
) {
  const fn = want.fn ?? FN;
  expect(p.status).toBe(200);
  expect(p.opening).toStartWith(
    `Not known yet for ${fn} on ${want.day}: its route varies by day, and we have no schedule or aircraft for this one. On `
  );
  // With no leg named for the day, the assigned one is always named.
  expect(p.opening).toMatch(new RegExp(`, ${fn} from [A-Z]{3} to [A-Z]{3} is assigned N`));
  expect(p.header).toContain(
    `data-verdict="unknown"><strong class="font-normal">Not known yet for ${fn} on ${want.day}</strong>`
  );
  expect(p.header).not.toContain("text-success");
  // No airport is named for the day anywhere: the assigned leg comes second.
  expect(p.shared).toMatch(new RegExp(`^Not known yet for ${fn} on [A-Z][a-z]{2} \\d{1,2}[:.] `));
  expect(p.shared).toContain(" is assigned N");
  expect(p.shared.length).toBeLessThanOrEqual(158);
  expectLastingDescription(p.search);
  // With no leg to ask about, the check asks about the day.
  const href = `/check-flight/${fn}/${want.date}`;
  expect(p.header).toContain(`<a id="check-unheld-date" href="${href}" rel="nofollow"`);
  const unrouted = rows(p, fn).filter(
    (r) => r.includes("data-unheld-departure") && rowText(r).includes("No schedule, route")
  );
  expect(unrouted.length).toBe(1);
  expect(rows(p, fn)[0]).toBe(unrouted[0]);
  expect(rowText(unrouted[0])).toMatch(
    /^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2} No schedule, route or aircraft on record yet Check [A-Z][a-z]{2} \d{1,2}$/
  );
  expect(unrouted[0]).toContain(`href="${href}" rel="nofollow"`);
  expect(p.html).not.toContain(`${want.date}?origin=`);
}

/** The rows of "Next departures", in order. */
function rows(p: Awaited<ReturnType<typeof page>>, fn = FN): string[] {
  return sectionOf(p.html, `Next ${fn} departures`).match(/<li.*?<\/li>/gs) ?? [];
}

const rowText = (row: string) =>
  row
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("undated flight page: a departure before the one we hold", () => {
  // Friday, December 4, 2026. DEN is seven hours behind UTC.
  const NOON = sec("2026-12-04T14:00:00Z");

  test("lead departure later today, nothing sooner: the aircraft's yes opens the page", async () => {
    const d = at(NOON);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", NOON + 6 * HOUR, NOON);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("from DEN to EWR on Friday, December 4, 2026 is assigned N601UX");
  });

  test("lead departure tomorrow, nothing held for today: today leads, unknown", async () => {
    const d = at(NOON);
    starlinkTail(d, "N601UX");
    // 9:00 AM in Denver on Saturday; the same clock time today is two hours off.
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), NOON);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "DEN",
      to: "EWR",
    });
    // Another day's clock time shows no flight today: the sentence says so.
    expect(p.opening).toBe(
      "Not known yet for UA5763 from DEN to EWR on Friday, December 4, 2026: we have no schedule or aircraft for it. On Saturday, December 5, UA5763 is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 2026, 13:30 UTC."
    );
    expect(p.shared).toBe(
      "Not known yet for UA5763 DEN–EWR on Dec 4: no aircraft yet. Dec 5, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 13:30 UTC."
    );
    // The title names no verdict, and the swap caveat still stands.
    expect(p.title).toContain(`Does ${FN}`);
    expect(p.caveat).toContain("Check Fri, Dec 4 and we'll look for its plane right away.");
    expect(p.caveat).toContain("Aircraft can be swapped before departure");
    // The calendar offer says which departure it is for: not the one the page opens on.
    expect(p.header).toContain(">Add the DEN to EWR departure on Dec 5 to your calendar</a>");
    const list = rows(p);
    expect(list.length).toBe(2);
    expect(rowText(list[0])).toBe(
      "DEN → EWR · Fri, Dec 4, about 9:00 AM MST No schedule or aircraft on record yet Check Dec 4"
    );
    expect(list[1]).not.toContain("data-unheld-departure");
    expect(list[1]).toContain("N601UX");
  });

  test("today's last leg already gone: tomorrow's is the next, and its yes stands", async () => {
    // Today's 9:00 AM is four hours past.
    const now = sec("2026-12-04T20:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), now);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("on Saturday, December 5, 2026 is assigned N601UX");
  });

  test("a late flight is still to come for an hour past its time, and no longer", async () => {
    const expected = sec("2026-12-04T16:00:00Z");
    for (const [offset, unheld] of [
      [-60, true],
      [59 * 60, true],
      [60 * 60, false],
      [61 * 60, false],
    ] as const) {
      const now = expected + offset;
      const d = at(now);
      starlinkTail(d, "N601UX");
      held(d, "N601UX", "DEN", "EWR", expected + DAY, now);
      const p = await page(d);
      expect(p.status).toBe(200);
      expect(
        p.opening.startsWith("Not known yet for UA5763 from DEN to EWR on Friday, December 4, 2026")
      ).toBe(unheld);
      expect(p.opening.startsWith("Yes: as of ")).toBe(!unheld);
      d.close();
      db = undefined;
    }
  });

  test("the hour after midnight UTC: the day named is the departure airport's", async () => {
    // 00:30 UTC on Saturday is 4:30 PM on Friday in Los Angeles.
    const now = sec("2026-12-05T00:30:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    // 5:00 PM Saturday in Los Angeles; Friday's 5:00 PM is half an hour off.
    held(d, "N601UX", "LAX", "EWR", sec("2026-12-06T01:00:00Z"), now);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "LAX",
      to: "EWR",
    });
    expect(p.opening).toContain("On Saturday, December 5, UA5763 is assigned");
    expect(p.shared).toStartWith("Not known yet for UA5763 LAX–EWR on Dec 4: ");
    // Both links are labelled with the airport's day too, not the day in UTC.
    expect(p.caveat).toStartWith("Check Fri, Dec 4 and we'll look for its plane right away. ");
    expect(rowText(rows(p)[0])).toEndWith(" Check Dec 4");
  });

  test("the hour before midnight UTC, east of it: the airport is already on the next day", async () => {
    // 23:30 UTC on Friday is 8:30 AM on Saturday in Tokyo.
    const now = sec("2026-12-04T23:30:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    // 5:00 PM Sunday in Tokyo; Saturday's 5:00 PM is still to come.
    held(d, "N601UX", "NRT", "SFO", sec("2026-12-06T08:00:00Z"), now);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Saturday, December 5, 2026",
      date: "2026-12-05",
      from: "NRT",
      to: "SFO",
    });
    expect(p.opening).toContain("On Sunday, December 6, UA5763 is assigned");
  });

  test("the hour of grace reaches back over the airport's midnight", async () => {
    // 12:15 AM Saturday in Denver. Friday's 11:30 PM is 45 minutes past, and
    // Saturday's 11:30 PM is the one we hold.
    const now = sec("2026-12-05T07:15:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-06T06:30:00Z"), now);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "DEN",
      to: "EWR",
      // Friday is over, and its page gives no odds.
      word: /^Not known yet$/,
    });
    expect(rowText(rows(p)[0])).toContain(", about 11:30 PM MST ");
    // Saturday's own is held, so one row and no more.
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(1);
  });

  test("a departure just left on a plane we held is not one we hold nothing for", async () => {
    // Today's 9:00 AM left half an hour ago on a Starlink plane we logged.
    const left = sec("2026-12-04T16:00:00Z");
    const now = left + 1800;
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    logFlightAssignments(
      d,
      "UA",
      "N605UX",
      [
        {
          flight_number: FN,
          departure_airport: "DEN",
          arrival_airport: "EWR",
          departure_time: left,
          arrival_time: left + 3 * HOUR,
        },
      ],
      left - HOUR
    );
    // Its schedule was read again after it left, and no longer lists the flight.
    addFlight(d, "N605UX", "UA4000", "EWR", now + 5 * HOUR, {
      arrivalAirport: "DEN",
      lastUpdated: now - 600,
    });
    d.query("UPDATE starlink_planes SET last_flight_check = ? WHERE TailNumber = 'N605UX'").run(
      now - 600
    );
    held(d, "N601UX", "DEN", "EWR", left + DAY, now);
    expectVerdictOpening(await page(d), "Yes");
  });

  test("a plane taken off the flight before it left holds nothing, through the hour after", async () => {
    // Today's 9:00 AM was logged on a Starlink plane yesterday. This morning
    // that plane's schedule was read without the flight: it was swapped off.
    const leaves = sec("2026-12-04T16:00:00Z");
    for (const now of [leaves - 1800, leaves + 1800]) {
      const d = at(now);
      starlinkTail(d, "N601UX");
      starlinkTail(d, "N605UX");
      logFlightAssignments(
        d,
        "UA",
        "N605UX",
        [
          {
            flight_number: FN,
            departure_airport: "DEN",
            arrival_airport: "EWR",
            departure_time: leaves,
            arrival_time: leaves + 3 * HOUR,
          },
        ],
        leaves - 20 * HOUR
      );
      addFlight(d, "N605UX", "UA4000", "ORD", leaves + 2 * HOUR, {
        arrivalAirport: "DEN",
        lastUpdated: leaves - 3 * HOUR,
      });
      d.query("UPDATE starlink_planes SET last_flight_check = ? WHERE TailNumber = 'N605UX'").run(
        leaves - 3 * HOUR
      );
      held(d, "N601UX", "DEN", "EWR", leaves + DAY, now);
      const p = await page(d);
      expectUnheldOpening(p, {
        day: "Friday, December 4, 2026",
        date: "2026-12-04",
        from: "DEN",
        to: "EWR",
      });
      expect(p.opening).toContain(": we have no aircraft for it. ");
      expect(rowText(rows(p)[0])).toContain(
        " · Fri, Dec 4, 9:00 AM MST No aircraft on record yet "
      );
      d.close();
      db = undefined;
    }
  });
});

describe("undated flight page: a number with two legs a day", () => {
  // The live case of December 4: EWR to RDU, then RDU to ORD, under one number.
  const NOW = sec("2026-12-04T14:04:00Z");
  const EWR_RDU = sec("2026-12-05T11:35:00Z");
  const RDU_ORD = sec("2026-12-05T14:55:00Z");

  function tomorrowHeld(d: Database) {
    starlinkTail(d, "N34460");
    held(d, "N34460", "EWR", "RDU", EWR_RDU, NOW);
    held(d, "N34460", "RDU", "ORD", RDU_ORD, NOW);
  }

  test("the leg still to leave today is named; the one already gone is not", async () => {
    const d = at(NOW);
    tomorrowHeld(d);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "RDU",
      to: "ORD",
    });
    expect(rowText(rows(p)[0])).toContain(", about 9:55 AM EST ");
    expect(p.opening).toContain(
      "On Saturday, December 5, UA5763 from EWR to RDU is assigned N34460"
    );
    expect(p.opening).not.toContain("Not known yet for EWR to RDU");
    // The share text names both legs: the title beside it names the assigned one alone.
    expect(p.shared).toBe(
      "Not known yet for UA5763 RDU–ORD on Dec 4: no aircraft yet. Dec 5, 2026: EWR–RDU is assigned N34460, an E175 with Starlink Wi-Fi, as of Dec 4, 13:34 UTC."
    );
    // One unheld row: today's EWR to RDU left at 6:35 AM.
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(1);
  });

  test("once we hold today's leg, it opens the page with its own answer", async () => {
    const d = at(NOW);
    tomorrowHeld(d);
    otherTail(d, "N17719", "Viasat");
    held(d, "N17719", "RDU", "ORD", RDU_ORD - DAY, NOW);
    const p = await page(d);
    expectVerdictOpening(p, "No");
    expect(p.opening).toContain(
      "from RDU to ORD on Friday, December 4, 2026 is assigned N17719, a 737-700 with Viasat Wi-Fi, not Starlink."
    );
  });

  test("a lookup's logged no for today's leg opens the page the same way", async () => {
    const d = at(NOW);
    tomorrowHeld(d);
    // A plane on no Starlink list, its Wi-Fi settled by our own check.
    addFleet(d, "N17719", "negative", { aircraftType: "Boeing 737-700", verifiedWifi: "Viasat" });
    logFlightAssignments(
      d,
      "UA",
      "N17719",
      [
        {
          flight_number: FN,
          departure_airport: "RDU",
          arrival_airport: "ORD",
          departure_time: RDU_ORD - DAY,
          arrival_time: RDU_ORD - DAY + 2 * HOUR,
        },
      ],
      NOW - 60
    );
    const p = await page(d);
    expectVerdictOpening(p, "No");
    expect(p.opening).toContain("from RDU to ORD on Friday, December 4, 2026 is assigned N17719");
  });

  test("a page asked about one leg answers for that leg's own days", async () => {
    const d = at(NOW);
    tomorrowHeld(d);
    // EWR to RDU already left today: Saturday's is that leg's next.
    const gone = await page(d, `/check-flight/${FN}?origin=EWR&destination=RDU`);
    expect(gone.opening).toMatch(/^Yes: as of /);
    expect(gone.html).not.toContain("data-unheld-departure");
    const ahead = await page(d, `/check-flight/${FN}?origin=RDU&destination=ORD`);
    expect(ahead.opening).toStartWith(
      "Not known yet for UA5763 from RDU to ORD on Friday, December 4, 2026: "
    );
    expect(ahead.opening).toContain("On Saturday, December 5, UA5763 is assigned");
    // Half a leg asks the same way: by where it leaves from, or where it lands.
    const from = await page(d, `/check-flight/${FN}?origin=RDU`);
    expect(from.opening).toStartWith(
      "Not known yet for UA5763 from RDU to ORD on Friday, December 4, 2026: "
    );
    const into = await page(d, `/check-flight/${FN}?destination=RDU`);
    expect(into.status).toBe(200);
    expect(into.opening).toMatch(/^Yes: as of /);
    expect(into.html).not.toContain("data-unheld-departure");
  });

  test("lead later today, an earlier leg today unheld: that leg leads", async () => {
    // 12:00 UTC. Today's ORD to MKE (4:00 PM) is held; today's ABE to ORD
    // (11:00 AM), known from tomorrow's schedule, is not.
    const now = sec("2026-12-04T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ORD", "MKE", sec("2026-12-04T22:00:00Z"), now);
    held(d, "N605UX", "ABE", "ORD", sec("2026-12-05T16:00:00Z"), now);
    held(d, "N605UX", "ORD", "MKE", sec("2026-12-05T22:00:00Z"), now);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ABE",
      to: "ORD",
    });
    // One day, two legs: the words set apart say which leg, and so does the calendar offer.
    expect(p.opening).toContain("On Friday, December 4, UA5763 from ORD to MKE is assigned N601UX");
    expect(p.header).toContain(">Add the ORD to MKE departure on Dec 4 to your calendar</a>");
    expect(p.shared).toStartWith("Not known yet for UA5763 ABE–ORD on Dec 4: ");
    expect(p.shared).toContain("Dec 4, 2026: ORD–MKE is assigned N601UX");
    // In the list the unheld leg sits where it falls: before today's held one.
    const list = rows(p);
    expect(list.map((r) => r.includes("data-unheld-departure"))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test("a leg expected only after the lead departure changes nothing", async () => {
    // The lead is the number's next flight; a later leg we hold nothing for
    // today does not come before it.
    const now = sec("2026-12-04T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ABE", "ORD", sec("2026-12-04T16:00:00Z"), now);
    held(d, "N605UX", "ORD", "MKE", sec("2026-12-05T22:00:00Z"), now);
    expectVerdictOpening(await page(d), "Yes");
  });
});

describe("undated flight page: what the log knows of a leg", () => {
  const NOW = sec("2026-12-04T14:00:00Z");
  const TODAY_9AM = sec("2026-12-04T16:00:00Z");
  const logged = (d: Database, tail: string, dep: string, arr: string, t: number, seen: number) =>
    logFlightAssignments(
      d,
      "UA",
      tail,
      [
        {
          flight_number: FN,
          departure_airport: dep,
          arrival_airport: arr,
          departure_time: t,
          arrival_time: t + 2 * HOUR,
        },
      ],
      seen
    );

  test("a leg held two days ago and not since is expected at that clock time", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    // Wednesday 10:30 AM in Chicago, on a plane the schedule has since let go,
    // and that evening's DEN to EWR: the two legs are one day's flying.
    logged(d, "N605UX", "ORD", "DEN", sec("2026-12-02T16:30:00Z"), sec("2026-12-02T10:00:00Z"));
    logged(d, "N601UX", "DEN", "EWR", sec("2026-12-03T03:00:00Z"), sec("2026-12-02T10:00:00Z"));
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ORD",
      to: "DEN",
    });
    expect(rowText(rows(p)[0])).toContain(", about 10:30 AM CST ");
  });

  test("seven days back is the same weekday and is read; eight is not", async () => {
    for (const [day, read] of [
      ["2026-11-27", true],
      ["2026-11-26", false],
    ] as const) {
      const d = at(NOW);
      starlinkTail(d, "N601UX");
      starlinkTail(d, "N605UX");
      held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
      logged(d, "N605UX", "ORD", "DEN", sec(`${day}T16:30:00Z`), sec(`${day}T10:00:00Z`));
      logged(
        d,
        "N601UX",
        "DEN",
        "EWR",
        sec(`${day}T16:30:00Z`) + 10 * HOUR,
        sec(`${day}T10:00:00Z`)
      );
      const p = await page(d);
      expect(p.status).toBe(200);
      expect(
        p.opening.startsWith("Not known yet for UA5763 from ORD to DEN on Friday, December 4, 2026")
      ).toBe(read);
      expect(p.opening.startsWith("Yes: as of ")).toBe(!read);
      d.close();
      db = undefined;
    }
  });

  test("a leg last logged over a week ago is not read onto today", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    logged(d, "N605UX", "ORD", "DEN", sec("2026-11-25T16:30:00Z"), sec("2026-11-25T10:00:00Z"));
    expectVerdictOpening(await page(d), "Yes");
  });

  test("today's own logged time, its plane gone from the schedule, is given as scheduled", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    // Logged for today at 10:30 AM, before the tail's schedule was last read
    // without it: no slot holds the plane now.
    logged(d, "N605UX", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), sec("2026-12-03T10:00:00Z"));
    d.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1 WHERE TailNumber = 'N605UX'"
    ).run(NOW - 600);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ORD",
      to: "DEN",
    });
    expect(p.opening).toContain(": we have no aircraft for it. ");
    expect(rowText(rows(p)[0])).toBe(
      "ORD → DEN · Fri, Dec 4, 10:30 AM CST No aircraft on record yet Check Dec 4"
    );
  });

  test("a plane off the list that a lookup logged for today: not answered here, and the date's page named", async () => {
    // The log names an aircraft, so "no aircraft" would be untrue; its Wi-Fi
    // is not settled, so no answer opens the page either.
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    logged(d, "N14237", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 600);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening).toBe(
      "Not answered here for UA5763 from ORD to DEN on Friday, December 4, 2026: that day's page says what we know of its aircraft. On Friday, December 4, UA5763 from DEN to EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 2026, 13:30 UTC."
    );
    expect(p.header).toContain('data-verdict="unknown"');
    expect(p.header).not.toContain("text-success");
    expect(p.shared).toBe(
      "Not answered here for UA5763 ORD–DEN on Dec 4: see that date. Dec 4, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 13:30 UTC."
    );
    expect(p.shared.length).toBeLessThanOrEqual(158);
    expect(p.header).toContain(
      '<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-04?origin=ORD&amp;destination=DEN"'
    );
    expect(rowText(rows(p)[0])).toBe(
      "ORD → DEN · Fri, Dec 4, 10:30 AM CST An aircraft is on record: see that date Check Dec 4"
    );
    // Half an hour past its time it is still the flight someone may be boarding,
    // and still not one this page has an answer for.
    setSystemTime(new Date(sec("2026-12-04T17:00:00Z") * 1000));
    expect((await page(d)).opening).toStartWith(
      "Not answered here for UA5763 from ORD to DEN on Friday, December 4, 2026: "
    );
    setSystemTime(new Date(sec("2026-12-04T17:31:00Z") * 1000));
    expectVerdictOpening(await page(d), "Yes");
  });

  test("a logged plane a later lookup no longer returned is no aircraft on record", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    logged(d, "N14237", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 3 * HOUR);
    d.query("UPDATE flight_assignment_log SET withdrawn_at = ? WHERE tail_number = 'N14237'").run(
      NOW - 600
    );
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ORD",
      to: "DEN",
    });
    expect(p.opening).toContain(": we have no aircraft for it. ");
    expect(rowText(rows(p)[0])).toContain(" · Fri, Dec 4, 10:30 AM CST No aircraft on record yet ");
  });

  test("a date the schedule answers part of: the other leg's logged plane opens the page, as it does that day's", async () => {
    // Today's later leg is on a Starlink plane we follow, so the date's
    // logged no for the earlier leg is not read back as the lead. The date's
    // own page says it, and this page repeats that one.
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    addFleet(d, "N17719", "negative", { aircraftType: "Boeing 737-700", verifiedWifi: "Viasat" });
    logged(d, "N17719", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 600);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening).toStartWith(
      "No for UA5763 from ORD to DEN on Friday, December 4, 2026: it is assigned N17719, a 737-700 with Viasat Wi-Fi, not Starlink. On Friday, December 4, UA5763 from DEN to EWR is assigned N601UX"
    );
    expect(p.header).toContain('data-verdict="no"');
    // Nothing is left to look up for it.
    expect(jsonIsland(p.html, "check-flight-undated")).toEqual({ kind: "no" });
    const dated = await page(d, `/check-flight/${FN}/2026-12-04`);
    expect(dated.html).toContain("N17719");
  });

  test("a lookup's logged no opens the page for its day, and the day before it is still unknown", async () => {
    // The only word on the number is tomorrow's 9:00 AM, logged with a plane
    // checked as having no Starlink. Today's 9:00 AM is an hour off.
    const d = at(NOW + HOUR);
    addFleet(d, "N17719", "negative", { aircraftType: "Boeing 737-700", verifiedWifi: "Viasat" });
    logged(d, "N17719", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), NOW);
    // The number has a page of its own: its route is one we have seen it fly.
    d.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'DEN', 'EWR', 10800, ?, ?, 3)`
    ).run(FN, NOW - 9 * DAY, NOW - HOUR);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "DEN",
      to: "EWR",
    });
    expect(p.opening).toContain(
      "On Saturday, December 5, UA5763 is assigned N17719, a 737-700 with Viasat Wi-Fi, not Starlink, as of "
    );
    // Once today's has gone, the logged no leads as it did.
    setSystemTime(new Date(sec("2026-12-04T17:30:00Z") * 1000));
    expectVerdictOpening(await page(d), "No");
  });
  test("a Starlink plane a lookup named for today, newer than its schedule's last read, opens the page", async () => {
    // The dated page answers from this sighting, and so does this one.
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", TODAY_9AM + DAY, NOW);
    d.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1 WHERE TailNumber = 'N605UX'"
    ).run(NOW - 2 * HOUR);
    logged(d, "N605UX", "DEN", "EWR", TODAY_9AM, NOW - 60);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("on Friday, December 4, 2026 is assigned N605UX, an E175");
    expect(p.opening).toContain("as of Dec 4, 2026, 13:59 UTC");
    expect(rows(p).map(rowText)).toEqual([
      expect.stringMatching(/^DEN → EWR · Fri, Dec 4, 9:00 AM MST N605UX · .* Starlink$/),
      expect.stringMatching(/^DEN → EWR · Sat, Dec 5, 9:00 AM MST N601UX · .* Starlink$/),
    ]);
    const dated = await page(d, `/check-flight/${FN}/2026-12-04`);
    expect(dated.html).toContain("N605UX");

    // The plane's next read has the flight on it: one row, the schedule's own.
    held(d, "N605UX", "DEN", "EWR", TODAY_9AM, NOW);
    const read = await page(d);
    expect(read.opening).toContain("on Friday, December 4, 2026 is assigned N605UX");
    expect(rows(read)).toHaveLength(2);
  });

  test("a sighting logged under two spellings of its number is one row", async () => {
    const d = at(NOW);
    addPlane(d, "N654QX", "Starlink", { aircraft: "Embraer ERJ-175LR", airline: "AS" });
    addFleet(d, "N654QX", "confirmed", { aircraftType: "Embraer ERJ-175LR", airline: "AS" });
    addFlight(d, "N654QX", "AS3448", "SEA", TODAY_9AM + DAY, {
      arrivalAirport: "PDX",
      airline: "AS",
      lastUpdated: NOW - 1800,
    });
    d.query("UPDATE starlink_planes SET last_flight_check = ?").run(NOW - 2 * HOUR);
    const leg = {
      departure_airport: "SEA",
      arrival_airport: "PDX",
      departure_time: TODAY_9AM,
      arrival_time: TODAY_9AM + HOUR,
    };
    for (const flight_number of ["AS3448", "SKW3448"]) {
      logFlightAssignments(d, "AS", "N654QX", [{ ...leg, flight_number }], NOW - 60);
    }
    const res = await createApp(d).dispatch(
      req("/check-flight/AS3448", "alaskastarlinktracker.com")
    );
    const html = (await res.text()).replace(/<!-- -->/g, "");
    expect(res.status).toBe(200);
    expect(html).toContain("on Friday, December 4, 2026 is assigned N654QX");
    expect(rows({ html } as Awaited<ReturnType<typeof page>>, "AS3448")).toHaveLength(2);
  });

  test("once that plane's schedule is read without the flight, today is unknown again", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", TODAY_9AM + DAY, NOW);
    logged(d, "N605UX", "DEN", "EWR", TODAY_9AM, NOW - 600);
    d.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1 WHERE TailNumber = 'N605UX'"
    ).run(NOW - 60);
    expect((await page(d)).opening).toStartWith(
      "Not known yet for UA5763 from DEN to EWR on Friday, December 4, 2026: "
    );
  });

  test("a schedule row for the day wins over a lookup's sighting, as on the dated page", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", TODAY_9AM, NOW);
    logged(d, "N605UX", "DEN", "EWR", TODAY_9AM + 600, NOW - 60);
    d.query("UPDATE starlink_planes SET last_flight_check = ? WHERE TailNumber = 'N605UX'").run(
      NOW - 2 * HOUR
    );
    const p = await page(d);
    expect(p.opening).toContain("is assigned N601UX");
    expect(p.html).not.toContain("N605UX");
  });

  test("the list holds four unheld departures at most", async () => {
    // Three legs a day held for the day after tomorrow only: five of the same
    // legs fall before the first of them and inside the hour of grace.
    const now = sec("2026-12-04T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "EWR", "ORD", sec("2026-12-06T11:00:00Z"), now);
    held(d, "N601UX", "ORD", "DEN", sec("2026-12-06T11:20:00Z"), now);
    held(d, "N601UX", "DEN", "SFO", sec("2026-12-06T11:40:00Z"), now);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening).toStartWith(
      "Not known yet for UA5763 from ORD to DEN on Friday, December 4, 2026: "
    );
    const list = rows(p);
    expect(list.filter((r) => r.includes("data-unheld-departure")).length).toBe(4);
    // Soonest first, and every one before the departures we hold.
    expect(list.slice(0, 4).every((r) => r.includes("data-unheld-departure"))).toBe(true);
    expect(list.slice(0, 4).map((r) => rowText(r).slice(0, 9))).toEqual([
      "ORD → DEN",
      "DEN → SFO",
      "EWR → ORD",
      "ORD → DEN",
    ]);
  });
});

describe("undated flight page: the sooner departure is cancelled", () => {
  // Friday, December 4, 2026, 7:00 AM in Denver.
  const NOW = sec("2026-12-04T14:00:00Z");
  const TODAY = sec("2026-12-04T16:00:00Z");
  const flight = { flightNumber: FN, airlineName: "United Airlines" } as FlightFacts;

  /** A lookup lists the departure as cancelled; one plane's schedule alone leaves it unsure. */
  function cancel(d: Database, dep: string, arr: string, at: number, sure = true) {
    const row = { origin: dep, destination: arr, departure_time: at, arrival_time: at + 2 * HOUR };
    noteLookupCancellations(d, ["UA"], FN, [{ ...row, cancelled: true }], NOW - 600);
    if (!sure) d.query("UPDATE cancelled_departures SET confirmed_at = 0").run();
  }

  test("listed as cancelled: the page says so first, then the next day's plane", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", TODAY + DAY, NOW);
    cancel(d, "DEN", "EWR", TODAY);
    const p = await page(d);
    expect(p.opening).toBe(
      "UA5763 from DEN to EWR on Friday, December 4, 2026 is listed as cancelled. Check with United Airlines. On Saturday, December 5, UA5763 is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 2026, 13:30 UTC."
    );
    expect(p.header).toContain(
      'data-verdict="unknown"><strong class="font-normal">UA5763 from DEN to EWR on Friday, December 4, 2026 is listed as cancelled</strong>'
    );
    expect(p.header).not.toContain("text-success");
    expect(jsonIsland(p.html, "check-flight-undated")).toEqual({ kind: "unknown" });
    // Search engines read the same.
    expect(p.shared).toBe(
      "UA5763 DEN–EWR on Dec 4 is listed as cancelled. Dec 5, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 13:30 UTC."
    );
    expectLastingDescription(p.search);
    // It has its answer, so nothing asks to look its plane up, or calls it unknown.
    expect(p.header).not.toContain('id="check-unheld-date"');
    expect(p.html).not.toMatch(/Not known yet|No (schedule or )?aircraft on record/);
    expect(rows(p).map(rowText)).toEqual([
      "DEN → EWR · Fri, Dec 4, 9:00 AM MST Listed as cancelled Check Dec 4",
      expect.stringContaining("N601UX"),
    ]);
    // Its dated page says the same.
    const dated = await page(d, `/check-flight/${FN}/2026-12-04`);
    expect(dated.html).toContain("listed as cancelled");
  });

  test("where one plane's schedule alone has it so, it only may be", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", TODAY + DAY, NOW);
    cancel(d, "DEN", "EWR", TODAY, false);
    const p = await page(d);
    expect(p.opening).toStartWith(
      "UA5763 from DEN to EWR on Friday, December 4, 2026 may be cancelled. One plane's schedule says so, but another plane may fly it. Check with United Airlines. On Saturday, December 5, "
    );
    expect(p.shared).toStartWith("UA5763 DEN–EWR on Dec 4 may be cancelled. Dec 5, 2026: ");
    expect(rowText(rows(p)[0])).toContain(" May be cancelled ");
    expect(p.html).not.toContain("listed as cancelled");
    // Only a look-up can tell whether another plane flies it.
    expect(p.header).toContain(
      '<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-04?origin=DEN&amp;destination=EWR"'
    );
    expect(p.caveat).toStartWith("Check Fri, Dec 4 and we'll look for its plane right away. ");
  });

  test("the look-up is offered with no plane assigned to a later one too, and not where it is listed so", async () => {
    for (const sure of [false, true]) {
      const d = at(NOW);
      starlinkTail(d, "N601UX");
      addFlight(d, "N601UX", FN, "DEN", NOW - 3 * DAY, { arrivalAirport: "EWR" });
      d.query(
        `INSERT INTO starlink_verification_log
           (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
            tail_confirmed, airline)
         VALUES ('N601UX', 'united', ?, 1, 'Starlink', ?, NULL, 1, 'UA')`
      ).run(NOW - 3 * DAY, FN);
      cancel(d, "DEN", "EWR", TODAY, sure);
      const p = await page(d);
      expect(p.opening).toContain(sure ? " is listed as cancelled. " : " may be cancelled. ");
      expect(p.caveat).toBe(
        sure ? "" : "Check Fri, Dec 4 and we'll look for its plane right away."
      );
      d.close();
      db = undefined;
    }
  });

  test("with no plane assigned to a later one, it goes before the odds", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    d.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
          tail_confirmed, airline)
       VALUES ('N601UX', 'united', ?, 1, 'Starlink', ?, NULL, 1, 'UA')`
    ).run(NOW - 3 * DAY, FN);
    addFlight(d, "N601UX", FN, "DEN", NOW - 3 * DAY, { arrivalAirport: "EWR" });
    cancel(d, "DEN", "EWR", TODAY);
    const p = await page(d);
    expect(p.opening).toMatch(
      /^UA5763 from DEN to EWR on Friday, December 4, 2026 is listed as cancelled\. Check with United Airlines\. On other dates: \d+% Starlink odds, /
    );
    expect(p.opening).toContain("A firm answer comes about 2 days before departure");
    expect(p.header).toContain('data-verdict="unknown"');
    expect(jsonIsland(p.html, "check-flight-undated")).toEqual({ kind: "unknown" });
    expect(p.shared).toMatch(
      /^UA5763 DEN–EWR on Dec 4, 2026 is listed as cancelled\. Check with United Airlines\. On other dates: \d+% /
    );
    expect(p.shared.length).toBeLessThanOrEqual(158);
    expectLastingDescription(p.search);
    expect(p.header).not.toContain('id="assignment-caveat"');
  });

  test("an hour past its time the page moves on to the next departure", async () => {
    for (const [offset, first] of [
      [59 * 60, "UA5763 from DEN to EWR on Friday, December 4, 2026 is listed as cancelled"],
      [60 * 60, "Yes"],
    ] as const) {
      const now = TODAY + offset;
      const d = at(now);
      starlinkTail(d, "N601UX");
      held(d, "N601UX", "DEN", "EWR", TODAY + DAY, now);
      cancel(d, "DEN", "EWR", TODAY);
      expect((await page(d)).opening).toStartWith(first);
      d.close();
      db = undefined;
    }
  });

  test("of two legs today the cancelled one opens the page, and the look-up is for the other", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "ORD", TODAY + DAY, NOW);
    held(d, "N601UX", "ORD", "DCA", TODAY + DAY + 4 * HOUR, NOW);
    cancel(d, "DEN", "ORD", TODAY);
    const p = await page(d);
    expect(p.opening).toStartWith(
      "UA5763 from DEN to ORD on Friday, December 4, 2026 is listed as "
    );
    const other = "/check-flight/UA5763/2026-12-04?origin=ORD&amp;destination=DCA";
    expect(p.header).toContain(`<a id="check-unheld-date" href="${other}"`);
    expect(rowText(rows(p)[0])).toContain(" Listed as cancelled ");
    expect(rowText(rows(p)[1])).toContain(" No schedule or aircraft on record yet ");
    // A page for the other leg alone says nothing of the cancelled one.
    const alone = await page(d, "/check-flight/UA5763?origin=ORD&destination=DCA");
    expect(alone.opening).toStartWith("Not known yet for UA5763 from ORD to DCA on Friday, ");
    expect(alone.html).not.toContain("cancelled");
  });

  test("a cancelled departure after the assigned one changes nothing", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "ORD", TODAY, NOW);
    cancel(d, "ORD", "DCA", TODAY + 4 * HOUR);
    expect((await page(d)).opening).toStartWith("Yes: as of ");
  });

  test("every form of the share text says cancelled, inside the limit", () => {
    const T = sec("2026-12-15T16:00:00Z");
    const off: UnheldDeparture = {
      origin: "ORD",
      destination: "DEN",
      expected: T - 22 * HOUR,
      zone: "America/Chicago",
      date: "2026-12-14",
      scheduled: true,
      named: false,
      cancelled: { confirmed: true },
    };
    const lead: AssignedDeparture = {
      hasStarlink: true,
      verified: false,
      tail: "N37560",
      aircraft: "Boeing 737 MAX 10",
      wifi: null,
      origin: "DEN",
      destination: "EWR",
      departure: T,
      departureZone: "America/Denver",
      seenAt: T - 26 * HOUR,
    };
    for (const a of [lead, { ...lead, verified: true }, { ...lead, aircraft: null }]) {
      const said = firmDescription(flight, a, 158, off);
      expect(said).toMatch(
        /^UA5763 ORD–DEN(, Dec 14:| on Dec 14 is) listed as cancelled\. Dec 15, 2026: DEN–EWR is /
      );
      expect(said.length).toBeLessThanOrEqual(158);
    }
  });
});

describe("undated flight page: what stays as it was", () => {
  const NOW = sec("2026-12-04T14:00:00Z");

  test("a dated page carries no unheld row and no second opening", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), NOW);
    for (const date of ["2026-12-04", "2026-12-05"]) {
      const p = await page(d, `/check-flight/${FN}/${date}`);
      expect(p.status).toBe(200);
      expect(p.opening).toBe("");
      expect(p.html).not.toContain("data-unheld-departure");
      expect(p.html).not.toContain("Not known yet for");
    }
  });

  test("with no aircraft held at all the page opens with odds, as before", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", NOW + 96 * HOUR, NOW);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening.length).toBeGreaterThan(40);
    expect(p.opening).not.toMatch(/^((Yes|No|Likely yes): as of |Not (known yet|answered here))/);
    expect(p.header).not.toContain("data-verdict");
    expect(p.html).not.toContain("data-unheld-departure");
  });

  test("on Alaska's site, a day not held of a number that only E175s fly is a yes", async () => {
    const d = at(NOW);
    addPlane(d, "N623QX", "Starlink", { airline: "AS", aircraft: "Embraer ERJ-175LR" });
    addFleet(d, "N623QX", "confirmed", {
      airline: "AS",
      aircraftType: "Embraer ERJ-175LR",
      verifiedWifi: "Starlink",
    });
    // 9:00 AM Saturday in Seattle; Friday's 9:00 AM is three hours off.
    addFlight(d, "N623QX", "AS2305", "SEA", sec("2026-12-05T17:00:00Z"), {
      arrivalAirport: "PDX",
      airline: "AS",
      lastUpdated: NOW - 1800,
    });
    const res = await createApp(d).dispatch(
      req("/check-flight/AS2305", "alaskastarlinktracker.com")
    );
    const html = (await res.text()).replace(/<!-- -->/g, "");
    const header = html.match(/<h1[^>]*>.*?<\/h1>(.*?)<\/header>/s)?.[1] ?? "";
    const opening = (header.match(/<p[^>]*>(.*?)<\/p>/s)?.[1] ?? "")
      .replace(/<[^>]+>/g, "")
      .replace(/&#x27;/g, "'");
    expect(res.status).toBe(200);
    expect(opening).toStartWith("Yes — every aircraft that flies AS2305 has Starlink. On ");
    expect(opening).toContain(" On Saturday, December 5, AS2305 is assigned N623QX");
    expect(html).toContain('href="/check-flight/AS2305/2026-12-04?origin=SEA&amp;destination=PDX"');
  });
});

describe("undated flight page: a number that flies another route on another day", () => {
  // UA3494's shape on December 4: ROC to ORD on most days, EWR to ATL on
  // Saturday, never both on one day. Saturday's 1:03 PM falls before Friday's
  // 5:00 PM, so read onto Friday it would open the page ahead of a true yes.
  const FRI = sec("2026-12-04T14:00:00Z");
  const TUE = sec("2026-12-08T14:00:00Z");
  const logged = (d: Database, tail: string, dep: string, arr: string, t: number) =>
    logFlightAssignments(
      d,
      "UA",
      tail,
      [
        {
          flight_number: FN,
          departure_airport: dep,
          arrival_airport: arr,
          departure_time: t,
          arrival_time: t + 2 * HOUR,
        },
      ],
      t - 6 * HOUR
    );

  test("tomorrow's other route is not read onto a day we hold the number's flight", async () => {
    const d = at(FRI);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-04T22:00:00Z"), FRI);
    held(d, "N605UX", "EWR", "ATL", sec("2026-12-05T18:03:00Z"), FRI);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("from ROC to ORD on Friday, December 4, 2026 is assigned N601UX");
    expect(rows(p).map((r) => rowText(r).slice(0, 9))).toEqual(["ROC → ORD", "EWR → ATL"]);
    // Asked about Saturday's route, the page answers Saturday: Friday flies the other.
    const leg = await page(d, `/check-flight/${FN}?origin=EWR&destination=ATL`);
    expectVerdictOpening(leg, "Yes");
    expect(leg.opening).toContain("from EWR to ATL on Saturday, December 5, 2026 is assigned");
  });

  test("nor is a route the log holds for last Saturday alone", async () => {
    const d = at(TUE);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-08T22:00:00Z"), TUE);
    logged(d, "N605UX", "EWR", "ATL", sec("2026-12-05T18:03:00Z"));
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("from ROC to ORD on Tuesday, December 8, 2026 is assigned N601UX");
  });

  test("a day we hold nothing for takes the route the days either side of it share, not every airport of the week", async () => {
    const d = at(TUE);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-09T22:00:00Z"), TUE);
    logged(d, "N601UX", "ROC", "ORD", sec("2026-12-07T22:00:00Z"));
    logged(d, "N605UX", "EWR", "ATL", sec("2026-12-05T18:03:00Z"));
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Tuesday, December 8, 2026",
      date: "2026-12-08",
      from: "ROC",
      to: "ORD",
    });
    // Saturday's route is named for neither Tuesday nor Wednesday.
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(1);
    expect(rows(p).map(rowText).join(" ")).not.toContain("EWR");
  });

  test("last week's same weekday on one route, tomorrow on another: the day is named, and no route", async () => {
    const d = at(FRI);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    // Nothing held for Friday; Saturday's EWR to ATL is the next we hold. Two
    // days are all we know: a Saturday route, or a schedule changed since.
    held(d, "N605UX", "EWR", "ATL", sec("2026-12-05T18:03:00Z"), FRI);
    logged(d, "N601UX", "ROC", "ORD", sec("2026-11-27T22:00:00Z"));
    const p = await page(d);
    expectUnroutedOpening(p, { day: "Friday, December 4, 2026", date: "2026-12-04" });
    expect(p.opening).toContain("On Saturday, December 5, UA5763 from EWR to ATL is assigned");
  });

  test("a day past the lead still says which airports go together", async () => {
    // UA1007's shape: SFO to SEA held today, DEN to SFO tomorrow, and both only
    // on Sunday, over two days ahead.
    const now = sec("2026-12-04T14:21:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "SFO", "SEA", sec("2026-12-05T05:30:00Z"), now);
    held(d, "N605UX", "DEN", "SFO", sec("2026-12-06T00:52:00Z"), now);
    held(d, "N605UX", "DEN", "SFO", sec("2026-12-07T00:52:00Z"), now);
    held(d, "N605UX", "SFO", "SEA", sec("2026-12-07T05:30:00Z"), now);
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "DEN",
      to: "SFO",
    });
    expect(p.opening).toContain("On Friday, December 4, UA5763 from SFO to SEA is assigned N601UX");
  });

  test("on a two-leg day both links ask that day's page about the leg named, not the leg held", async () => {
    const now = sec("2026-12-04T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "ORD", "MKE", sec("2026-12-04T22:00:00Z"), now);
    held(d, "N605UX", "ABE", "ORD", sec("2026-12-05T16:00:00Z"), now);
    held(d, "N605UX", "ORD", "MKE", sec("2026-12-05T22:00:00Z"), now);
    const p = await page(d);
    const href = 'href="/check-flight/UA5763/2026-12-04?origin=ABE&amp;destination=ORD"';
    expect(p.header).toContain(`<a id="check-unheld-date" ${href} rel="nofollow"`);
    expect(rows(p)[0]).toContain(`${href} rel="nofollow"`);
    expect(p.html.split(href).length - 1).toBe(2);
    // No link to the bare date, which would answer ORD to MKE's yes.
    expect(p.html).not.toContain('href="/check-flight/UA5763/2026-12-04"');
  });
});

describe("undated flight page: a number moved to another route", () => {
  // United moved many numbers on December 1, 2026. The log keeps a week, so
  // for a week it holds days of both schedules.
  const logged = (d: Database, tail: string, dep: string, arr: string, t: number) =>
    logFlightAssignments(
      d,
      "UA",
      tail,
      [
        {
          flight_number: FN,
          departure_airport: dep,
          arrival_airport: arr,
          departure_time: t,
          arrival_time: t + 2 * HOUR,
        },
      ],
      t - 6 * HOUR
    );
  /** UA2787's log on December 4: DEN to PHL at 2:00 PM through November 30,
   * ORD to FLL at 8:58 AM from December 1, and Saturday's ORD to FLL held. */
  function movedOnTheFirst(now: number): Database {
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    for (const day of ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]) {
      logged(d, "N605UX", "DEN", "PHL", sec(`${day}T21:00:00Z`));
    }
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
      logged(d, "N601UX", "ORD", "FLL", sec(`${day}T14:58:00Z`));
    }
    held(d, "N601UX", "ORD", "FLL", sec("2026-12-05T14:58:00Z"), now);
    return d;
  }

  test("before today's departure: the route flown since the change is named, not last Friday's", async () => {
    const p = await page(movedOnTheFirst(sec("2026-12-04T13:00:00Z")));
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ORD",
      to: "FLL",
    });
    expect(rowText(rows(p)[0])).toContain(", about 8:58 AM CST ");
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(1);
    expect(rows(p).map(rowText).join(" ")).not.toContain("DEN");
    expect(p.html).not.toContain("origin=DEN");
  });

  test("after it: the page does not open on the route the number left on November 30", async () => {
    // 11:45 AM in Denver, where the number last left at 2:00 PM four days ago.
    const p = await page(movedOnTheFirst(sec("2026-12-04T18:45:00Z")));
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("from ORD to FLL on Saturday, December 5, 2026 is assigned N601UX");
    expect(p.html).not.toContain("DEN to PHL");
    expect(p.html).not.toContain("origin=DEN");
  });

  test("a leg dropped from a route that goes on is not named for a day its other leg flew", async () => {
    // UA1297's shape: PHX to DEN to SJC through November 30, PHX to DEN alone since.
    const now = sec("2026-12-04T18:45:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    for (const day of ["2026-11-29", "2026-11-30"]) {
      logged(d, "N605UX", "PHX", "DEN", sec(`${day}T16:00:00Z`));
      logged(d, "N605UX", "DEN", "SJC", sec(`${day}T20:00:00Z`));
    }
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]) {
      logged(d, "N605UX", "PHX", "DEN", sec(`${day}T16:00:00Z`));
    }
    held(d, "N601UX", "PHX", "DEN", sec("2026-12-06T16:00:00Z"), now);
    const p = await page(d);
    // Friday's PHX to DEN left on a plane we held. Friday's DEN to SJC has
    // its row, with no plane; the list below names Friday alone, since the days
    // since say nothing of that leg, and its check asks about it.
    const [phx, den] = legRows(p.header);
    expect(phx).toMatch(
      /PHX → DEN Saturday Dec 5 : [^:]*% chance Check Dec 5 Sunday Dec 6 : Yes, as planned now Other dates : /
    );
    expect(den).toMatch(/DEN → SJC Friday Dec 4 : [^:]*% chance Other dates : /);
    expect(p.header).toContain(
      '<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-04?origin=DEN&amp;destination=SJC" rel="nofollow"'
    );
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(2);
    expect(rows(p).map(rowText)[1]).toStartWith("PHX → DEN · Sat, Dec 5");
    expect(rows(p).map(rowText).join(" ")).not.toContain("SJC");
  });

  test("a through flight's first leg on a plane we do not follow stays ahead of its held second leg", async () => {
    // UA1522's shape: YEG to DEN, then DEN to IND. We follow the plane on the
    // second leg only, so from December 1 the days we hold show DEN to IND
    // alone, as if YEG had been dropped. Saturday's YEG leg still comes first.
    const now = sec("2026-12-05T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    for (const day of ["2026-11-29", "2026-11-30"]) {
      logged(d, "N605UX", "YEG", "DEN", sec(`${day}T17:00:00Z`));
      logged(d, "N605UX", "DEN", "IND", sec(`${day}T22:00:00Z`));
    }
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]) {
      logged(d, "N605UX", "DEN", "IND", sec(`${day}T22:00:00Z`));
    }
    held(d, "N601UX", "DEN", "IND", sec("2026-12-05T22:00:00Z"), now);
    const p = await page(d);
    // Each leg has its row: the first, with no plane, before the held one's yes.
    const [yeg, den] = legRows(p.header);
    expect(yeg).toMatch(
      /YEG → DEN Saturday Dec 5 : [^:]*% chance (Sunday Dec 6 : [^:]*% chance Check Dec 6 )?Other dates : /
    );
    expect(den).toMatch(
      /DEN → IND Saturday Dec 5 : Yes(, as planned now)? Sunday Dec 6 : [^:]*% chance Check Dec 6 Other dates : /
    );
    expect(p.header).toContain(
      '<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-05?origin=YEG&amp;destination=DEN" rel="nofollow"'
    );
    expect(p.shared).toStartWith("Not known yet for UA5763 on Dec 5");
    expect(p.header).not.toContain('data-verdict="yes"');
  });

  test("the day between the old route's last day and the new one's first is named, and no route", async () => {
    for (const lastFridayToo of [false, true]) {
      const now = sec("2026-12-04T13:00:00Z");
      const d = at(now);
      starlinkTail(d, "N601UX");
      starlinkTail(d, "N605UX");
      for (const day of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]) {
        logged(d, "N605UX", "DEN", "PHL", sec(`${day}T21:00:00Z`));
      }
      if (lastFridayToo) logged(d, "N605UX", "DEN", "PHL", sec("2026-11-27T21:00:00Z"));
      held(d, "N601UX", "ORD", "FLL", sec("2026-12-05T14:58:00Z"), now);
      const p = await page(d);
      expectUnroutedOpening(p, { day: "Friday, December 4, 2026", date: "2026-12-04" });
      expect(p.opening).toContain(
        "On Saturday, December 5, UA5763 from ORD to FLL is assigned N601UX"
      );
      expect(p.shared).toStartWith(
        "Not known yet for UA5763 on Dec 4: no aircraft yet. Dec 5, 2026: ORD–FLL is assigned N601UX, "
      );
      expect(p.caveat).toStartWith("Check Fri, Dec 4 and we'll look for its plane right away. ");
      // Neither candidate's airport or hour is printed for Friday.
      const friday = rows(p)[0];
      expect(rowText(friday)).toBe(
        "Fri, Dec 4 No schedule, route or aircraft on record yet Check Dec 4"
      );
      expect(p.html).not.toContain("DEN to PHL");
      d.close();
      db = undefined;
    }
  });

  test("a Saturday whose last one flew another route between days of this one: named, and no route", async () => {
    // UA3494's shape with a week of log: ROC to ORD on weekdays and Sunday,
    // EWR to ATL last Saturday. Friday and Sunday agree; Saturday may not.
    const now = sec("2026-12-05T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    for (const day of ["2026-11-27", "2026-11-29", "2026-12-03", "2026-12-04"]) {
      logged(d, "N601UX", "ROC", "ORD", sec(`${day}T22:00:00Z`));
    }
    logged(d, "N605UX", "EWR", "ATL", sec("2026-11-28T18:03:00Z"));
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-06T22:00:00Z"), now);
    const p = await page(d);
    // Its two routes have their rows, the yes dated, and Saturday its sentence.
    const rowsSaid = legRows(p.header);
    expect(rowsSaid).toHaveLength(2);
    expect(rowsSaid.find((r) => r.includes("ROC → ORD"))).toContain(
      "Sunday Dec 6 : Yes, as planned now"
    );
    expect(rowsSaid.find((r) => r.includes("EWR → ATL"))).not.toContain("Dec");
    expect(p.header.replace(/<[^>]+>/g, "")).toContain(
      "Not known yet for UA5763 on Saturday, December 5, 2026: its route varies by day, and we have no schedule or aircraft for this one."
    );
    expect(p.header).toContain('<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-05"');
    expect(p.shared).toStartWith("Not known yet for UA5763 on Dec 5");
  });

  test("the same weekday three weeks back is read from the flown record", async () => {
    // As above, with the odd Saturday out of the log's week: November 14.
    const now = sec("2026-12-05T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    logged(d, "N601UX", "ROC", "ORD", sec("2026-11-13T22:00:00Z"));
    logged(d, "N605UX", "EWR", "ATL", sec("2026-11-14T18:03:00Z"));
    logged(d, "N601UX", "ROC", "ORD", sec("2026-12-04T22:00:00Z"));
    pruneAssignmentLog(d, now);
    expect(
      d.query("SELECT COUNT(*) AS n FROM flown_assignments WHERE flight_number = ?").get(FN)
    ).toEqual({ n: 2 });
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-06T22:00:00Z"), now);
    expectUnroutedOpening(await page(d), { day: "Saturday, December 5, 2026", date: "2026-12-05" });
  });

  test("four weeks back, the days before that Saturday are read too", async () => {
    // November 7 on EWR to ATL, and ROC to ORD two days before it: the same
    // schedule as now, which only the days before that Saturday can show.
    const now = sec("2026-12-05T12:00:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    logged(d, "N601UX", "ROC", "ORD", sec("2026-11-05T22:00:00Z"));
    logged(d, "N605UX", "EWR", "ATL", sec("2026-11-07T18:03:00Z"));
    logged(d, "N601UX", "ROC", "ORD", sec("2026-12-04T22:00:00Z"));
    pruneAssignmentLog(d, now);
    held(d, "N601UX", "ROC", "ORD", sec("2026-12-06T22:00:00Z"), now);
    expectUnroutedOpening(await page(d), { day: "Saturday, December 5, 2026", date: "2026-12-05" });
  });

  const clocks = [
    "2026-12-04T00:10:00Z",
    "2026-12-04T02:30:00Z",
    "2026-12-04T04:59:00Z",
    "2026-12-04T05:59:00Z",
    "2026-12-04T12:00:00Z",
    "2026-12-04T23:50:00Z",
    "2026-12-31T22:30:00Z",
    "2027-01-01T00:30:00Z",
    "2027-03-14T06:30:00Z",
    "2027-11-07T07:30:00Z",
  ];

  test.each(clocks)("at %s: a route left three days ago is not named for today", async (iso) => {
    const now = sec(iso);
    const d = at(now);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    // The old route a week back to three days back, three hours from now by
    // Denver's clock; the new one since, at the same hour by Chicago's.
    for (const back of [7, 6, 5, 4, 3]) {
      logged(d, "N605UX", "DEN", "PHL", now - back * DAY + 3 * HOUR);
    }
    for (const back of [2, 1]) logged(d, "N601UX", "ORD", "FLL", now - back * DAY + 2 * HOUR);
    held(d, "N601UX", "ORD", "FLL", now + 26 * HOUR, now);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening).toMatch(
      /^Not known yet for UA5763 from ORD to FLL on [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{4}: /
    );
    expect(p.html.match(/data-unheld-departure/g)?.length).toBe(1);
    expect(p.html).not.toContain("DEN to PHL");
    expect(p.html).not.toContain("origin=DEN");
  });
});

describe("undated flight page: where each time and plane is read from", () => {
  const NOW = sec("2026-12-04T14:00:00Z");
  const logged = (d: Database, tail: string, dep: string, arr: string, t: number, seen: number) =>
    logFlightAssignments(
      d,
      "UA",
      tail,
      [
        {
          flight_number: FN,
          departure_airport: dep,
          arrival_airport: arr,
          departure_time: t,
          arrival_time: t + 2 * HOUR,
        },
      ],
      seen
    );

  test("a schedule row that left within the hour is held, with no log beside it", async () => {
    // Today's 9:00 AM left half an hour ago and is still in the schedule.
    const now = sec("2026-12-04T16:30:00Z");
    const d = at(now);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-04T16:00:00Z"), now);
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), now);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("on Saturday, December 5, 2026 is assigned N601UX");
  });

  test("a partner airline's row for the number is read too", async () => {
    // Alaska's AS805 on a Hawaiian plane today, left half an hour ago; an
    // Alaska plane holds tomorrow's.
    const now = sec("2026-12-04T20:30:00Z");
    const d = at(now);
    for (const [tail, airline] of [
      ["N202HA", "HA"],
      ["N623QX", "AS"],
    ] as const) {
      addPlane(d, tail, "Starlink", { airline, aircraft: "Airbus A321neo" });
      addFleet(d, tail, "confirmed", {
        airline,
        aircraftType: "Airbus A321neo",
        verifiedWifi: "Starlink",
      });
    }
    addFlight(d, "N202HA", "AS805", "SEA", sec("2026-12-04T20:00:00Z"), {
      arrivalAirport: "HNL",
      airline: "HA",
      lastUpdated: now - 1800,
    });
    addFlight(d, "N623QX", "AS805", "SEA", sec("2026-12-05T20:00:00Z"), {
      arrivalAirport: "HNL",
      airline: "AS",
      lastUpdated: now - 1800,
    });
    const res = await createApp(d).dispatch(
      req("/check-flight/AS805", "alaskastarlinktracker.com")
    );
    const html = (await res.text()).replace(/<!-- -->/g, "");
    expect(res.status).toBe(200);
    expect(html).toContain('data-verdict="yes"');
    expect(html).not.toContain("data-unheld-departure");
  });

  test("the schedule's time for a day stands over the log's older one", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    // Saturday, retimed to 9:00 AM; a lookup yesterday logged it at 8:00 AM.
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), NOW);
    logged(d, "N14237", "DEN", "EWR", sec("2026-12-05T15:00:00Z"), NOW - DAY);
    const p = await page(d);
    expect(p.opening).toStartWith(
      "Not known yet for UA5763 from DEN to EWR on Friday, December 4, 2026: "
    );
    expect(rowText(rows(p)[0])).toContain(", about 9:00 AM MST ");
  });

  test("of two planes logged on one departure, the one seen last speaks", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    // Today's ORD to DEN: a Starlink plane this morning, another plane since.
    logged(d, "N605UX", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 6 * HOUR);
    logged(d, "N14237", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 600);
    const p = await page(d);
    expect(p.opening).toStartWith(
      "Not answered here for UA5763 from ORD to DEN on Friday, December 4, 2026: that day's page says what we know of its aircraft."
    );
  });

  test("the log keeps each airport's departure of a day apart", async () => {
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-06T03:00:00Z"), NOW);
    // Today's two legs, each logged by a lookup on a plane off the list.
    logged(d, "N14237", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 600);
    logged(d, "N14238", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW - 600);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(
      rows(p)
        .filter((r) => r.includes("data-unheld-departure"))
        .map((r) => rowText(r).replace(/ Check .*$/, ""))
    ).toEqual([
      "ORD → DEN · Fri, Dec 4, 10:30 AM CST An aircraft is on record: see that date",
      "DEN → EWR · Fri, Dec 4, 8:00 PM MST An aircraft is on record: see that date",
      // Saturday's ORD to DEN, before the DEN to EWR we hold, is read from today's.
      "ORD → DEN · Sat, Dec 5, about 10:30 AM CST No schedule or aircraft on record yet",
    ]);
  });
});

// The rule at many hours, days and seasons: a lead 26 hours off puts the same
// clock time two hours ahead of now (one to three across a clock change), and
// a lead 20 hours off puts it four hours behind.
describe("undated flight page: the rule at several clocks", () => {
  const clocks = [
    "2026-12-04T00:10:00Z",
    "2026-12-04T05:59:00Z",
    "2026-12-04T07:01:00Z",
    "2026-12-04T12:00:00Z",
    "2026-12-04T23:50:00Z",
    "2026-12-31T22:30:00Z",
    "2027-01-01T00:30:00Z",
    "2027-02-28T20:00:00Z",
    "2027-03-13T18:00:00Z",
    // Denver's lead at 2:30 AM Monday, a time its Sunday skips.
    "2027-03-14T06:30:00Z",
    "2027-03-14T08:30:00Z",
    // London's clocks change two weeks after Denver's.
    "2027-03-28T00:30:00Z",
    "2027-06-30T23:59:00Z",
    "2027-10-31T00:30:00Z",
    "2027-11-06T21:00:00Z",
    // Denver's lead at 1:30 AM Monday, a time its Sunday has twice.
    "2027-11-07T06:30:00Z",
    "2027-11-07T07:30:00Z",
  ];

  test.each(clocks)("at %s", async (iso) => {
    const now = sec(iso);
    for (const origin of ["DEN", "HNL", "EWR", "GUM", "LHR"]) {
      const ahead = at(now);
      starlinkTail(ahead, "N601UX");
      held(ahead, "N601UX", origin, "SFO", now + 26 * HOUR, now);
      const unknown = await page(ahead);
      expect(unknown.status).toBe(200);
      expect(unknown.opening).toMatch(
        /^Not known yet for UA5763 from [A-Z]{3} to SFO on [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{4}: /
      );
      expect(unknown.opening).not.toMatch(/^(Yes|No|Likely yes)\b/);
      expect(unknown.shared).toStartWith("Not known yet for ");
      // The day it names is the one its own link looks up, and is not the lead's.
      const linked = unknown.header.match(
        /id="check-unheld-date" href="[^"?]*\/(\d{4}-\d{2}-\d{2})\?origin=[A-Z]{3}&amp;destination=SFO"/
      );
      expect(linked).not.toBeNull();
      const named =
        unknown.opening.match(/^Not known yet for UA5763 from [A-Z]{3} to SFO on ([^:]+): /)?.[1] ??
        "";
      expect(
        new Date(`${linked?.[1]}T12:00:00Z`).toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        })
      ).toBe(named);
      expect(unknown.opening).not.toContain(`. On ${named.replace(/, \d{4}$/, "")}`);
      ahead.close();

      const gone = at(now);
      starlinkTail(gone, "N601UX");
      held(gone, "N601UX", origin, "SFO", now + 20 * HOUR, now);
      const yes = await page(gone);
      expect(yes.opening).toMatch(/^Yes: as of /);
      expect(yes.html).not.toContain("data-unheld-departure");
      gone.close();
      db = undefined;
    }
  });
});

describe("unheldDeparturesBefore", () => {
  const now = sec("2026-12-04T14:00:00Z");
  const leg = (origin: string, destination: string, departure: number) => ({
    origin,
    destination,
    departure,
  });

  test("reads a leg's clock time from its nearest known day, the schedule ahead over a day flown", () => {
    const lead = sec("2026-12-06T03:00:00Z");
    const out = unheldDeparturesBefore({
      now,
      leadDeparture: lead,
      known: [
        leg("ORD", "DEN", sec("2026-12-03T16:30:00Z")),
        leg("ORD", "DEN", sec("2026-12-05T17:15:00Z")),
        leg("ORD", "DEN", sec("2026-11-30T15:00:00Z")),
      ],
      held: [leg("ORD", "DEN", sec("2026-12-05T17:15:00Z"))],
    });
    // December 4 is a day from each of the 3rd and the 5th: the 5th's time.
    expect(out).toEqual([
      {
        origin: "ORD",
        destination: "DEN",
        expected: sec("2026-12-04T17:15:00Z"),
        zone: "America/Chicago",
        date: "2026-12-04",
        scheduled: false,
        named: false,
      },
    ]);
  });

  test("two times for one airport's day: the first given, the freshest source, stands", () => {
    const out = unheldDeparturesBefore({
      now,
      leadDeparture: sec("2026-12-06T03:00:00Z"),
      // The schedule's retimed 11:15 AM, then the log's older 10:30 AM.
      known: [
        leg("ORD", "DEN", sec("2026-12-05T17:15:00Z")),
        leg("ORD", "DEN", sec("2026-12-05T16:30:00Z")),
      ],
      held: [leg("ORD", "DEN", sec("2026-12-05T17:15:00Z"))],
    });
    expect(out.map((u) => u.expected)).toEqual([sec("2026-12-04T17:15:00Z")]);
  });

  test("a number leaves an airport once a day, wherever it was bound the day we knew it", () => {
    // Held DEN to EWR today; yesterday the number went DEN to IAD.
    const today = sec("2026-12-04T20:00:00Z");
    const base = {
      now,
      leadDeparture: sec("2026-12-05T20:00:00Z"),
      known: [leg("DEN", "IAD", today - DAY), leg("DEN", "EWR", today)],
    };
    expect(unheldDeparturesBefore({ ...base, held: [leg("DEN", "EWR", today)] })).toEqual([]);
    // Unheld, it is named with the destination of the day its time is read from.
    expect(
      unheldDeparturesBefore({
        ...base,
        known: [leg("DEN", "IAD", today - DAY), leg("DEN", "EWR", today + DAY)],
        held: [],
      }).map((u) => `${u.origin}>${u.destination} ${u.date}`)
    ).toEqual(["DEN>EWR 2026-12-04"]);
  });

  test("no time is read from a leg the number is off, unless it is down to fly it that day", () => {
    const today = sec("2026-12-04T20:00:00Z");
    const before = {
      now,
      leadDeparture: sec("2026-12-06T02:00:00Z"),
      held: [],
      off: (l: { destination: string }) => l.destination === "IAD",
    };
    const named = (known: ReturnType<typeof leg>[]) =>
      unheldDeparturesBefore({ ...before, known }).map((u) => `${u.destination} ${u.date}`);
    const old = leg("DEN", "IAD", today - DAY);
    expect(named([old])).toEqual([]);
    // Its new leg from there is, though last flown longer ago.
    expect(named([old, leg("DEN", "EWR", today - 2 * DAY)])).toEqual([
      "EWR 2026-12-04",
      "EWR 2026-12-05",
    ]);
    expect(named([old, leg("DEN", "IAD", today)])).toEqual(["IAD 2026-12-04"]);
  });

  test("airports the number has left on one same day are one route, through a chain of days", () => {
    const lead = sec("2026-12-05T02:00:00Z");
    const known = [
      // Wednesday: DEN to SFO, SFO to SEA. Thursday: ORD to DEN, DEN to SFO.
      leg("DEN", "SFO", sec("2026-12-02T21:00:00Z")),
      leg("SFO", "SEA", sec("2026-12-03T02:00:00Z")),
      leg("ORD", "DEN", sec("2026-12-03T16:30:00Z")),
      leg("DEN", "SFO", sec("2026-12-03T21:00:00Z")),
      // Tuesday, alone: another route.
      leg("EWR", "ATL", sec("2026-12-01T18:03:00Z")),
      leg("SFO", "SEA", lead),
    ];
    const out = unheldDeparturesBefore({
      now,
      leadDeparture: lead,
      known,
      held: [leg("SFO", "SEA", lead)],
    });
    expect(out.map((u) => `${u.origin}>${u.destination} ${u.date}`)).toEqual([
      "ORD>DEN 2026-12-04",
      "DEN>SFO 2026-12-04",
    ]);
  });

  test("legs never held on one same day are not read onto each other's days", () => {
    const lead = sec("2026-12-05T03:00:00Z");
    const today = leg("DEN", "EWR", lead);
    const tomorrow = [leg("ORD", "DEN", sec("2026-12-05T16:30:00Z"))];
    const ask = (known: (typeof today)[]) =>
      unheldDeparturesBefore({ now, leadDeparture: lead, known, held: [today] }).map(
        (u) => `${u.origin}>${u.destination} ${u.date}`
      );
    // ORD to DEN is held for tomorrow alone: it may be tomorrow's route only.
    expect(ask([today, ...tomorrow])).toEqual([]);
    // Held beside DEN to EWR on one day, it is the same day's flying.
    expect(ask([today, ...tomorrow, leg("DEN", "EWR", lead + DAY)])).toEqual([
      "ORD>DEN 2026-12-04",
    ]);
  });

  const said = (out: UnheldDeparture[]) =>
    out.map((u) => `${u.origin ?? "?"}>${u.destination ?? "?"} ${u.date}`);

  test("a day we know nothing of takes a route only where the days either side of it agree", () => {
    const lead = sec("2026-12-05T18:03:00Z");
    const saturday = leg("EWR", "ATL", lead);
    const ask = (known: (typeof saturday)[]) =>
      said(unheldDeparturesBefore({ now, leadDeparture: lead, known, held: [saturday] }));
    // One side known: it speaks.
    expect(ask([saturday])).toEqual(["EWR>ATL 2026-12-04"]);
    // Thursday and Saturday on one route: Friday's too.
    expect(ask([saturday, leg("EWR", "ATL", sec("2026-12-03T18:03:00Z"))])).toEqual([
      "EWR>ATL 2026-12-04",
    ]);
    // Thursday on another: an odd Saturday or a new schedule, and Friday is
    // named with no route. The schedule still to fly does not outrank it.
    expect(ask([saturday, leg("ROC", "ORD", sec("2026-12-03T22:00:00Z"))])).toEqual([
      "?>? 2026-12-04",
    ]);
    // Nor does last Friday settle it: the week between may hold a change.
    expect(
      ask([
        saturday,
        leg("ROC", "ORD", sec("2026-12-03T22:00:00Z")),
        leg("ROC", "ORD", sec("2026-11-27T22:00:00Z")),
      ])
    ).toEqual(["?>? 2026-12-04"]);
  });

  test("a route left at a schedule change is not read from last week's weekday", () => {
    // UA2787's shape on December 4: DEN to PHL through November 30, ORD to
    // FLL from December 1. Last Friday is the old schedule's.
    const lead = sec("2026-12-05T14:58:00Z");
    const early = sec("2026-12-04T13:00:00Z");
    const old = ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"].map((d) =>
      leg("DEN", "PHL", sec(`${d}T21:00:00Z`))
    );
    const since = ["2026-12-01", "2026-12-02", "2026-12-03"].map((d) =>
      leg("ORD", "FLL", sec(`${d}T14:58:00Z`))
    );
    const known = [leg("ORD", "FLL", lead), ...since, ...old];
    expect(
      said(
        unheldDeparturesBefore({
          now: early,
          leadDeparture: lead,
          known,
          held: [leg("ORD", "FLL", lead)],
        })
      )
    ).toEqual(["ORD>FLL 2026-12-04"]);
    // Past Friday's own departure nothing is left to name: not Denver's 2:00 PM.
    expect(
      unheldDeparturesBefore({
        now: sec("2026-12-04T18:45:00Z"),
        leadDeparture: lead,
        known,
        held: [leg("ORD", "FLL", lead)],
      })
    ).toEqual([]);
  });

  test("a day between two routes is returned once, with no airports, at the soonest time it may leave", () => {
    const lead = sec("2026-12-05T14:58:00Z");
    const known = [
      leg("ORD", "FLL", lead),
      leg("DEN", "PHL", sec("2026-12-03T21:00:00Z")),
      leg("DEN", "PHL", sec("2026-12-02T21:00:00Z")),
    ];
    const ask = (at: number) =>
      unheldDeparturesBefore({ now: at, leadDeparture: lead, known, held: [known[0]] });
    expect(ask(sec("2026-12-04T13:00:00Z"))).toEqual([
      {
        origin: null,
        destination: null,
        expected: sec("2026-12-04T14:58:00Z"),
        zone: "America/Chicago",
        date: "2026-12-04",
        scheduled: false,
        named: false,
      },
    ]);
    // Chicago's hour gone, Denver's is the one still to come.
    expect(ask(sec("2026-12-04T18:45:00Z"))).toEqual([
      {
        origin: null,
        destination: null,
        expected: sec("2026-12-04T21:00:00Z"),
        zone: "America/Denver",
        date: "2026-12-04",
        scheduled: false,
        named: false,
      },
    ]);
    expect(ask(sec("2026-12-04T22:30:00Z"))).toEqual([]);
  });

  test("the same weekday of an earlier week, on another route in an unchanged schedule, leaves the day without one", () => {
    // Saturday, December 5. ROC to ORD on Friday and on Sunday; last Saturday
    // the number flew EWR to ATL, between days of ROC to ORD.
    const at = sec("2026-12-05T12:00:00Z");
    const lead = sec("2026-12-06T22:00:00Z");
    const known = [
      leg("ROC", "ORD", lead),
      leg("ROC", "ORD", sec("2026-12-04T22:00:00Z")),
      leg("EWR", "ATL", sec("2026-11-28T18:03:00Z")),
    ];
    const ask = (earlier: { origin: string; date: string }[]) =>
      said(
        unheldDeparturesBefore({ now: at, leadDeparture: lead, known, held: [known[0]], earlier })
      );
    // ROC to ORD was flown before that Saturday too: nothing new since, so
    // Saturdays may be EWR to ATL's, and no route is named.
    expect(ask([{ origin: "ROC", date: "2026-11-27" }])).toEqual(["?>? 2026-12-05"]);
    // Two Saturdays back counts the same when last Saturday is not known.
    expect(
      said(
        unheldDeparturesBefore({
          now: at,
          leadDeparture: lead,
          known: known.slice(0, 2),
          held: [known[0]],
          earlier: [
            { origin: "ROC", date: "2026-11-20" },
            { origin: "EWR", date: "2026-11-21" },
          ],
        })
      )
    ).toEqual(["?>? 2026-12-05"]);
    // ROC to ORD first seen after it: a new schedule, and that Saturday is the old one's.
    expect(ask([])).toEqual(["ROC>ORD 2026-12-05"]);
    expect(ask([{ origin: "EWR", date: "2026-11-27" }])).toEqual(["ROC>ORD 2026-12-05"]);
    // Four Saturdays back is the furthest read; a fifth is not.
    const weeksBack = (friday: string, saturday: string) =>
      said(
        unheldDeparturesBefore({
          now: at,
          leadDeparture: lead,
          known: known.slice(0, 2),
          held: [known[0]],
          earlier: [
            { origin: "ROC", date: friday },
            { origin: "EWR", date: saturday },
          ],
        })
      );
    expect(weeksBack("2026-11-06", "2026-11-07")).toEqual(["?>? 2026-12-05"]);
    expect(weeksBack("2026-10-30", "2026-10-31")).toEqual(["ROC>ORD 2026-12-05"]);
    // The nearest Saturday we know settles it: last week's on ROC to ORD
    // outweighs an EWR to ATL two weeks before that.
    expect(
      said(
        unheldDeparturesBefore({
          now: at,
          leadDeparture: lead,
          known: known.slice(0, 2),
          held: [known[0]],
          earlier: [
            { origin: "ROC", date: "2026-11-28" },
            { origin: "EWR", date: "2026-11-14" },
            { origin: "ROC", date: "2026-11-13" },
          ],
        })
      )
    ).toEqual(["ROC>ORD 2026-12-05"]);
  });

  test("a known day more than a week off says nothing of the day", () => {
    // DEN to PHL eight days before Friday, December 4: only Saturday's ORD to FLL speaks.
    const lead = sec("2026-12-05T14:58:00Z");
    const ask = (date: string) =>
      said(
        unheldDeparturesBefore({
          now: sec("2026-12-04T13:00:00Z"),
          leadDeparture: lead,
          known: [leg("ORD", "FLL", lead)],
          held: [leg("ORD", "FLL", lead)],
          earlier: [{ origin: "DEN", date }],
        })
      );
    expect(ask("2026-11-26")).toEqual(["ORD>FLL 2026-12-04"]);
    expect(ask("2026-11-27")).toEqual(["?>? 2026-12-04"]);
  });

  test("two days in a row with no agreed route are a row each, on a page asked about one leg too", () => {
    const lead = sec("2026-12-06T14:58:00Z");
    const known = [
      leg("ORD", "FLL", lead),
      leg("DEN", "PHL", sec("2026-12-03T21:00:00Z")),
      leg("DEN", "PHL", sec("2026-12-02T21:00:00Z")),
    ];
    const ask = (asked?: (d: { origin: string }) => boolean) =>
      unheldDeparturesBefore({
        now: sec("2026-12-04T13:00:00Z"),
        leadDeparture: lead,
        known,
        held: [known[0]],
        asked,
      });
    expect(said(ask())).toEqual(["?>? 2026-12-04", "?>? 2026-12-05"]);
    expect(ask().map((u) => u.expected)).toEqual([
      sec("2026-12-04T14:58:00Z"),
      sec("2026-12-05T14:58:00Z"),
    ]);
    // Asked about ORD to FLL: the days are still named, and still without it.
    expect(said(ask((d) => d.origin === "ORD"))).toEqual(["?>? 2026-12-04", "?>? 2026-12-05"]);
  });

  test("an airport its route has flown two days without is dropped from it; one day is not enough", () => {
    // UA1297's shape: PHX to DEN to SJC through November 30, PHX to DEN alone since.
    const at = sec("2026-12-04T18:45:00Z");
    const lead = sec("2026-12-06T16:00:00Z");
    const both = ["2026-11-29", "2026-11-30"].flatMap((d) => [
      leg("PHX", "DEN", sec(`${d}T16:00:00Z`)),
      leg("DEN", "SJC", sec(`${d}T20:00:00Z`)),
    ]);
    const alone = (days: string[]) => days.map((d) => leg("PHX", "DEN", sec(`${d}T16:00:00Z`)));
    const ask = (days: string[]) =>
      said(
        unheldDeparturesBefore({
          now: at,
          leadDeparture: lead,
          known: [leg("PHX", "DEN", lead), ...alone(days), ...both],
          held: [leg("PHX", "DEN", lead), ...alone(days.filter((d) => d === "2026-12-04"))],
        })
      );
    // Today's DEN leg is named with no route: the days since do not say it
    // is gone, and today's PHX leg is held, so its check is told the leg.
    const today = (days: string[]) =>
      unheldDeparturesBefore({
        now: at,
        leadDeparture: lead,
        known: [leg("PHX", "DEN", lead), ...alone(days), ...both],
        held: [leg("PHX", "DEN", lead), ...alone(days.filter((d) => d === "2026-12-04"))],
      });
    expect(ask(["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"])).toEqual([
      "?>? 2026-12-04",
      "PHX>DEN 2026-12-05",
    ]);
    expect(today(["2026-12-04", "2026-12-03"])[0]).toMatchObject({
      expected: sec("2026-12-04T20:00:00Z"),
      sameDayLeg: { origin: "DEN", destination: "SJC" },
    });
    // Saturday's is not listed beside the named PHX leg.
    expect(said(today(["2026-12-04", "2026-12-03"])).filter((x) => x.endsWith("12-05"))).toEqual([
      "PHX>DEN 2026-12-05",
    ]);
    // Two days without it are enough: today's and the lead's.
    expect(ask(["2026-12-04"])).toEqual(["?>? 2026-12-04", "PHX>DEN 2026-12-05"]);
    // Seen without it on the lead's day alone, the leg may be on a plane we do not follow.
    const once = unheldDeparturesBefore({
      now: sec("2026-12-01T18:45:00Z"),
      leadDeparture: sec("2026-12-02T16:00:00Z"),
      known: [leg("PHX", "DEN", sec("2026-12-02T16:00:00Z")), ...both],
      held: [leg("PHX", "DEN", sec("2026-12-02T16:00:00Z"))],
    });
    expect(said(once)).toEqual(["DEN>SJC 2026-12-01"]);
  });

  test("days after a departure do not take it away: a dropped airport is left out only on later days", () => {
    // DEN to SJC is logged for today and on no day ahead: today's own departure still stands.
    const at = sec("2026-12-04T17:30:00Z");
    const ahead = [
      leg("PHX", "DEN", sec("2026-12-05T16:00:00Z")),
      leg("PHX", "DEN", sec("2026-12-06T16:00:00Z")),
    ];
    const today = unheldDeparturesBefore({
      now: at,
      leadDeparture: ahead[0].departure,
      known: [
        ...ahead,
        leg("PHX", "DEN", sec("2026-12-04T16:00:00Z")),
        leg("DEN", "SJC", sec("2026-12-04T20:00:00Z")),
      ],
      held: ahead,
    });
    expect(today.map((u) => [u.origin, u.destination, u.expected, u.scheduled])).toEqual([
      ["DEN", "SJC", sec("2026-12-04T20:00:00Z"), true],
    ]);
    // The lead leaves PHX and the two days after it are held from DEN alone:
    // a day before the lead, between two that left PHX, still expects it.
    const lead = leg("PHX", "DEN", sec("2026-12-05T16:00:00Z"));
    const after = ["2026-12-06", "2026-12-07"].map((d) => leg("DEN", "SJC", sec(`${d}T20:00:00Z`)));
    const before = [
      leg("PHX", "DEN", sec("2026-12-03T16:00:00Z")),
      leg("DEN", "SJC", sec("2026-12-03T20:00:00Z")),
    ];
    expect(
      said(
        unheldDeparturesBefore({
          now: sec("2026-12-04T14:00:00Z"),
          leadDeparture: lead.departure,
          known: [lead, ...after, ...before],
          held: [lead, ...after],
        })
      )
    ).toEqual(["PHX>DEN 2026-12-04", "DEN>SJC 2026-12-04"]);
  });

  test("an earlier day gives a route and never a time", () => {
    const lead = sec("2026-12-05T18:03:00Z");
    expect(
      unheldDeparturesBefore({
        now,
        leadDeparture: lead,
        known: [leg("EWR", "ATL", lead)],
        held: [leg("EWR", "ATL", lead)],
        earlier: [
          { origin: "ROC", date: "2026-12-03" },
          { origin: "XXX", date: "2026-12-03" },
          { origin: "ROC", date: "not a date" },
        ],
      })
    ).toEqual([
      {
        origin: null,
        destination: null,
        expected: sec("2026-12-04T18:03:00Z"),
        zone: "America/New_York",
        date: "2026-12-04",
        scheduled: false,
        named: false,
      },
    ]);
  });

  test("a day we know of speaks for itself, over the same weekday last week", () => {
    // Held today on ROC to ORD; last Friday the number flew EWR to ATL.
    const today = leg("ROC", "ORD", sec("2026-12-04T22:00:00Z"));
    expect(
      unheldDeparturesBefore({
        now,
        leadDeparture: today.departure,
        known: [today, leg("EWR", "ATL", sec("2026-11-27T18:03:00Z"))],
        held: [today],
      })
    ).toEqual([]);
  });

  test("the asked leg narrows what is returned, not what a day is known to fly", () => {
    const lead = sec("2026-12-05T18:03:00Z");
    const known = [leg("ROC", "ORD", sec("2026-12-04T22:00:00Z")), leg("EWR", "ATL", lead)];
    // Friday flies ROC to ORD; asked about EWR to ATL, Friday is still not its day.
    expect(
      unheldDeparturesBefore({
        now,
        leadDeparture: lead,
        known,
        held: known,
        asked: (d) => d.origin === "EWR",
      })
    ).toEqual([]);
  });

  test("named only for a day whose own time we hold", () => {
    const lead = sec("2026-12-06T03:00:00Z");
    const today = leg("ORD", "DEN", sec("2026-12-04T16:30:00Z"));
    const flags = (known: (typeof today)[], named: (typeof today)[]) =>
      unheldDeparturesBefore({ now, leadDeparture: lead, known, held: [], named }).map(
        (u) => `${u.date} ${u.scheduled} ${u.named}`
      );
    expect(flags([today], [today])).toEqual(["2026-12-04 true true", "2026-12-05 false false"]);
    expect(flags([today], [])).toEqual(["2026-12-04 true false", "2026-12-05 false false"]);
    // A page asked about another leg knows no time for the day: nothing is named.
    expect(flags([leg("ORD", "DEN", sec("2026-12-05T16:30:00Z"))], [today])).toEqual([
      "2026-12-04 false false",
      "2026-12-05 true false",
    ]);
  });

  test("keeps the wall clock across a change of the clocks", () => {
    // Sunday, March 14, 2027: Denver moves an hour ahead at 2:00 AM.
    const at0 = sec("2027-03-13T20:00:00Z");
    const out = unheldDeparturesBefore({
      now: at0,
      leadDeparture: sec("2027-03-14T22:00:00Z"),
      // 4:00 PM MDT on Sunday.
      known: [leg("DEN", "EWR", sec("2027-03-14T22:00:00Z"))],
      held: [leg("DEN", "EWR", sec("2027-03-14T22:00:00Z"))],
    });
    // 4:00 PM MST on Saturday is 23:00 UTC, not 22:00.
    expect(out.map((u) => [u.date, u.expected])).toEqual([
      ["2027-03-13", sec("2027-03-13T23:00:00Z")],
    ]);
  });

  test("an airport with no zone on record, and a leg back to itself, are left out", () => {
    const lead = now + 30 * HOUR;
    expect(
      unheldDeparturesBefore({
        now,
        leadDeparture: lead,
        known: [leg("ZZZ", "EWR", lead - 2 * HOUR), leg("DEN", "DEN", lead - 2 * HOUR)],
        held: [],
      })
    ).toEqual([]);
  });

  test("soonest first, across legs and days", () => {
    const out = unheldDeparturesBefore({
      now,
      leadDeparture: sec("2026-12-06T12:00:00Z"),
      known: [
        leg("EWR", "RDU", sec("2026-12-06T11:35:00Z")),
        leg("RDU", "ORD", sec("2026-12-06T14:55:00Z")),
      ],
      held: [leg("EWR", "RDU", sec("2026-12-06T11:35:00Z"))],
    });
    expect(out.map((u) => `${u.origin} ${u.date}`)).toEqual([
      "RDU 2026-12-04",
      "EWR 2026-12-05",
      "RDU 2026-12-05",
    ]);
    expect(out.every((u, i) => i === 0 || out[i - 1].expected <= u.expected)).toBe(true);
  });
});

describe("the opening sentence and its share text", () => {
  const flight = { flightNumber: FN, airlineName: "United Airlines" } as FlightFacts;
  const T = sec("2026-12-15T16:00:00Z");
  const base: AssignedDeparture = {
    hasStarlink: true,
    verified: true,
    tail: "N601UX",
    aircraft: "ERJ-175",
    wifi: null,
    origin: "DEN",
    destination: "EWR",
    departure: T,
    departureZone: "America/Denver",
    seenAt: T - 26 * HOUR,
  };
  const unheld: UnheldDeparture = {
    origin: "ORD",
    destination: "DEN",
    expected: T - 22 * HOUR,
    zone: "America/Chicago",
    date: "2026-12-14",
    scheduled: false,
    named: false,
  };
  // A longer aircraft phrase takes a shorter form of the share text. In
  // turn it gives up the hour the aircraft was seen at, the reason, the words
  // "for" and "on", then the day it was seen. Every form keeps the flight,
  // both legs and both days.
  const wordings: Array<[AssignedDeparture, string]> = [
    [
      base,
      "Not known yet for UA5763 ORD–DEN on Dec 14: no aircraft yet. Dec 15, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 14, 14:00 UTC.",
    ],
    [
      { ...base, hasStarlink: false, wifi: "no", aircraft: "Bombardier CRJ-200" },
      "Not known yet for UA5763 ORD–DEN on Dec 14: no aircraft yet. Dec 15, 2026: DEN–EWR is assigned N601UX, a CRJ200 with no Wi-Fi, as of Dec 14, 14:00 UTC.",
    ],
    [
      { ...base, hasStarlink: false, wifi: null, aircraft: null },
      "Not known yet for UA5763 ORD–DEN on Dec 14: no aircraft yet. Dec 15, 2026: DEN–EWR is assigned N601UX, an aircraft without Starlink Wi-Fi, as of Dec 14.",
    ],
    [
      { ...base, hasStarlink: false, wifi: "Panasonic", aircraft: "Boeing 737-700" },
      "Not known yet for UA5763 ORD–DEN on Dec 14. Dec 15, 2026: DEN–EWR is assigned N601UX, a 737-700 with Panasonic Wi-Fi, not Starlink, as of Dec 14.",
    ],
    [
      { ...base, verified: false, aircraft: "Boeing 757-200" },
      "UA5763 ORD–DEN, Dec 14: not known yet. Dec 15, 2026: DEN–EWR is assigned N601UX, a 757 listed with Starlink Wi-Fi that we have not verified yet, as of Dec 14.",
    ],
    [
      { ...base, verified: false },
      "UA5763 ORD–DEN, Dec 14: not known yet. Dec 15, 2026: DEN–EWR is assigned N601UX, an E175 listed with Starlink Wi-Fi that we have not verified yet.",
    ],
    [
      { ...base, verified: false, aircraft: "Boeing 737 MAX 10", tail: "N37560" },
      "UA5763 ORD–DEN, Dec 14: not known yet. Dec 15, 2026: DEN–EWR is assigned N37560, a 737 MAX 10 listed with Starlink Wi-Fi that we have not verified yet.",
    ],
  ];

  test.each(wordings.map(([a, said], i) => [i, a, said] as const))(
    "wording %i: both legs named and dated, no verdict word first, inside the limit",
    (_i, a, want) => {
      const lead = firmLead(flight, a, unheld);
      const said = firmDescription(flight, a, 158, unheld);
      expect(lead).toStartWith(
        "Not known yet for UA5763 from ORD to DEN on Monday, December 14, 2026: we have no schedule or aircraft for it. On Tuesday, December 15, UA5763 from DEN to EWR is assigned "
      );
      expect(lead).toEndWith(", as of Dec 14, 2026, 14:00 UTC.");
      expect(said).toBe(want);
      expect(said.length).toBeLessThanOrEqual(158);
      expect(said).not.toMatch(/^(Yes|No|Likely yes)\b/);
      // Without a departure before it, the same aircraft's verdict leads.
      expect(firmLead(flight, a)).toMatch(/^(Yes|No|Likely yes|Probably): as of /);
      expect(firmDescription(flight, a, 158)).toMatch(/^(Yes|No|Likely yes|Probably): as of /);
    }
  );

  test("a day named with no route: no airport of it in the sentence, the snippet or the link", () => {
    const unrouted: UnheldDeparture = { ...unheld, origin: null, destination: null };
    expect(unheldAnswer(flight, unrouted)).toBe(
      "Not known yet for UA5763 on Monday, December 14, 2026"
    );
    expect(firmLead(flight, base, unrouted)).toBe(
      "Not known yet for UA5763 on Monday, December 14, 2026: its route varies by day, and we have no schedule or aircraft for this one. On Tuesday, December 15, UA5763 from DEN to EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 14, 2026, 14:00 UTC."
    );
    expect(unheldDateHref(FN, unrouted)).toBe("/check-flight/UA5763/2026-12-14");
    expect(unheldDateHref(FN, unheld)).toBe(
      "/check-flight/UA5763/2026-12-14?origin=ORD&destination=DEN"
    );
    const forms = wordings.map(([a]) => firmDescription(flight, a, 158, unrouted));
    expect(forms[0]).toBe(
      "Not known yet for UA5763 on Dec 14: no aircraft yet. Dec 15, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 14, 14:00 UTC."
    );
    for (const said of forms) {
      expect(said).toMatch(
        /^(Not known yet for UA5763 on Dec 14[:.] |UA5763, Dec 14: not known yet\. )/
      );
      expect(said).toContain("Dec 15, 2026: DEN–EWR is assigned N");
      expect(said).not.toContain("ORD");
      expect(said).not.toContain("null");
      expect(said.length).toBeLessThanOrEqual(158);
    }
  });

  test("a day named with no route beside one of its departures we hold: the sentence says another departure, the link asks its leg", () => {
    const sameDay: UnheldDeparture = {
      ...unheld,
      origin: null,
      destination: null,
      sameDayLeg: { origin: "ORD", destination: "DEN" },
    };
    expect(unheldAnswer(flight, sameDay)).toBe(
      "Not known yet for UA5763 on Monday, December 14, 2026"
    );
    expect(firmLead(flight, base, sameDay)).toStartWith(
      "Not known yet for UA5763 on Monday, December 14, 2026: it may make another departure that day, and we have no schedule or aircraft for one. On Tuesday, December 15, UA5763 from DEN to EWR is assigned "
    );
    expect(unheldDateHref(FN, sameDay)).toBe(
      "/check-flight/UA5763/2026-12-14?origin=ORD&destination=DEN"
    );
    for (const [a] of wordings) {
      const said = firmDescription(flight, a, 158, sameDay);
      expect(said).toMatch(
        /^(Not known yet for UA5763 on Dec 14[:.] |UA5763, Dec 14: not known yet\. )/
      );
      expect(said).not.toContain("ORD");
      expect(said.length).toBeLessThanOrEqual(158);
    }
  });

  test("a departure with an aircraft on record is not called unknown, in any form", () => {
    const named = { ...unheld, scheduled: true, named: true };
    expect(firmLead(flight, base, named)).toStartWith(
      "Not answered here for UA5763 from ORD to DEN on Monday, December 14, 2026: that day's page says what we know of its aircraft. On Tuesday, December 15, UA5763 from DEN to EWR is assigned "
    );
    for (const [a] of wordings) {
      const said = firmDescription(flight, a, 158, named);
      expect(said).toMatch(
        /^(Not answered here for UA5763 ORD–DEN on Dec 14|UA5763 ORD–DEN, Dec 14: not answered here\.)/
      );
      expect(said).not.toContain("no aircraft");
      expect(said).not.toContain("ot known");
      expect(said.length).toBeLessThanOrEqual(158);
    }
  });
});
