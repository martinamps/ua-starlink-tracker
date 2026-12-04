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
import { firmDescription, firmLead } from "../src/components/check-flight/firm-lead";
import type {
  AssignedDeparture,
  FlightFacts,
  UnheldDeparture,
} from "../src/components/check-flight/types";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { unheldDeparturesBefore } from "../src/server/unheld-departures";
import { addFleet, addFlight, addPlane, makeSyntheticDb, req, sectionOf } from "./helpers";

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
  addPlane(d, tail, null, { aircraft: "Boeing 737-700" });
  addFleet(d, tail, "negative", { aircraftType: "Boeing 737-700", verifiedWifi: wifi });
}

/** The schedule holds `tail` on the departure, read `ago` seconds before now. */
function held(d: Database, tail: string, dep: string, arr: string, departure: number, now: number) {
  addFlight(d, tail, FN, dep, departure, { arrivalAirport: arr, lastUpdated: now - 1800 });
}

async function page(d: Database, path = `/check-flight/${FN}`) {
  const res = await createApp(d).dispatch(req(path, UA_HOST));
  const html = (await res.text()).replace(/<!-- -->/g, "");
  const header = html.match(/<h1[^>]*>.*?<\/h1>(.*?)<\/header>/s)?.[1] ?? "";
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
    opening: paragraphs[0] ?? "",
    caveat: paragraphs.slice(1).join(" "),
    description: meta("description"),
    ogDescription: meta("og:description"),
    title: html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "",
  };
}

/** The opening is the assigned aircraft's own verdict, as it always was. */
function expectVerdictOpening(p: Awaited<ReturnType<typeof page>>, word: "Yes" | "No") {
  expect(p.status).toBe(200);
  expect(p.opening).toMatch(new RegExp(`^${word}: as of `));
  expect(p.header).toContain(`data-verdict="${word.toLowerCase()}"`);
  expect(p.description).toMatch(new RegExp(`^${word}: as of `));
  expect(p.html).not.toContain("data-unheld-departure");
  expect(p.html).not.toContain('id="check-unheld-date"');
}

