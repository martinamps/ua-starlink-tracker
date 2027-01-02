/**
 * One flight, one answer, however it is asked: the flight's page, the calendar,
 * both flight APIs, the assistants' tools on both kinds of host, the hub's label
 * and the route planner. Each case stores what a schedule read or an earlier
 * look-up left us, and every surface must say the page's word for it.
 *
 * The clock is fixed: the "planned" words quote figures that expire
 * (src/airlines/ahead-shares.ts). Every live look-up is refused, as at a busy
 * hour, so no outside request is made and each answer is our stored one.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { type CheckAnyBody, checkAnyLead } from "../src/client/flight-search";
import { sentAnswerStands } from "../src/client/live-recheck";
import {
  logFlightAssignments,
  logResolvedAssignments,
  pruneAssignmentLog,
} from "../src/database/assignment-log";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  bodyOf,
  cardHeadline,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HA = SITES.hawaiian.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2026-12-27T12:00:00Z");
const DATE = "2026-12-28";
const DEPARTS = utc(`${DATE}T15:00:00Z`);

type Word = "yes" | "planned" | "probably" | "no" | "no so far" | "odds";
interface Leg {
  from: string;
  to: string;
  /** The plane, in our schedule rows or named by a look-up `hoursAgo`; none for null. */
  plane: keyof typeof PLANES | null;
  by?: "schedule" | "look-up";
  hoursAgo?: number;
  word: Word;
}

const PLANES = {
  // tail, type, on our list, the Wi-Fi read on united.com
  verified: ["N101SY", "Embraer E175LR", true, "Starlink"],
  verifiedMax: ["N102UA", "Boeing 737 MAX 8", true, "Starlink"],
  listed: ["N103SY", "Embraer E175LR", true, null],
  other: ["N104UA", "Airbus A319-132", false, "Viasat"],
  otherNg: ["N105UA", "Boeing 737-824", false, "Viasat"],
} as const;

const IAH_MSY = { from: "IAH", to: "MSY" };
const MSY_ORD = { from: "MSY", to: "ORD" };

/** What we hold of each flight, and the page's word for it, leg by leg. */
const FLIGHTS: Record<string, { is: string; legs: Leg[] }> = {
  UA301: {
    is: "a verified plane in the schedule",
    legs: [{ ...IAH_MSY, plane: "verified", by: "schedule", word: "yes" }],
  },
  UA302: {
    is: "a verified plane that a look-up named",
    legs: [{ ...IAH_MSY, plane: "verified", by: "look-up", word: "yes" }],
  },
  UA303: {
    is: "a verified MAX 8 in the schedule: such a yes breaks too often to be a fact",
    legs: [{ ...IAH_MSY, plane: "verifiedMax", by: "schedule", word: "planned" }],
  },
  UA304: {
    is: "a verified MAX 8 that a look-up named",
    legs: [{ ...IAH_MSY, plane: "verifiedMax", by: "look-up", word: "planned" }],
  },
  UA305: {
    is: "a listed plane, not verified, that a look-up named",
    legs: [{ ...IAH_MSY, plane: "listed", by: "look-up", word: "probably" }],
  },
  UA306: {
    is: "a plane with other Wi-Fi that a look-up named",
    legs: [{ ...IAH_MSY, plane: "other", by: "look-up", word: "no" }],
  },
  UA307: {
    is: "the same, of a type that is often swapped for one with Starlink",
    legs: [{ ...IAH_MSY, plane: "otherNg", by: "look-up", word: "no so far" }],
  },
  UA308: {
    is: "a plane without Starlink last seen on it 30 hours ago",
    legs: [{ ...IAH_MSY, plane: "other", by: "look-up", hoursAgo: 30, word: "odds" }],
  },
  UA309: {
    is: "a leg in the schedule, and one whose plane a look-up named",
    legs: [
      { ...IAH_MSY, plane: "verified", by: "schedule", word: "yes" },
      { ...MSY_ORD, plane: "other", by: "look-up", word: "no" },
    ],
  },
  UA310: {
    is: "a leg whose plane a look-up named, and one that nobody has seen",
    legs: [
      { ...IAH_MSY, plane: "verified", by: "look-up", word: "yes" },
      { ...MSY_ORD, plane: null, word: "odds" },
    ],
  },
};

