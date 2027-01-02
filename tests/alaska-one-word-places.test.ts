/**
 * Alaska's "likely" in the places beside the flight page's own answer
 * (alaska-one-word.test.ts): the lists of flights, a day of several legs, a
 * plane that changed, the notice about it, the home pages and the assistants'
 * lists. Each names a listed 737 as likely and an E175 without a doubt.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { yesBasis } from "../src/airlines/starlink-basis";
import { everyPlaneHasIt, resolveFlightVerdict } from "../src/api/check-flight-core";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { airPlanesSvg, expandAir } from "../src/client/air-board";
import { type CheckAnyBody, checkAnyLead } from "../src/client/flight-search";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { replaceFleetProgress } from "../src/database/database";
import { noticeFor } from "../src/database/flight-notice";
import { createReaderFactory } from "../src/database/reader";
import { createApp, shownNoticeLegs } from "../src/server/app";
import { onboardAnswer } from "../src/server/onboard-answer";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const TOMORROW = utcDay((now + DAY) * 1000);
const DEPARTS = Math.floor(Date.parse(`${TOMORROW}T20:00:00Z`) / 1000);
const LATER = utcDay((now + 13 * DAY) * 1000);
const FLOWN = utcDay((now - 2 * DAY) * 1000);

const E175 = "N640QX";
const LISTED = "N512AS";
const LISTED_TOO = "N801AK";
const UNLISTED = "N900AS";
const A330 = "N380HA";
const OTHER_WIFI = "N901AS";

let db: Database;
let app: ReturnType<typeof createApp>;

function assign(fn: string, tail: string, from: string, to: string, hours = 0, seenAt = now): void {
  const departure = DEPARTS + hours * HOUR;
  const leg = { departure_airport: from, arrival_airport: to };
  const row = {
    flight_number: fn,
    ...leg,
    departure_time: departure,
    arrival_time: departure + HOUR,
  };
  logFlightAssignments(db, tail === A330 ? "HA" : "AS", tail, [row], seenAt, seenAt, "poll");
  if (seenAt !== now) return;
  addFlight(db, tail, fn, from, departure, {
    airline: tail === A330 ? "HA" : "AS",
    arrivalAirport: to,
    lastUpdated: now,
  });
}

beforeAll(() => {
  setSystemTime(new Date(now * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  for (const [tail, airline, aircraftType, listed] of [
    [E175, "AS", "Embraer E175LR", true],
    [LISTED, "AS", "Boeing 737-890", true],
    [LISTED_TOO, "AS", "Boeing 737 MAX 8", true],
    [UNLISTED, "AS", "Boeing 737-990ER", false],
    [A330, "HA", "Airbus A330-243", true],
  ] as const) {
    addFleet(db, tail, listed ? "confirmed" : "unknown", { airline, aircraftType });
    if (listed) addPlane(db, tail, null, { airline, aircraft: aircraftType });
  }
  addFleet(db, OTHER_WIFI, "negative", {
    airline: "AS",
    aircraftType: "Boeing 737-990ER",
    verifiedWifi: "Intelsat",
  });
  assign("AS2106", E175, "SEA", "SFO");
  assign("AS672", LISTED, "SEA", "SFO");
  assign("AS3301", LISTED, "SEA", "BOI");
  assign("AS3301", UNLISTED, "BOI", "LAX", 4);
  assign("AS3302", E175, "BOI", "SEA");
  assign("AS3302", A330, "SEA", "HNL", 4);
  const inTheAir = (now - HOUR / 2 - DEPARTS) / HOUR;
  assign("AS2108", E175, "PDX", "BOI", inTheAir);
  assign("AS676", LISTED, "PDX", "SFO", inTheAir);
  assign("AS674", LISTED, "SEA", "SFO", 0, now - DAY);
  assign("AS674", LISTED_TOO, "SEA", "SFO");
  // Each leg's plane changed: one without Starlink for a listed one, then a listed one for an E175.
  assign("AS679", OTHER_WIFI, "SEA", "BOI", 0, now - DAY);
  assign("AS679", LISTED, "SEA", "BOI");
  assign("AS679", LISTED_TOO, "BOI", "LAX", 4, now - DAY);
  assign("AS679", E175, "BOI", "LAX", 4);
  assign("AS681", E175, "SEA", "SFO", 0, now - DAY);
  assign("AS681", LISTED_TOO, "SEA", "SFO");
  assign("AS682", LISTED, "SEA", "BOI", 0, now - DAY);
  assign("AS682", E175, "SEA", "BOI");
  assign("AS682", OTHER_WIFI, "BOI", "LAX", 4, now - DAY);
  assign("AS682", LISTED_TOO, "BOI", "LAX", 4);
  const left = Math.floor(Date.parse(`${FLOWN}T16:00:00Z`) / 1000);
  for (const [fn, tail, from, to, hours] of [
    ["AS675", LISTED, "SEA", "BOI", 0],
    ["AS675", LISTED_TOO, "BOI", "LAX", 4],
    ["AS677", LISTED, "SEA", "BOI", 0],
    ["AS677", UNLISTED, "BOI", "LAX", 4],
  ] as const) {
    const at = left + hours * HOUR;
    const leg = { departure_airport: from, arrival_airport: to };
    const row = { flight_number: fn, ...leg, departure_time: at, arrival_time: at + HOUR };
    logFlightAssignments(db, "AS", tail, [row], at - HOUR, at - HOUR, "poll");
  }
  const early = left - 3 * HOUR;
  const leg = { departure_airport: "SEA", arrival_airport: "GEG" };
  const row = { flight_number: "AS683", ...leg, departure_time: left, arrival_time: left + HOUR };
  logFlightAssignments(db, "AS", LISTED, [row], early, early, "poll");
  for (const fn of ["AS678", "AS2109"]) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'SEA', 'SFO', 7200, ?, ?, 5)`
    ).run(fn, now - 60 * DAY, now - DAY);
  }
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

const calendar = async (fn: string, date: string) =>
  (await bodyOf(app, `/cal/${fn}/${date}.ics`, AS)).text.replace(/\r\n[ \t]/g, "");
const page = async (path: string, host = AS) =>
  readableText(
    (await bodyOf(app, path, host)).text
      .replace(/<(script|style|svg)[\s\S]*?<\/\1>/g, " ")
      .replace(/<!--.*?-->/g, "")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
const reader = () => createReaderFactory(db)("AS");

describe("the lists of flights", () => {
  test("an airport's page marks the listed plane, says why, and leaves the E175", async () => {
    const text = await page("/routes/SEA");
    expect(text).toContain(`${LISTED} likely`);
    expect(text).not.toContain(`${E175} likely`);
    expect(text).toContain("Likely: the plane is listed with Starlink, not confirmed.");
  });

  test("a route's flights do too, on both sites", async () => {
    const path = `/api/route-flights?origin=SEA&destination=SFO&date=${TOMORROW}`;
    const listed = JSON.stringify(await jsonOf(app, path, AS));
    expect(listed).toContain(`${LISTED} · Likely Starlink (listed, not confirmed)`);
    expect(listed).toContain(`${E175} · Starlink`);
    expect(await page("/routes/SEA-SFO", HUB)).toContain(`${LISTED} 737-800 Likely`);
  });

  test("a number's coming departures", async () => {
    expect(await page("/check-flight/AS672")).toContain("Likely Starlink");
    expect(await page("/check-flight/AS2106")).not.toContain("Likely Starlink");
  });

  test("the newest planes on the all-airlines home page", async () => {
    const text = await page("/", HUB);
    const marks = text.split("Listed, not confirmed").length - 1;
    expect(marks).toBe(2);
    const after = text.slice(text.indexOf(E175), text.indexOf(E175) + 60);
    expect(after).not.toContain("Listed, not confirmed");
  });

  test.each([AS, HUB])("the newly equipped page, on %s", async (host) => {
    const { text: html } = await bodyOf(app, "/newly-equipped", host);
    const row = (tail: string) => html.split(`id="${tail}"`)[1]?.split('id="N')[0] ?? "";
    for (const tail of [LISTED, LISTED_TOO])
      expect(row(tail)).toContain("Likely Starlink (listed, not confirmed)");
    expect(row(E175)).toContain(E175);
    expect(row(E175)).not.toContain("Likely Starlink");
    expect(await page("/newly-equipped", host)).toContain(
      "marks an aircraft that is on our list and that we can't confirm: alaskaair.com shows which aircraft flies a flight, not its Wi-Fi."
    );
  });

  test.each([AS, HUB])("the assistants' list of planes, on %s", async (host) => {
    const { text } = await mcpTool(app, host, "list_starlink_aircraft", {});
    expect(text).toContain(`Likely (listed, not confirmed): ${LISTED}`);
    expect(text).not.toContain(`Likely (listed, not confirmed): ${E175}`);
  });
});

test("a plane that only a look-up names", async () => {
  const found = (tail_number: string) => async (fn: string, date: number) =>
    Math.abs(date - DEPARTS) > 16 * HOUR
      ? []
      : [
          {
            tail_number,
            aircraft_model: null,
            origin: "SEA",
            destination: "SFO",
            departure_time: DEPARTS,
            arrival_time: DEPARTS + 2 * HOUR,
            flight_number: fn,
          },
        ];
  const ask = async (fn: string) =>
    (await mcpTool(app, AS, "check_flight", { flight_number: fn, date: TOMORROW })).text;
  setAssignmentFetcher(found(E175));
  const type = await ask("AS2109");
  setAssignmentFetcher(found(LISTED));
  const list = await ask("AS678");
  setAssignmentFetcher(async () => []);
  expect(type).toContain("is assigned to an E175, and every Alaska E175 has Starlink (via live");
  expect(type).toContain(`tail ${E175} — every Alaska E175 has Starlink`);
  expect(list).toStartWith("Likely yes — AS678");
  expect(list).toContain(`tail ${LISTED} — on our list of Starlink aircraft (not confirmed)`);
  // The look-up is stored, and the number's own page lists its departure.
  expect(await page("/check-flight/AS678")).toContain("Likely Starlink");
  expect(await page("/check-flight/AS2109")).not.toContain("Likely Starlink");
});

describe("a day of several legs", () => {
  test("a listed plane on one leg is likely for that leg, on the page and in the calendar", async () => {
    const { text } = await bodyOf(app, `/check-flight/AS3301/${TOMORROW}`, AS);
    expect(readableText(text)).toContain("likely has Starlink on SEA → BOI");
    const event = await calendar("AS3301", TOMORROW);
    expect(event).toContain("Not the whole flight: this is for SEA → BOI");
    const { text: tool } = await mcpTool(app, AS, "check_flight", {
      flight_number: "AS3301",
      date: TOMORROW,
    });
    expect(tool).toContain("likely has Starlink on SEA → BOI");
    expect(tool).toContain("which isn't on our list of Starlink aircraft");
  });

  test("two types that all have it make one plain yes", async () => {
    const text = await page(`/check-flight/AS3302/${TOMORROW}`);
    expect(text).toContain("every Alaska E175 and every Hawaiian A330 has it");
  });

  test("a day flown on listed planes is no surer afterwards", async () => {
    const event = await calendar("AS675", FLOWN);
    expect(event).toContain("likely Starlink");
    expect(event).not.toContain("Starlink ✅");
    expect(await calendar("AS677", FLOWN)).toContain("Not the whole flight: this ");
  });

  test("nor is one last seen on a listed plane hours before it left", async () => {
    expect(await calendar("AS683", FLOWN)).toContain(
      `SEA→GEG · likely was assigned a Starlink plane: ${LISTED}`
    );
  });
});

test("a plane that changed is likely in the note, and planned in a notice a day ahead", async () => {
  expect(await page(`/check-flight/AS674/${TOMORROW}`)).toContain(
    `Both ${LISTED} and ${LISTED_TOO} likely have Starlink.`
  );
  const verdict = await resolveFlightVerdict(AIRLINES.AS, reader(), "AS674", TOMORROW);
  const legs = shownNoticeLegs("AS", verdict as Parameters<typeof shownNoticeLegs>[0], {}, null);
  const sub = { flight_number: "AS674", dep_date: TOMORROW, origin: null };
  const told = { SEA: { tail: LISTED, starlink: true } };
  expect(noticeFor(sub, told, legs)?.body).toEndWith(
    "A Starlink plane is planned (listed, not confirmed), but this can still change."
  );
});

test("a change between a listed plane and another says which of them is likely", async () => {
  const text = await page(`/check-flight/AS681/${TOMORROW}`);
  expect(text).toContain(`${E175} has Starlink, and ${LISTED_TOO} likely does.`);
  const fromListed = await page(`/check-flight/AS679/${TOMORROW}`);
  expect(fromListed).toContain("Starlink gained, likely");
  expect(fromListed).toContain(`${E175} has Starlink, and ${LISTED_TOO} likely does.`);
  // The leg the answer isn't about says it too.
  const otherLeg = await page(`/check-flight/AS682/${TOMORROW}`);
  expect(otherLeg).toContain(`${E175} has Starlink, and ${LISTED} likely does.`);
  expect(otherLeg).toContain("Starlink gained, likely");
});

test("the board of planes in the air marks the listed one and says why", async () => {
  for (const host of [AS, HUB]) {
    const text = await page("/fleet", host);
    const board = text.slice(text.indexOf("Landing soonest first"));
    expect(board).toContain(`${LISTED} · 737-800 · likely left`);
    expect(board).toContain(`${E175} · E175 left`);
    expect(board).toContain("Likely: the plane is listed with Starlink, not confirmed.");
  }
  const { text } = await bodyOf(app, "/fleet", AS);
  const data = JSON.parse(text.match(/id="in-the-air-data">(.*?)<\/script>/)?.[1] ?? "{}");
  expect(data.doubts).toEqual({ [LISTED]: { likely: true } });
  expect(airPlanesSvg(expandAir(data), data.asOf)).toContain(
    `${LISTED}, likely: listed, not confirmed`
  );
});

test("the answer aboard says why the E175 has it, and that a listed plane isn't confirmed", () => {
  const aboard = (fn: string) =>
    JSON.stringify(onboardAnswer(AIRLINES.AS, SITES.alaska, reader(), fn, now));
  expect(aboard("AS2108")).toContain("It has Starlink. Every Alaska E175 has Starlink.");
  expect(aboard("AS676")).toContain("not confirmed");
});

test("a type that Alaska hasn't finished is only likely", () => {
  expect(yesBasis(AIRLINES.AS, ["Embraer E175LR"], [])?.by).toBe("type");
  expect(yesBasis(AIRLINES.AS, ["Embraer E175LR"], ["E175"])?.by).toBe("list");
});

test("a type's dated count is a share, not every plane that can fly the number", () => {
  const every = { hasStarlink: null, confidence: "type", probability: 1 } as const;
  expect(everyPlaneHasIt({ ...every, airlineCount: null, unseen: null })).toBe(true);
  expect(everyPlaneHasIt({ ...every, airlineCount: null, unseen: { lastSeen: null } })).toBe(false);
  const count = { airlineCount: {}, unseen: null } as never as Pick<
    Parameters<typeof everyPlaneHasIt>[0],
    "airlineCount" | "unseen"
  >;
  expect(everyPlaneHasIt({ ...every, ...count })).toBe(false);
  const body = { ...every, airline: "Alaska Airlines", flights: [] } as unknown as CheckAnyBody;
  expect(checkAnyLead(body, false)?.label).toBe("Starlink");
  expect(checkAnyLead({ ...body, airline_count: {} }, false)?.label).not.toBe("Starlink");
});

describe("while Alaska's own count has E175s still to do", () => {
  const chart = (complete: number, total: number) =>
    replaceFleetProgress(
      db,
      "AS",
      [
        {
          segment: "express",
          type_code: "E175",
          total,
          starlink_complete: complete,
          in_mod: 0,
          verification_needed: 0,
          sheet_updated: utcDay((now - DAY) * 1000),
        },
      ],
      { wholeAirline: true }
    );
  const answers = async () => {
    const ask = { flight_number: "AS2109", date: TOMORROW };
    const own = await jsonOf(app, `/api/check-flight?${new URLSearchParams(ask)}`, AS);
    return {
      odds: own.prediction?.probability,
      said: [
        own.message,
        await page(`/check-flight/AS2109/${LATER}`),
        await page("/check-flight/AS2109"),
        await calendar("AS2109", LATER),
        (await mcpTool(app, AS, "check_flight", { ...ask, date: LATER })).text,
        (await mcpTool(app, HUB, "check_flight", { ...ask, date: LATER })).text,
        (await mcpTool(app, AS, "predict_flight_starlink", { flight_number: "AS2109" })).text,
      ],
    };
  };

  test.each([
    ["the chart has one to do", 1, 2, "counts 1 of the 2 regional E175"],
    ["we hold more than it counts", 1, 1, "counts 1 regional E175"],
  ])("%s: no number of theirs is a plain yes", async (_, complete, total, counted) => {
    chart(complete, total);
    if (total === 1) addFleet(db, "N641QX", "unknown", { airline: "AS", aircraftType: "E175" });
    const { odds, said } = await answers();
    expect(odds).toBe(0.5);
    for (const s of said) {
      expect(s).not.toMatch(
        /every (regional |Alaska )?E175 (aircraft )?.{0,40}has|every aircraft|every one has/i
      );
      expect(s).toContain("50%");
    }
    expect(said[0]).toContain(counted);
  });

  test("and a plain yes again once all of them are done", async () => {
    chart(2, 2);
    const { odds, said } = await answers();
    expect(odds).toBe(1);
    for (const s of said) expect(s).toMatch(/every/i);
  });
});