/** The opening is a departure we hold nothing for, and no verdict word leads any line. */
function expectUnheldOpening(
  p: Awaited<ReturnType<typeof page>>,
  want: { day: string; date: string; from: string; to: string; fn?: string }
) {
  const fn = want.fn ?? FN;
  expect(p.status).toBe(200);
  expect(p.opening).toStartWith(
    `Not known yet for ${want.from} to ${want.to} on ${want.day}: we have no `
  );
  expect(p.opening).toContain(`aircraft for that day's United Airlines flight ${fn}, `);
  expect(p.opening).toContain(". The next departure we have an answer for, from ");
  expect(p.opening).toMatch(/ is assigned N\w+, an? .+, as of [A-Z][a-z]{2} \d{1,2}, \d{4}, /);
  // The words set apart as the answer name the leg and the day, and stop there.
  expect(p.header).toContain(
    `data-verdict="unknown"><strong class="font-semibold">Not known yet for ${want.from} to ${want.to} on ${want.day}</strong>`
  );
  // The answer colour belongs to a verdict; this opening is none.
  expect(p.header).not.toContain("text-success");
  for (const said of [p.opening, p.description, p.ogDescription]) {
    expect(said).not.toMatch(/^(Yes|No|Likely yes)\b/);
  }
  // The snippet names the flight and the leg it has nothing for, then the assigned one.
  expect(p.description).toStartWith(`Not known yet for ${fn} ${want.from}–${want.to} on `);
  expect(p.description).toContain(" is assigned N");
  expect(p.description.length).toBeLessThanOrEqual(158);
  expect(p.ogDescription).toBe(p.description);
  // The dated check for that day, one tap away, in the caveat and in the list.
  const href = `/check-flight/${fn}/${want.date}`;
  expect(p.header).toMatch(new RegExp(`<a id="check-unheld-date" href="${href}" rel="nofollow"`));
  expect(p.caveat).toMatch(
    /^Check [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2} to look up that day's aircraft\. /
  );
  const first = rows(p, fn)[0];
  expect(first).toContain("data-unheld-departure");
  expect(first).toContain(`${want.from} → ${want.to}`);
  expect(first).toMatch(/No (schedule or )?aircraft on record yet/);
  expect(first).toMatch(
    new RegExp(`href="${href}" rel="nofollow"[^>]*>Check [A-Z][a-z]{2} \\d{1,2}<`)
  );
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
      "Not known yet for DEN to EWR on Friday, December 4, 2026: we have no schedule or aircraft for that day's United Airlines flight UA5763, which leaves DEN at about 9:00 AM MST on other days. The next departure we have an answer for, from DEN to EWR on Saturday, December 5, 2026, is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 2026, 13:30 UTC."
    );
    expect(p.description).toBe(
      "Not known yet for UA5763 DEN–EWR on Dec 4: no aircraft yet. Dec 5, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 13:30 UTC."
    );
    // The title names no verdict, and the swap caveat still stands.
    expect(p.title).toContain(`Does ${FN}`);
    expect(p.caveat).toContain("Check Fri, Dec 4 to look up that day's aircraft.");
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
      expect(p.opening.startsWith("Not known yet for DEN to EWR on Friday, December 4, 2026")).toBe(
        unheld
      );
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
    expect(p.opening).toContain("from LAX to EWR on Saturday, December 5, 2026, is assigned");
    expect(p.description).toStartWith("Not known yet for UA5763 LAX–EWR on Dec 4: ");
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
    expect(p.opening).toContain("from NRT to SFO on Sunday, December 6, 2026, is assigned");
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
    });
    expect(p.opening).toContain("which leaves DEN at about 11:30 PM MST on other days.");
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
      expect(p.opening).toContain(
        "we have no aircraft for that day's United Airlines flight UA5763, scheduled to leave DEN at 9:00 AM MST."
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
    expect(p.opening).toContain("which leaves RDU at about 9:55 AM EST on other days.");
    expect(p.opening).toContain(
      "from EWR to RDU on Saturday, December 5, 2026, is assigned N34460"
    );
    expect(p.opening).not.toContain("Not known yet for EWR to RDU");
    // The snippet names both legs: the title beside it names the assigned one alone.
    expect(p.description).toBe(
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
    expect(ahead.opening).toStartWith("Not known yet for RDU to ORD on Friday, December 4, 2026: ");
    expect(ahead.opening).toContain("from RDU to ORD on Saturday, December 5, 2026, is assigned");
    // Half a leg asks the same way: by where it leaves from, or where it lands.
    const from = await page(d, `/check-flight/${FN}?origin=RDU`);
    expect(from.opening).toStartWith("Not known yet for RDU to ORD on Friday, December 4, 2026: ");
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
    expect(p.opening).toContain("from ORD to MKE on Friday, December 4, 2026, is assigned N601UX");
    expect(p.header).toContain(">Add the ORD to MKE departure on Dec 4 to your calendar</a>");
    expect(p.description).toStartWith("Not known yet for UA5763 ABE–ORD on Dec 4: ");
    expect(p.description).toContain("Dec 4, 2026: ORD–MKE is assigned N601UX");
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
    // Wednesday 10:30 AM in Chicago, on a plane the schedule has since let go.
    logged(d, "N605UX", "ORD", "DEN", sec("2026-12-02T16:30:00Z"), sec("2026-12-02T10:00:00Z"));
    const p = await page(d);
    expectUnheldOpening(p, {
      day: "Friday, December 4, 2026",
      date: "2026-12-04",
      from: "ORD",
      to: "DEN",
    });
    expect(p.opening).toContain("which leaves ORD at about 10:30 AM CST on other days.");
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
      const p = await page(d);
      expect(p.status).toBe(200);
      expect(p.opening.startsWith("Not known yet for ORD to DEN on Friday, December 4, 2026")).toBe(
        read
      );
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
    expect(p.opening).toContain(
      "we have no aircraft for that day's United Airlines flight UA5763, scheduled to leave ORD at 10:30 AM CST."
    );
    expect(p.opening).not.toContain("on other days");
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
      "Not answered here for ORD to DEN on Friday, December 4, 2026: an aircraft is on record for that day's United Airlines flight UA5763, scheduled to leave ORD at 10:30 AM CST, and that day's page says what we know of it. The next departure we have an answer for, from DEN to EWR on Friday, December 4, 2026, is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 2026, 13:30 UTC."
    );
    expect(p.header).toContain('data-verdict="unknown"');
    expect(p.header).not.toContain("text-success");
    expect(p.description).toBe(
      "Not answered here for UA5763 ORD–DEN on Dec 4: see that date. Dec 4, 2026: DEN–EWR is assigned N601UX, an E175 with Starlink Wi-Fi, as of Dec 4, 13:30 UTC."
    );
    expect(p.description.length).toBeLessThanOrEqual(158);
    expect(p.header).toContain('<a id="check-unheld-date" href="/check-flight/UA5763/2026-12-04"');
    expect(rowText(rows(p)[0])).toBe(
      "ORD → DEN · Fri, Dec 4, 10:30 AM CST An aircraft is on record: see that date Check Dec 4"
    );
    // Half an hour past its time it is still the flight someone may be boarding,
    // and still not one this page has an answer for.
    setSystemTime(new Date(sec("2026-12-04T17:00:00Z") * 1000));
    expect((await page(d)).opening).toStartWith(
      "Not answered here for ORD to DEN on Friday, December 4, 2026: "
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
    expect(p.opening).toContain("we have no aircraft for that day's United Airlines flight");
    expect(p.opening).toContain("scheduled to leave ORD at 10:30 AM CST.");
  });

  test("a date the schedule answers part of: the other leg's logged plane is not called unknown", async () => {
    // Today's later leg is on a Starlink plane we follow, so the date's
    // logged no for the earlier leg is not read back as the lead. The page
    // must not say it has no aircraft for that leg: the date's page names it.
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T03:00:00Z"), NOW);
    addFleet(d, "N17719", "negative", { aircraftType: "Boeing 737-700", verifiedWifi: "Viasat" });
    logged(d, "N17719", "ORD", "DEN", sec("2026-12-04T16:30:00Z"), NOW - 600);
    const p = await page(d);
    expect(p.status).toBe(200);
    expect(p.opening).toStartWith(
      "Not answered here for ORD to DEN on Friday, December 4, 2026: an aircraft is on record"
    );
    expect(p.opening).not.toContain("we have no");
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
      "from DEN to EWR on Saturday, December 5, 2026, is assigned N17719, a 737-700 with Viasat Wi-Fi, not Starlink, as of "
    );
    // Once today's has gone, the logged no leads as it did.
    setSystemTime(new Date(sec("2026-12-04T17:30:00Z") * 1000));
    expectVerdictOpening(await page(d), "No");
  });
  test("a Starlink plane a lookup named for today, newer than its schedule's last read, is held", async () => {
    // The dated page answers from this sighting, so today is not unknown.
    const d = at(NOW);
    starlinkTail(d, "N601UX");
    starlinkTail(d, "N605UX");
    held(d, "N601UX", "DEN", "EWR", sec("2026-12-05T16:00:00Z"), NOW);
    d.query(
      "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1 WHERE TailNumber = 'N605UX'"
    ).run(NOW - 2 * HOUR);
    logged(d, "N605UX", "DEN", "EWR", sec("2026-12-04T16:00:00Z"), NOW - 60);
    const p = await page(d);
    expectVerdictOpening(p, "Yes");
    expect(p.opening).toContain("on Saturday, December 5, 2026 is assigned N601UX");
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
    expect(p.opening).toStartWith("Not known yet for ORD to DEN on Friday, December 4, 2026: ");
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

  test("Alaska's site follows the same rule", async () => {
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
    expect(opening).toStartWith("Not known yet for SEA to PDX on Friday, December 4, 2026: ");
    expect(opening).toContain(
      "that day's Alaska Airlines flight AS2305, which leaves SEA at about"
    );
    expect(opening).toContain("on Saturday, December 5, 2026, is assigned N623QX");
    expect(html).toContain('href="/check-flight/AS2305/2026-12-04"');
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
        /^Not known yet for [A-Z]{3} to SFO on [A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{4}: /
      );
      expect(unknown.opening).not.toMatch(/^(Yes|No|Likely yes)\b/);
      expect(unknown.description).toStartWith("Not known yet for ");
      // The day it names is the one its own link looks up, and is not the lead's.
      const linked = unknown.header.match(
        /id="check-unheld-date" href="[^"]*\/(\d{4}-\d{2}-\d{2})"/
      );
      expect(linked).not.toBeNull();
      const named =
        unknown.opening.match(/^Not known yet for [A-Z]{3} to SFO on ([^:]+): /)?.[1] ?? "";
      expect(
        new Date(`${linked?.[1]}T12:00:00Z`).toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        })
      ).toBe(named);
      expect(unknown.opening).not.toContain(`on ${named}, is assigned`);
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

describe("the opening sentence and its search description", () => {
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
  // A longer aircraft phrase takes a shorter form of the description. In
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
        "Not known yet for ORD to DEN on Monday, December 14, 2026: we have no schedule or aircraft for that day's United Airlines flight UA5763, which leaves ORD at about 12:00 PM CST on other days. The next departure we have an answer for, from DEN to EWR on Tuesday, December 15, 2026, is assigned "
      );
      expect(lead).toEndWith(", as of Dec 14, 2026, 14:00 UTC.");
      expect(said).toBe(want);
      expect(said.length).toBeLessThanOrEqual(158);
      expect(said).not.toMatch(/^(Yes|No|Likely yes)\b/);
      // Without a departure before it, the same aircraft's verdict leads.
      expect(firmLead(flight, a)).toMatch(/^(Yes|No|Likely yes): as of /);
      expect(firmDescription(flight, a, 158)).toMatch(/^(Yes|No|Likely yes): as of /);
    }
  );

  test("a departure with an aircraft on record is not called unknown, in any form", () => {
    const named = { ...unheld, scheduled: true, named: true };
    expect(firmLead(flight, base, named)).toStartWith(
      "Not answered here for ORD to DEN on Monday, December 14, 2026: an aircraft is on record for that day's United Airlines flight UA5763, scheduled to leave ORD at 12:00 PM CST, and that day's page says what we know of it. The next departure we have an answer for, "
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
