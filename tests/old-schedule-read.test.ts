/**
 * An answer resting on a schedule we last read long ago is only as sure as it
 * was then: the page, its calendar event, both flight checks, the assistants'
 * tool and the planner count the hours from that read, and say when it was.
 * One read within the usual hours is told as it always was.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AHEAD_SHARES, noAhead, yesAhead, yesShare } from "../src/airlines/ahead-shares";
import { SITES } from "../src/airlines/registry";
import { checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import { probLabel, utcDayTime } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import {
  addFleet,
  addFlight,
  addPlane,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const NOW = utc(`${AHEAD_SHARES.yes.to}T12:00:00Z`);
const FN = "UA1864";
const MAX9 = "Boeing 737 MAX 9";
const TAIL = "N27419";
/** The flight leaves in three hours; its plane was read 26 hours ago. */
const DEPARTS = NOW + 3 * HOUR;
const OLD = NOW - 26 * HOUR;
const FRESH = NOW - 4 * HOUR;
const READ = `our last look at this flight's schedule was ${utcDayTime(OLD)}`;

let db: Database;
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
});
afterEach(() => {
  setSystemTime();
  db.close();
});

function leg(type: string, lastUpdated: number, departs = DEPARTS) {
  addPlane(db, TAIL, "Starlink", { aircraft: type });
  addFleet(db, TAIL, "confirmed", { aircraftType: type, verifiedWifi: "Starlink" });
  addFlight(db, TAIL, FN, "EWR", departs, { arrivalAirport: "LAS", lastUpdated });
}