/** The word of an answer's own sentence, on any surface. */
function wordOf(said: string): Word {
  if (/\d%|leg unmatched/.test(said)) return "odds";
  if (/so far/i.test(said)) return "no so far";
  if (/planned/i.test(said)) return "planned";
  if (/probably/i.test(said)) return "probably";
  if (/no starlink|doesn't have starlink/i.test(said)) return "no";
  if (/\byes\b|has starlink|✅|^"?starlink/i.test(said)) return "yes";
  throw new Error(`no word for: ${said}`);
}

let db: Database;
let app: ReturnType<typeof createApp>;
let lookups = 0;

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  let n = 0;
  for (const [fn, { legs }] of Object.entries(FLIGHTS)) {
    legs.forEach((leg, i) => store(fn, leg, DEPARTS + i * 5 * HOUR, `${n++}`));
  }
  seedPast();
  app = createApp(db);
});
beforeEach(() => {
  // Set anew for each test, which also empties the look-ups' own budget.
  lookups = 0;
  setAssignmentFetcher(async () => {
    lookups++;
    throw new Fr24UnavailableError("shed: budget");
  });
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

const at = <T>(sec: number, run: () => T): T => {
  setSystemTime(new Date(sec * 1000));
  try {
    return run();
  } finally {
    setSystemTime(new Date(NOW * 1000));
  }
};

/** Each flight has planes of its own, so no flight's row moves another's. */
function store(fn: string, leg: Leg, departs: number, n: string): void {
  route(fn, leg.from, leg.to);
  if (!leg.plane) return;
  const [base, aircraft, listed, wifi] = PLANES[leg.plane];
  const tail = `${base.slice(0, 2)}${n.padStart(2, "0")}${base.slice(4)}`;
  addFleet(db, tail, wifi === null ? "unknown" : wifi === "Starlink" ? "confirmed" : "negative", {
    aircraftType: aircraft,
    verifiedWifi: wifi,
    verifiedAt: wifi === null ? null : NOW - DAY,
  });
  if (listed) addPlane(db, tail, wifi, { aircraft });
  const times = { departure_time: departs, arrival_time: departs + 2 * HOUR };
  const poll = (sec: number, rows: Parameters<typeof updateFlights>[2]) =>
    at(sec, () => {
      updateFlights(db, tail, rows);
      updateLastFlightCheck(db, tail, true);
    });
  if (leg.by === "schedule") {
    const airports = { departure_airport: leg.from, arrival_airport: leg.to };
    poll(NOW - HOUR, [{ flight_number: fn, ...airports, ...times }]);
    return;
  }
  // Its own schedule, read before the look-up, didn't hold the flight yet.
  if (listed) poll(NOW - 40 * HOUR, []);
  const seen = NOW - (leg.hoursAgo ?? 1) * HOUR;
  const named = { tail_number: tail, origin: leg.from, destination: leg.to, ...times };
  logResolvedAssignments(db, ["UA"], fn, [named], seen);
}

function route(fn: string, from: string, to: string): void {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 7200, ?, ?, 20)`
  ).run(fn, from, to, NOW - 60 * DAY, NOW - DAY);
}

const headlineOf = (html: string) =>
  readableText(html.match(/id="flight-answer"[^>]*>.*?<h2[^>]*>(.*?)<\/h2>/s)?.[1] ?? "none");

async function calendarOf(fn: string, date: string, query = "", host = UA) {
  const path = `/cal/${fn}/${date}.ics${query && `?${query}`}`;
  const event = (await bodyOf(app, path, host)).text.replace(/\r\n[ \t]/g, "");
  const field = (name: string) =>
    (event.match(new RegExp(`^${name}:(.*?)\\r?$`, "m"))?.[1] ?? "none").replace(/\\([,;])/g, "$1");
  return { title: field("SUMMARY"), note: field("DESCRIPTION") };
}

/** A tool's answer: after what it says of the date or the check, where it opens so. */
async function toolSays(host: string, name: string, args: Record<string, string>) {
  const { text } = await mcpTool(app, host, name, args);
  const parts = text.replaceAll("**", "").split("\n\n");
  const answer = parts.find((p) => !/our (last )?live check|the aircraft is already/i.test(p));
  return { text, answer: (answer ?? text).split("\n")[0].replace(/ — NOT Starlink.*/, "") };
}

/** Every surface's word for one leg, or for the whole number. */
async function words(fn: string, leg?: Leg): Promise<Record<string, Word>> {
  const scope: Record<string, string> = leg ? { origin: leg.from, destination: leg.to } : {};
  const query = new URLSearchParams(scope).toString();
  const { text: html } = await bodyOf(
    app,
    `/check-flight/${fn}/${DATE}${query && `?${query}`}`,
    UA
  );
  const ask = `flight_number=${fn}&date=${DATE}${query && `&${query}`}`;
  const args = { flight_number: fn, date: DATE, ...scope };
  const any = (await jsonOf(app, `/api/check-any-flight?${ask}`, HUB)) as CheckAnyBody;
  const tool = async (host: string, name: string) =>
    wordOf((await toolSays(host, name, args)).answer);
  const odds = leg
    ? null // It takes no leg.
    : {
        "predict_flight_starlink, United": await tool(UA, "predict_flight_starlink"),
        "predict_flight_starlink, hub": await tool(HUB, "predict_flight_starlink"),
      };
  return {
    page: wordOf(cardHeadline(html)),
    calendar: wordOf((await calendarOf(fn, DATE, query)).title),
    "check_flight, United": await tool(UA, "check_flight"),
    "check_flight, hub": await tool(HUB, "check_flight"),
    ...odds,
    "the hub's label": wordOf(checkAnyLead(any, false)?.label ?? "none"),
  };
}

const claimOf = (word: Word) => (word === "odds" ? null : word !== "no" && word !== "no so far");

describe("every surface gives the page's word", () => {
  const cases = Object.entries(FLIGHTS).flatMap(([fn, { is, legs }]) =>
    legs.map((leg) => [fn, `${leg.from}-${leg.to}`, is, leg, legs.length > 1] as const)
  );
  test.each(cases)("%s %s: %s", async (fn, _pair, _is, leg, scoped) => {
    const said = await words(fn, scoped ? leg : undefined);
    // The hub's label has no "so far": it is one short word in a list.
    const label = leg.word === "no so far" ? "no" : leg.word;
    expect(said).toEqual({
      ...Object.fromEntries(Object.keys(said).map((k) => [k, leg.word])),
      "the hub's label": label,
    });
  });

  test.each(cases)(
    "%s %s: the answer that programs read (%s)",
    async (fn, _p, _is, leg, scoped) => {
      const pair = scoped ? `&origin=${leg.from}&destination=${leg.to}` : "";
      const ask = `flight_number=${fn}&date=${DATE}${pair}`;
      const own = await jsonOf(app, `/api/check-flight?${ask}`, UA);
      const any = await jsonOf(app, `/api/check-any-flight?${ask}`, HUB);
      expect(own.hasStarlink).toBe(claimOf(leg.word));
      expect(any.hasStarlink).toBe(claimOf(leg.word));
      // The look-up asked for now was refused: the answer says whose it is.
      if (leg.by === "look-up" && leg.word !== "odds") {
        expect(own.read_back).toEqual({ seen_at: NOW - HOUR, lookup: "busy" });
      } else {
        expect(own).not.toHaveProperty("read_back");
      }
    }
  );
});

test("a cancelled leg takes no plane's no from the number's other leg", async () => {
  const fn = "UA311";
  const other = { ...MSY_ORD, plane: "other", by: "look-up", word: "no" } as const;
  store(fn, { ...IAH_MSY, plane: "verified", by: "look-up", word: "yes" }, DEPARTS, "90");
  store(fn, other, DEPARTS + 5 * HOUR, "91");
  db.query(
    `INSERT INTO cancelled_departures (airline, flight_number, dep_date, departure_airport, arrival_airport, departure_time, arrival_time, cancelled_at, confirmed_at)
     VALUES ('UA', ?, ?, 'IAH', 'MSY', ?, ?, ?, ?)`
  ).run(fn, DATE, DEPARTS, DEPARTS + 2 * HOUR, NOW - 60, NOW - 60);
  db.query(
    "UPDATE flight_assignment_log SET withdrawn_at = ? WHERE flight_number = ? AND departure_airport = 'IAH'"
  ).run(NOW - 60, fn);
  const said = await words(fn);
  expect(said).toEqual(Object.fromEntries(Object.keys(said).map((k) => [k, "no"])) as typeof said);
  expect((await calendarOf(fn, DATE)).note).toMatch(/IAH → MSY[^.]* listed as cancelled/);
});

describe("the route planner", () => {
  test("a leg's stored no counts beside a leg that the schedule holds", async () => {
    const ask = `origin=MSY&destination=ORD&date=${DATE}`;
    const plan = await jsonOf(app, `/api/plan-route?${ask}`, UA);
    expect(plan.baseline).toMatchObject({ flight_number: "UA309" });
    expect(plan.baseline.on_date.basis).toBe("no_starlink");
  });
});

describe("a live look-up that is refused", () => {
  const QUERY = `flight_number=UA302&date=${DATE}`;

  test("an assistant is told that the answer is from the last one, and when", async () => {
    const { text } = await toolSays(UA, "check_flight", { flight_number: "UA302", date: DATE });
    expect(text).toStartWith(
      "Our live check is busy just now, so this is from our last one, which saw the aircraft at 2026-12-27 11:00 UTC."
    );
    expect(text).not.toContain("via live tail lookup");
  });

  test("one that failed isn't called busy", async () => {
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("HTTP 500");
    });
    const { text } = await toolSays(UA, "check_flight", { flight_number: "UA302", date: DATE });
    expect(text).toStartWith("Our live check didn't answer just now");
    const own = await jsonOf(app, `/api/check-flight?${QUERY}`, UA);
    expect(own.read_back.lookup).toBe("failed");
  });

  test("the odds tool answers from the last look-up, and makes none", async () => {
    const { text } = await toolSays(UA, "predict_flight_starlink", {
      flight_number: "UA302",
      date: DATE,
    });
    expect(text).toContain("our last live check of this flight, at 2026-12-27 11:00 UTC");
    expect(lookups).toBe(0);
  });

  test("the published extension shows the plane, where it showed odds", async () => {
    const claim = extLib.normalizeClaim(await jsonOf(app, `/api/check-flight?${QUERY}`, UA));
    expect(claim.status).toBe("verified");
  });

  test("an open page keeps its own answer, unless this one saw the plane later", () => {
    const body = { hasStarlink: true, flights: [], read_back: { seen_at: NOW - HOUR } };
    const stands = (seenAt: number | undefined) =>
      sentAnswerStands({ seenAt } as Parameters<typeof sentAnswerStands>[0], body as never);
    expect(stands(NOW - HOUR)).toBe(true);
    expect(stands(NOW)).toBe(true);
    expect(stands(NOW - 2 * HOUR)).toBe(false);
    expect(stands(undefined)).toBe(false);
  });
});

test("the calendar says why a plane is only planned, and a no only so far", async () => {
  const planned = await calendarOf("UA303", DATE);
  expect(planned.title).toMatch(/^UA303 IAH→MSY · Starlink planned: N/);
  expect(planned.note).toStartWith("Planned aircraft: N");
  expect(planned.note).toContain("737 MAX 8");
  expect(planned.note).toMatch(/\d+% .*leave|change/);
  const no = await calendarOf("UA307", DATE);
  expect(no.title).toContain("No Starlink so far (N");
  expect(no.note).toContain("can still change");
});

const FLOWN = "2026-12-24";
const FLEW = utc(`${FLOWN}T18:00:00Z`);

function seedPast(): void {
  const log = (
    airline: string,
    fn: string,
    [tail, aircraftType, type]: readonly [string, string, string],
    [from, to]: readonly [string, string],
    hoursBefore: number
  ) => {
    if (!db.query("SELECT 1 FROM united_fleet WHERE tail_number = ?").get(tail)) {
      addFleet(db, tail, "confirmed", { airline, aircraftType, verifiedWifi: "Starlink" });
      addPlane(db, tail, "Starlink", { airline, aircraft: type });
    }
    route(fn, from, to);
    const seen = FLEW - hoursBefore * HOUR;
    const leg = { departure_airport: from, arrival_airport: to };
    const row = { flight_number: fn, ...leg, departure_time: FLEW, arrival_time: FLEW + 3 * HOUR };
    logFlightAssignments(db, airline, tail, [row], seen, seen, "poll");
  };
  const e175 = ["N180SY", "Embraer E175LR", "Embraer E175LR"] as const;
  log("UA", "UA401", e175, ["IAH", "MSY"], 1);
  log("UA", "UA402", ["N181SY", "Embraer E175LR", "Embraer E175LR"], ["IAH", "MSY"], 4);
  // First looked up two hours after it left: what the plane had then, nobody read.
  log("UA", "UA403", ["N182SY", "Embraer E175LR", "Embraer E175LR"], ["IAH", "MSY"], -2);
  const listed = ["N183SY", "Embraer E175LR", "Embraer E175LR"] as const;
  addFleet(db, listed[0], "unknown", { aircraftType: listed[1] });
  addPlane(db, listed[0], null, { aircraft: listed[1] });
  log("UA", "UA404", listed, ["IAH", "MSY"], 4);
  for (const [tail, from, to] of [
    ["N184UA", "IAH", "MSY"],
    ["N185UA", "MSY", "ORD"],
  ] as const) {
    addFleet(db, tail, "negative", { aircraftType: "Airbus A319-132", verifiedWifi: "Viasat" });
    log("UA", "UA405", [tail, "Airbus A319-132", "Airbus A319-132"], [from, to], 5);
  }
  const a330 = ["N380HA", "Airbus A330-243", "Airbus A330-243"] as const;
  log("HA", "AS801", a330, ["SEA", "HNL"], 1);
  // A look-up under Alaska's number stores its own row of the same departure.
  log("HA", "AS802", a330, ["SEA", "HNL"], 1);
  log("AS", "AS802", a330, ["SEA", "HNL"], 5);
}

describe("a flight that has left", () => {
  const flown = async (fn: string, host = UA) => ({
    dated: readableText((await bodyOf(app, `/check-flight/${fn}/${FLOWN}`, host)).text),
    calendar: await calendarOf(fn, FLOWN, "", host),
    number: readableText((await bodyOf(app, `/check-flight/${fn}`, host)).text),
  });

  test("seen an hour before it left, the plane flew it, everywhere", async () => {
    const f = await flown("UA401");
    expect(f.dated).toContain("UA401 on Dec 24 had a Starlink plane");
    expect(f.calendar.title).toContain("Starlink ✅ N180SY");
    expect(f.number).not.toContain("was assigned");
  });

  test("seen four hours before, the plane was assigned to it, everywhere", async () => {
    const f = await flown("UA402");
    expect(f.dated).toContain("UA402 on Dec 24 was assigned a Starlink plane");
    expect(f.calendar.title).toContain("was assigned a Starlink plane: N181SY");
    expect(f.calendar.title).not.toContain("✅");
    expect(f.number).toContain("was assigned");
  });

  test("one that was only listed keeps its probably", async () => {
    const f = await flown("UA404");
    expect(f.dated).toContain("UA404 on Dec 24 probably was assigned a Starlink plane");
    expect(f.calendar.title).toContain("· probably was assigned a Starlink plane: N183SY");
  });

  test("two planes without Starlink, both seen long before, were assigned", async () => {
    const f = await flown("UA405");
    expect(f.dated).toContain("was assigned a plane without Starlink");
    expect(f.calendar.title).toStartWith("Flown: UA405 · was assigned planes without Starlink: ");
  });

  test("a plane first read after the flight left tells nothing of its Wi-Fi then", async () => {
    const f = await flown("UA403");
    expect(f.dated).toContain("UA403 on Dec 24: we know the plane, not its Wi-Fi that day");
    expect(f.calendar.title).toBe("Flown: UA403 · N182SY, Starlink not recorded");
  });

  test("an assistant that asks its odds is told of the record, not of a live check or a plan", async () => {
    const { text } = await toolSays(UA, "predict_flight_starlink", {
      flight_number: "UA401",
      date: FLOWN,
    });
    expect(text).toContain("We can't confirm which plane flew UA401 on Dec 24");
    expect(text).not.toMatch(/\d%|live check|is scheduled|is assigned|if the aircraft is swapped/i);
  });

  test("a Hawaiian plane still due out isn't told as having flown an Alaska number", async () => {
    // Late at night in Honolulu: two UTC dates on, and due in three hours from now.
    const leg = { departure_airport: "HNL", arrival_airport: "SEA" };
    const times = { departure_time: NOW - 3 * HOUR, arrival_time: NOW + 3 * HOUR };
    route("AS803", "HNL", "SEA");
    const row = { flight_number: "AS803", ...leg, ...times };
    logFlightAssignments(db, "HA", "N380HA", [row], NOW - 4 * HOUR, NOW - 4 * HOUR, "poll");
    const { title } = await calendarOf("AS803", "2026-12-26", "", AS);
    expect(title).not.toMatch(/^(Flown|Date passed)/);
  });

  test("the calendar knows the Hawaiian plane that flew an Alaska number", async () => {
    for (const pruned of [false, true]) {
      // After a week the row moves from the log to the flown record.
      if (pruned) pruneAssignmentLog(db, FLEW + 9 * DAY);
      for (const fn of ["AS801", "AS802"]) {
        const { title, note } = await calendarOf(fn, FLOWN, "", AS);
        expect(title).toBe(`Flown: ${fn} SEA→HNL · Starlink ✅ N380HA`);
        expect(note.match(/first seen assigned/g)).toHaveLength(1);
      }
    }
  });
});

describe("Hawaiian's yes says that it goes by the type", () => {
  test("in every answer, and never as a Wi-Fi check", async () => {
    const tail = "N381HA";
    const aircraft = "Airbus A330-243";
    addFleet(db, tail, "confirmed", {
      airline: "HA",
      aircraftType: aircraft,
      verifiedWifi: "Starlink",
    });
    addPlane(db, tail, "Starlink", { airline: "HA", aircraft });
    route("HA11", "HNL", "LAX");
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES (?, 'HA11', 'HNL', 'LAX', ?, ?, ?, 'HA')`
    ).run(tail, DEPARTS + 5 * HOUR, DEPARTS + 10 * HOUR, NOW);

    const ask = `flight_number=HA11&date=${DATE}`;
    const args = { flight_number: "HA11", date: DATE };
    const own = await jsonOf(app, `/api/check-flight?${ask}`, HA);
    const any = (await jsonOf(app, `/api/check-any-flight?${ask}`, HUB)) as CheckAnyBody;
    expect(own).toMatchObject({ hasStarlink: true, confidence: "type" });
    expect(any).toMatchObject({ hasStarlink: true, confidence: "type" });
    expect(checkAnyLead(any, false)).toMatchObject({ label: "Starlink", cls: "text-success" });
    const said = [
      headlineOf((await bodyOf(app, `/check-flight/HA11/${DATE}`, HA)).text),
      (await calendarOf("HA11", DATE, "", HA)).note,
      (await toolSays(HA, "check_flight", args)).text,
      (await toolSays(HUB, "check_flight", args)).text,
      (await toolSays(HA, "predict_flight_starlink", args)).text,
      (await toolSays(HUB, "predict_flight_starlink", args)).text,
    ];
    for (const s of said) {
      expect(s).toMatch(/every hawaiian a330 has/i);
      expect(s).not.toMatch(/verified|likely|probably/i);
    }
  });
});