const DATE = airportLocalDate("EWR", DEPARTS) as string;
const read = async (path: string, host = UA) => {
  const res = await createApp(db).dispatch(req(path, host));
  expect(res.status).toBe(200);
  return res.text();
};
const page = async (path: string, host = UA) =>
  readableText(
    (await read(path, host))
      .replace(/<(script|style|head).*?<\/\1>/gs, "")
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
const calendar = async (path: string) => (await read(path)).replace(/\r?\n /g, "");
const check = async () =>
  JSON.parse(await read(`/api/check-flight?flight_number=${FN}&date=${DATE}`));
const checkAny = async () =>
  JSON.parse(await read(`/api/check-any-flight?flight_number=${FN}&date=${DATE}`, HUB));

const share = (name: string, band: number) => {
  const cell = AHEAD_SHARES.types.find((t) => t.name === name)?.yes[band];
  if (!cell) throw new Error(`no figure for ${name}`);
  return probLabel(cell[0] / cell[1]).replace(">", "over ");
};

describe("a plane read 26 hours ago, on a flight leaving in three", () => {
  test("a MAX is planned, with the share of its age and the read's time", async () => {
    leg(MAX9, OLD);
    const text = await page(`/check-flight/${FN}/${DATE}`);
    expect(text).toContain(`${FN} on Dec 25 has a Starlink plane planned (${TAIL}, verified)`);
    expect(text).not.toContain("Yes — ");
    expect(text).toContain(`This can still change: ${READ}, and of 737 MAX 9 flights planned`);
    expect(text).toContain(`${share("737 MAX 9", 2)} left with it.`);
    expect(text).toContain("Check again before you leave for the airport.");
    expect(text.match(/can be swapped|can still change/g)).toHaveLength(1);
  });

  test("a type that lasts keeps its yes and says how old it is", async () => {
    leg("E175SC", OLD);
    const text = await page(`/check-flight/${FN}/${DATE}`);
    expect(text).toContain(`Yes — ${FN} on Dec 25 has Starlink`);
    expect(text).toContain(`${READ}, and of E175 flights planned`);
    expect(await page(`/check-flight/${FN}`)).toContain("Yes : as of Dec 24, 2026, 10:00 UTC");
  });

  test("the undated page opens on the plan", async () => {
    leg(MAX9, OLD);
    const text = await page(`/check-flight/${FN}`);
    expect(text).toContain("Planned : as of");
    expect(text).toContain(READ);
  });

  test("the calendar event says so in its title or its text", async () => {
    leg(MAX9, OLD);
    const planned = await calendar(`/cal/${FN}/${DATE}.ics`);
    expect(planned).toContain("Starlink planned:");
    expect(planned.replaceAll("\\,", ",")).toContain(READ);
    db.close();
    db = makeFreshDb();
    leg("E175SC", OLD);
    const yes = await calendar(`/cal/${FN}/${DATE}.ics`);
    expect(yes).not.toContain("Starlink planned:");
    expect(yes.replaceAll("\\,", ",")).toContain(READ);
  });

  test("both checks send the read's time, and the hub words its yes by it", async () => {
    leg(MAX9, OLD);
    expect(await check()).toMatchObject({ hasStarlink: true, schedule_read_at: OLD });
    const any = await checkAny();
    expect(any).toMatchObject({ hasStarlink: true, schedule_read_at: OLD });
    expect(checkAnyLead(any, false)?.label).toBe("Starlink planned");
    expect(checkAnyHtml(any, false).replaceAll("&#39;", "'")).toContain(
      "our last look at this flight's schedule was"
    );
  });

  test("an assistant is told it is a plan, and how old", async () => {
    leg(MAX9, OLD);
    const { text } = await mcpTool(createApp(db), UA, "check_flight", {
      flight_number: FN,
      date: DATE,
    });
    expect(text).toContain("Planned, not certain");
    expect(text).toContain(READ);
  });

  test("the planner weighs it by its age", async () => {
    leg(MAX9, OLD);
    const { text } = await mcpTool(createApp(db), UA, "plan_starlink_itinerary", {
      origin: "EWR",
      destination: "LAS",
      date: DATE,
    });
    expect(text).toContain(`${Math.round(yesShare(MAX9, 29, "mainline") * 100)}%, assigned`);
  });

  test("another airline's yes is dated, with none of United's figures", async () => {
    const tail = "N979AK";
    addPlane(db, tail, "Starlink", { aircraft: MAX9, airline: "AS" });
    addFleet(db, tail, "confirmed", {
      aircraftType: MAX9,
      verifiedWifi: "Starlink",
      airline: "AS",
    });
    addFlight(db, tail, "AS100", "SEA", DEPARTS, {
      arrivalAirport: "LAX",
      airline: "AS",
      lastUpdated: OLD,
    });
    const text = await page(`/check-flight/AS100/${airportLocalDate("SEA", DEPARTS)}`, AS);
    expect(text).toContain(`This can still change: ${READ}. Check again`);
    expect(text).not.toContain("left with it");
  });
});

describe("a plane read within the usual hours", () => {
  test("is told as ever, and no body gains a key", async () => {
    leg(MAX9, FRESH);
    const text = await page(`/check-flight/${FN}/${DATE}`);
    expect(text).toContain(`Yes — ${FN} on Dec 25 has Starlink (${TAIL}, verified)`);
    expect(text).toContain("Aircraft can be swapped before departure.");
    expect(text).not.toContain("our last look");
    expect(await check()).not.toHaveProperty("schedule_read_at");
    expect(await checkAny()).not.toHaveProperty("schedule_read_at");
    expect(await calendar(`/cal/${FN}/${DATE}.ics`)).not.toContain("our last look");
  });
});

describe("the notes themselves", () => {
  const at = (type: string, departs: number, last_updated: number) => [
    { aircraft_type: type, departure_time: departs, last_updated },
  ];

  test("a flight that has left is past changing", () => {
    expect(yesAhead("UA", at(MAX9, NOW - HOUR, OLD), NOW)).toBeNull();
    expect(noAhead("UA", at("Boeing 737-824", NOW - HOUR, OLD), NOW)).toBeNull();
  });

  test("a no takes the hours of its read, and is dated on a type that never turns", () => {
    const turns = noAhead("UA", at("Boeing 737-824", DEPARTS, OLD), NOW);
    expect(turns).toMatchObject({ unsure: true, oldRead: OLD });
    expect(turns?.brief).toContain(`${READ}, and of 737-800 flights planned without Starlink`);
    expect(noAhead("UA", at("Boeing 757-224", DEPARTS, OLD), NOW)?.brief).toBe(
      `This can still change: ${READ}. Check again before you leave for the airport.`
    );
    expect(noAhead("UA", at("Boeing 737-824", DEPARTS, FRESH), NOW)).toBeNull();
  });
});
