/**
 * One word for a plane that the community sheet lists with Starlink and our
 * own checks don't confirm. Its page said "Not confirmed" while its flights,
 * the route boards, the calendar and the assistants' answers said a flat no,
 * and the newly equipped page said "Not confirmed" of one whose page says "No".
 * One made-up plane of each kind flies here, and every surface that names it is
 * held to the word of its own page.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setUnitedChecksStop } from "../src/airlines/united-checks";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import { logFlightAssignments } from "../src/database/assignment-log";
import {
  REPORTED_MAX_AGE_DAYS,
  getUnconfirmedListing,
  reconcileConsensus,
} from "../src/database/database";
import { settleListings } from "../src/database/listing-rule";
import { createReaderFactory } from "../src/database/reader";
import { planRoute } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  sectionOf,
  utc,
} from "./helpers";
import { expectLastingDescription } from "./lasting-description";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const NOW = utc("2027-01-10T15:00:00Z");
const DATE = "2027-01-11";
const DEPARTS = utc("2027-01-11T20:00:00Z");
const DAY = 86_400;
const day = (ago: number) => new Date((NOW - ago * DAY) * 1000).toISOString().slice(0, 10);

type Word = "Not confirmed" | "No" | "Not yet";
interface Kind {
  tail: string;
  flight: string;
  /** What its own page answers, and so every other surface. */
  word: Word;
  /** What a flight on it says after the listing, where it isn't confirmed. */
  read: string;
  foundDaysAgo: number | null;
  settled: string;
  /** Our readings, [days ago, what united.com showed]. */
  reads: Array<[number, string]>;
  hold?: "new";
  fitting?: true;
}

const KINDS: Record<string, Kind> = {
  "read as another system after the listing": {
    tail: "N501NC",
    flight: "UA1501",
    word: "Not confirmed",
    read: "our last united.com check of it, on January 9, 2027, read Viasat Wi-Fi.",
    foundDaysAgo: 8,
    settled: "Viasat",
    reads: [
      [2, "Viasat"],
      [1, "Viasat"],
    ],
  },
  "the same, past the list's window": {
    tail: "N502NC",
    flight: "UA1502",
    word: "No",
    read: "",
    foundDaysAgo: 45,
    settled: "Viasat",
    reads: [
      [2, "Viasat"],
      [1, "Viasat"],
    ],
  },
  "read with no Wi-Fi": {
    tail: "N503NC",
    flight: "UA1503",
    word: "Not confirmed",
    read: "our last united.com check of it, on January 9, 2027, read no Wi-Fi.",
    foundDaysAgo: 8,
    settled: "None",
    reads: [
      [2, "None"],
      [1, "None"],
    ],
  },
  "read with no Wi-Fi for months, after two readings of Starlink": {
    tail: "N504NC",
    flight: "UA1504",
    word: "No",
    read: "",
    foundDaysAgo: 45,
    settled: "None",
    reads: [
      [100, "Starlink"],
      [99, "Starlink"],
      ...Array.from({ length: 30 }, (_, i): [number, string] => [91 - 3 * i, "None"]),
    ],
  },
  "on its first day on the list": {
    tail: "N505NC",
    flight: "UA1505",
    word: "Not confirmed",
    read: "our last united.com check of it, on December 21, 2026, read Viasat Wi-Fi.",
    foundDaysAgo: 0,
    settled: "Viasat",
    reads: [[20, "Viasat"]],
    hold: "new",
  },
  "read before the listing alone": {
    tail: "N506NC",
    flight: "UA1506",
    word: "Not confirmed",
    read: "our last united.com check of it, on December 21, 2026, read Viasat Wi-Fi.",
    foundDaysAgo: 2,
    settled: "Viasat",
    reads: [
      [22, "Viasat"],
      [20, "Viasat"],
    ],
    hold: "new",
  },
  "being fitted, by the list's own note": {
    tail: "N507NC",
    flight: "UA1507",
    word: "Not yet",
    read: "",
    foundDaysAgo: 8,
    settled: "Viasat",
    reads: [[1, "Viasat"]],
    fitting: true,
  },
  "never listed": {
    tail: "N508NC",
    flight: "UA1508",
    word: "No",
    read: "",
    foundDaysAgo: null,
    settled: "Viasat",
    reads: [
      [2, "Viasat"],
      [1, "Viasat"],
    ],
  },
};
const kinds = Object.entries(KINDS);
const OPEN = kinds.filter(([, k]) => k.word === "Not confirmed");
const NOT_OPEN = kinds.filter(([, k]) => k.word !== "Not confirmed");
const LISTED = kinds.filter(([, k]) => k.foundDaysAgo !== null);
const CONTRADICTED = KINDS["read as another system after the listing"];
const PLAIN = KINDS["never listed"];
const STARLINK = "N509NC";

function fly(
  db: Database,
  tail: string,
  flight: string,
  from: string,
  to: string,
  at: number,
  seen = NOW - 600
) {
  addFlight(db, tail, flight, from, at, { arrivalAirport: to, lastUpdated: seen });
  logFlightAssignments(
    db,
    "UA",
    tail,
    [
      {
        flight_number: flight,
        departure_airport: from,
        arrival_airport: to,
        departure_time: at,
        arrival_time: at + 3 * 3600,
      },
    ],
    seen
  );
}

function read(db: Database, tail: string, ago: number, wifi: string) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
       wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA100', 1, 'UA')`
  ).run(tail, NOW - ago * DAY, wifi === "Starlink" ? 1 : 0, wifi);
}

function seed(db: Database, k: Kind) {
  if (k.foundDaysAgo !== null) {
    addPlane(db, k.tail);
    // The listing's own reading, which the sheet's row carries once made after it.
    const own = k.reads.some(([ago]) => ago < (k.foundDaysAgo ?? 0)) ? k.settled : null;
    db.query(
      `UPDATE starlink_planes SET DateFound = ?, sheet_gid = '4', verified_wifi = ?, verified_at = ?,
         listed_at = ?, listing_hold = ? WHERE TailNumber = ?`
    ).run(
      day(k.foundDaysAgo),
      own,
      own && NOW - DAY,
      NOW - Math.max(k.foundDaysAgo * DAY, 3600),
      k.hold ?? null,
      k.tail
    );
  }
  addFleet(db, k.tail, "negative", {
    verifiedWifi: k.settled,
    verifiedAt: NOW - (k.reads.at(-1)?.[0] ?? 1) * DAY,
  });
  for (const [ago, wifi] of k.reads) read(db, k.tail, ago, wifi);
  if (k.fitting) {
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, unsure, holds_until, read_at)
       VALUES ('UA', ?, 'TPA', ?, 0, ?, ?)`
    ).run(k.tail, day(2), day(-7), NOW - 3600);
  }
  fly(db, k.tail, k.flight, "SFO", "DEN", DEPARTS);
  for (let d = 1; d <= 4; d++) fly(db, k.tail, k.flight, "SFO", "DEN", DEPARTS - d * DAY);
}

let db: Database;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  for (const k of Object.values(KINDS)) seed(db, k);
  addPlane(db, STARLINK, "Starlink");
  addFleet(db, STARLINK, "confirmed", { verifiedWifi: "Starlink", verifiedAt: NOW - DAY });
  for (const ago of [3, 2, 1]) read(db, STARLINK, ago, "Starlink");
  app = createApp(db);
});
afterEach(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

const html = async (path: string) => (await bodyOf(app, path, UA)).text;
/** The page's visible words, from its main part. */
const visible = (page: string) =>
  readableText(page.slice(page.indexOf("<main")))
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const meta = (page: string) => page.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
const shared = (page: string) =>
  page.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? "";
const api = (flight: string) =>
  jsonOf(app, `/api/check-flight?flight_number=${flight}&date=${DATE}`, UA);
const hub = (flight: string) =>
  jsonOf(app, `/api/check-any-flight?flight_number=${flight}&date=${DATE}`, HUB);
const calendar = async (flight: string) =>
  (await html(`/cal/${flight}/${DATE}.ics`)).replace(/\r\n /g, "").replace(/\\([,;])/g, "$1");
const tool = async (name: string, args: Record<string, unknown>) =>
  (await mcpTool(app, UA, name, args)).text;
const note = (k: Kind) => `The community fleet sheet lists ${k.tail} with Starlink, but ${k.read}`;
const row = (page: string, tail: string) =>
  visible(`<main${page.slice(page.indexOf(`id="${tail}"`)).split(/<div id="N/)[0]}`);

/** What follows a dated answer's card. */
const CARD_END = "Add this flight to your calendar";

/** A bare no, in any of the forms these surfaces use. */
const FLAT_NO = /\bnot Starlink|\bno Starlink|n't have Starlink|does not have/i;

test.each(kinds)("a plane %s: its own page", async (_name, k) => {
  const page = await html(`/fleet/${k.tail}`);
  expect(visible(page)).toContain(`Does ${k.tail} have Starlink? ${k.word} `);
  // The very sentence its flights give.
  if (k.word === "Not confirmed" && k.hold !== "new") expect(visible(page)).toContain(note(k));
  if (k.word !== "Not yet") expect(meta(page)).toStartWith(`${k.word}. `);
});

describe("a flight on a plane whose page says Not confirmed", () => {
  test.each(OPEN)("%s: the undated page", async (_name, k) => {
    const page = await html(`/check-flight/${k.flight}`);
    expect(shared(page)).toStartWith("Not confirmed: ");
    expectLastingDescription(meta(page));
    const said = visible(page);
    expect(said).toContain("Not confirmed : as of");
    expect(said).toContain(`${note(k)} Don't count on Starlink on this flight.`);
    const past = visible(`<main>${sectionOf(page, `Latest ${k.flight} flights`)}`);
    expect(past).toMatch(new RegExp(`${k.tail} · 737-900 Not confirmed`));
    expect(past).not.toMatch(FLAT_NO);
    expect(said).toMatch(
      new RegExp(`Next ${k.flight} departures.*${k.tail} · 737-900 Not confirmed`)
    );
  });

  test.each(OPEN)("%s: the dated page", async (_name, k) => {
    const page = await html(`/check-flight/${k.flight}/${DATE}`);
    const headline = `Not confirmed — don't count on Starlink for ${k.flight} on Jan 11`;
    expect(readableText(meta(page))).toStartWith(headline);
    const card = visible(page).split(CARD_END)[0];
    expect(card).toContain(headline);
    expect(card).toContain(note(k));
    expect(card).not.toMatch(FLAT_NO);
    expect(page).toContain('data-tone="unconfirmed"');
  });

  test.each(OPEN)("%s: both boards and the calendar", async (_name, k) => {
    for (const path of ["/route-planner/SFO/DEN", `/route-planner/SFO/DEN?date=${DATE}`]) {
      const line =
        visible(await html(path))
          .split(`${k.flight} ·`)[1]
          ?.split("UA15")[0] ?? "";
      expect(line).toContain("Not confirmed");
      expect(line).not.toMatch(FLAT_NO);
    }
    const event = await calendar(k.flight);
    expect(event).toContain(`SUMMARY:${k.flight} · Starlink not confirmed (${k.tail})`);
    expect(event).toContain(`${note(k)} Don't count on Starlink on this flight.`);
    expect(event).not.toMatch(FLAT_NO);
  });

  test.each(OPEN)("%s: the assistants and the hub", async (_name, k) => {
    for (const name of ["check_flight", "predict_flight_starlink"]) {
      const said = await tool(name, { flight_number: k.flight, date: DATE });
      expect(said).toContain("Not confirmed, so don't count on Starlink: ");
      expect(said).toContain(note(k));
      expect(said.split("<present_verbatim>")[0]).not.toMatch(FLAT_NO);
    }
    const body = await hub(k.flight);
    expect(checkAnyLead(body, false)).toEqual({ label: "Not confirmed", cls: "text-warn" });
    const shown = readableText(checkAnyHtml(body, false));
    expect(shown).toContain(`${note(k)} Don't count on Starlink on this flight.`);
    expect(shown).not.toMatch(FLAT_NO);
  });

  test.each(OPEN)("%s: the public answers stay a no, with one key more", async (_name, k) => {
    for (const body of [await api(k.flight), await hub(k.flight)]) {
      const { not_confirmed, ...rest } = body;
      expect(rest).toMatchObject({ hasStarlink: false, confidence: "verified", flights: [] });
      expect(rest.message ?? rest.reason).toContain(`${k.tail}`);
      expect(rest.message ?? rest.reason).toContain("not Starlink.");
      expect(rest).not.toHaveProperty("listing");
      const last = NOW - (k.reads.at(-1)?.[0] ?? 0) * DAY;
      expect(not_confirmed).toEqual([{ tail_number: k.tail, last_read_at: last, note: note(k) }]);
    }
  });
});

describe("a flight on any other plane without Starlink", () => {
  test.each(NOT_OPEN)("%s: nothing says Not confirmed", async (_name, k) => {
    const pages = [
      visible(await html(`/check-flight/${k.flight}`)),
      visible(await html(`/check-flight/${k.flight}/${DATE}`)),
      await calendar(k.flight),
      await tool("check_flight", { flight_number: k.flight, date: DATE }),
      checkAnyHtml(await hub(k.flight), false),
    ];
    for (const page of pages) expect(page).not.toMatch(/not confirmed/i);
    expect(await api(k.flight)).not.toHaveProperty("not_confirmed");
    expect(await hub(k.flight)).not.toHaveProperty("not_confirmed");
  });

  test("a check made past the window turns page and flight together, its end alone neither", async () => {
    const { tail, flight } = CONTRADICTED;
    const words = async () => [
      meta(await html(`/fleet/${tail}`)).split(".")[0],
      shared(await html(`/check-flight/${flight}`)).split(":")[0],
      row(await html("/newly-equipped"), tail).match(/(No|Not confirmed) ?: our check read/)?.[1],
      "not_confirmed" in (await api(flight)) ? "Not confirmed" : "No",
    ];
    const found = (ago: number) =>
      db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(day(ago), tail);
    // Its last check was yesterday, on day 30 of the listing found 31 days ago.
    for (const ago of [REPORTED_MAX_AGE_DAYS, REPORTED_MAX_AGE_DAYS + 1]) {
      found(ago);
      expect(new Set(await words())).toEqual(new Set(["Not confirmed"]));
    }
    found(REPORTED_MAX_AGE_DAYS + 2);
    expect(new Set(await words())).toEqual(new Set(["No"]));
  });
});

describe("with the clock moved forward and no check since", () => {
  /** Weeks later: the hourly settle has run on, and the flight is planned again. */
  const later = (days: number) => {
    const now = NOW + days * DAY;
    setSystemTime(new Date(now * 1000));
    db.query("DELETE FROM upcoming_flights").run();
    for (const k of Object.values(KINDS)) {
      for (let d = 0; d <= 4; d++) {
        fly(db, k.tail, k.flight, "SFO", "DEN", DEPARTS + (days - d) * DAY, now - 600);
      }
    }
    settleListings(db, now);
    reconcileConsensus(db, now);
    app = createApp(db);
    return { now, date: new Date((DEPARTS + days * DAY) * 1000).toISOString().slice(0, 10) };
  };
  const words = async (k: Kind, date: string) => {
    const dated = await html(`/check-flight/${k.flight}/${date}`);
    const { not_confirmed } = await jsonOf(
      app,
      `/api/check-flight?flight_number=${k.flight}&date=${date}`,
      UA
    );
    return {
      plane: meta(await html(`/fleet/${k.tail}`)).split(".")[0],
      flight: shared(await html(`/check-flight/${k.flight}`)).split(":")[0],
      day: readableText(meta(dated)).startsWith("Not confirmed — ") ? "Not confirmed" : "No",
      api: not_confirmed ? "Not confirmed" : "No",
      calendar: (await html(`/cal/${k.flight}/${date}.ics`)).includes("Starlink not confirmed")
        ? "Not confirmed"
        : "No",
      assistant: (await tool("check_flight", { flight_number: k.flight, date })).includes(
        "Not confirmed, so don't count on Starlink: "
      )
        ? "Not confirmed"
        : "No",
    };
  };
  const all = (word: Word) => ({
    plane: word,
    flight: word,
    day: word,
    api: word,
    calendar: word,
    assistant: word,
  });

  // Listings that a check of ours has contradicted. The two on their first days
  // on the sheet have none since, and count as "Probably" once a day has passed.
  const READ_SINCE = OPEN.filter(([, k]) => k.hold !== "new");
  test.each(READ_SINCE)("%s: still Not confirmed, on every surface", async (_name, k) => {
    for (const days of [9, 24, 45, 120]) {
      const { date } = later(days);
      expect({ days, ...(await words(k, date)) }).toEqual({ days, ...all("Not confirmed") });
    }
    // The first check that reads it the same, past the window, is what says No.
    const { now, date } = later(125);
    read(db, k.tail, (NOW - now) / DAY, k.settled);
    app = createApp(db);
    expect(await words(k, date)).toEqual(all("No"));
  });

  test("no other listed plane turns into a No either", async () => {
    const before = OPEN.map(([, k]) => k);
    for (const days of [9, 24, 45, 120]) {
      const { date } = later(days);
      for (const k of before) {
        const said = await words(k, date);
        expect({ days, tail: k.tail, plane: said.plane }).not.toEqual({
          days,
          tail: k.tail,
          plane: "No",
        });
      }
    }
  });
});

describe("the lists of planes", () => {
  test.each(LISTED)(
    "%s: the newly equipped page opens with the plane's own word",
    async (_n, k) => {
      const said = row(await html("/newly-equipped"), k.tail);
      expect(said).toMatch(new RegExp(` ${k.word} ?: `));
    }
  );

  test("a plane being fitted: where it is, not the reading alone", async () => {
    const { tail } = KINDS["being fitted, by the list's own note"];
    expect(row(await html("/newly-equipped"), tail)).toMatch(
      /Not yet ?: the sheet's own note has it being fitted with Starlink at TPA \(Tampa, FL\)/
    );
  });

  test("/fleet marks the planes that are not confirmed, and only those", async () => {
    const page = readableText(await html("/fleet"));
    for (const [, k] of kinds) {
      const title = page.match(new RegExp(`title="(${k.tail} [^"]*)"`))?.[1] ?? "";
      expect(title).toContain(k.tail);
      expect(title.includes("not confirmed"), title).toBe(k.word === "Not confirmed");
    }
  });

  test("never read Starlink: only of a plane it is true of", async () => {
    const page = await html("/newly-equipped");
    const never = KINDS["read with no Wi-Fi"].tail;
    const twice = KINDS["read with no Wi-Fi for months, after two readings of Starlink"].tail;
    expect(row(page, never)).toContain("read no Wi-Fi, and has never read Starlink on it");
    expect(row(page, twice)).toContain(
      "read no Wi-Fi, though 2 of our earlier checks read Starlink on it"
    );
    expect(row(page, twice)).not.toContain("never");
    // Dated by its newest check, which its own page dates too, not by the verdict.
    expect(row(page, twice).replace(/\s+/g, " ")).toContain("last checked Jan 6");
  });
});

describe("a number that flies several legs that day", () => {
  const legs = async (flight: string) => ({
    page: visible(await html(`/check-flight/${flight}/${DATE}`)).split(CARD_END)[0],
    event: await calendar(flight),
    said: await tool("check_flight", { flight_number: flight, date: DATE }),
    body: await api(flight),
    lead: checkAnyLead(await hub(flight), false)?.label,
  });

  test("Starlink on one, not confirmed on the other", async () => {
    fly(db, STARLINK, "UA1601", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1601", "DEN", "ORD", DEPARTS + 5 * 3600);
    const { page, event, said, body, lead } = await legs("UA1601");
    expect(page).toMatch(/SFO → DEN · [^%]*? Yes Denver → Chicago DEN → ORD · .*? Not confirmed /);
    expect(page).toContain("N501NC Starlink Not confirmed");
    expect(page).toContain(note(CONTRADICTED));
    expect(event).toContain("DEN→ORD not confirmed");
    expect(event).toContain(note(CONTRADICTED));
    expect(said).toContain("not confirmed on DEN → ORD (N501NC)");
    expect(said).toContain(note(CONTRADICTED));
    expect(body).toMatchObject({ hasStarlink: true, not_confirmed: [{ tail_number: "N501NC" }] });
    expect(lead).toBe("Starlink on SFO → DEN");
    for (const s of [page, event, said]) expect(s).not.toMatch(/not on DEN|not DEN/);
  });

  test("a plain no on one, not confirmed on the other", async () => {
    fly(db, PLAIN.tail, "UA1602", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1602", "DEN", "ORD", DEPARTS + 5 * 3600);
    const { page, said, body, lead } = await legs("UA1602");
    expect(page).toMatch(
      /SFO → DEN · .*? (No|Not so far can change) Denver → Chicago DEN → ORD · .*? Not confirmed /
    );
    expect(page).toContain(note(CONTRADICTED));
    expect(said).toStartWith("⚠️ Not confirmed on DEN → ORD, so don't count on Starlink: ");
    expect(said).toContain("SFO → DEN is on N508NC, without Starlink.");
    // Two answers in one day, so the public answer names the legs, as it does
    // for any no that isn't the whole day's.
    expect(body).toMatchObject({
      hasStarlink: false,
      message:
        "UA1602 DEN → ORD is assigned to tail N501NC, verified as Viasat WiFi — not Starlink. SFO → DEN is on N508NC, without Starlink.",
      legs: [
        { tail_number: "N508NC", hasStarlink: false },
        { tail_number: "N501NC", hasStarlink: false },
      ],
      not_confirmed: [{ tail_number: "N501NC" }],
    });
    expect(lead).toBe("No Starlink on SFO → DEN");
  });

  test("the same plane, not confirmed, on both", async () => {
    fly(db, CONTRADICTED.tail, "UA1603", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1603", "DEN", "ORD", DEPARTS + 5 * 3600);
    const { page, body, lead } = await legs("UA1603");
    expect(page).toContain("Not confirmed — don't count on Starlink for UA1603 on Jan 11");
    expect(body).not.toHaveProperty("legs");
    expect(lead).toBe("Not confirmed");
  });

  test("the public answers keep their verdicts, keys and words, whatever the legs", async () => {
    fly(db, STARLINK, "UA1605", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1605", "DEN", "ORD", DEPARTS + 5 * 3600);
    fly(db, CONTRADICTED.tail, "UA1606", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1606", "DEN", "ORD", DEPARTS + 5 * 3600);
    const flights = [CONTRADICTED.flight, "UA1605", "UA1606"];
    const answers = async () => {
      const out = [];
      for (const f of flights) out.push(await api(f), await hub(f));
      return out;
    };
    const listed = await answers();
    // The same plane, read the same, its last check now made past the window.
    db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(
      day(REPORTED_MAX_AGE_DAYS + 2),
      CONTRADICTED.tail
    );
    const settled = await answers();
    listed.forEach((body, i) => {
      expect(body).toHaveProperty("not_confirmed");
      // One wording follows the leg's plane: the hub's reason beside a yes.
      const { reason, ...rest } = settled[i];
      const said = reason?.replace("N501NC, without", "N501NC, not confirmed to have");
      expect(body).toMatchObject(reason ? { ...rest, reason: said } : rest);
      const added = Object.keys(body).filter((key) => !(key in settled[i]));
      expect(added).toEqual(["not_confirmed"]);
    });
  });

  test("legs that only the live lookup has: the assistants say it of its own leg", async () => {
    const live = (from: string, to: string, tail_number: string, at: number) => ({
      tail_number,
      aircraft_model: "Boeing 737-900",
      origin: from,
      destination: to,
      departure_time: at,
      arrival_time: at + 3 * 3600,
      number: null,
      callsign: null,
      cancelled: false,
    });
    const said = async (first: string, second: string, flight: string) => {
      setAssignmentFetcher(async () => [
        live("SFO", "DEN", first, DEPARTS),
        live("DEN", "ORD", second, DEPARTS + 5 * 3600),
      ]);
      return (await tool("check_flight", { flight_number: flight, date: DATE })).split(
        "<present_verbatim>"
      )[0];
    };
    const past = KINDS["the same, past the list's window"].tail;
    const beside = await said(CONTRADICTED.tail, past, "UA1611");
    expect(beside).toStartWith("⚠️ Not confirmed on SFO → DEN, so don't count on Starlink: ");
    expect(beside).toContain(`DEN → ORD is on ${past}, without Starlink.`);
    expect(beside).not.toContain("NOT Starlink");
    const unread = await said(CONTRADICTED.tail, "N599NC", "UA1612");
    expect(unread).toContain(
      "Not confirmed on SFO → DEN: tail N501NC (Boeing 737-900), so don't count on Starlink there."
    );
    expect(unread).not.toContain("NOT Starlink");
  });

  test("asked for its leg alone, the answer is that leg's", async () => {
    fly(db, STARLINK, "UA1604", "SFO", "DEN", DEPARTS);
    fly(db, CONTRADICTED.tail, "UA1604", "DEN", "ORD", DEPARTS + 5 * 3600);
    const at = async (origin: string) =>
      visible(await html(`/check-flight/UA1604/${DATE}?origin=${origin}`)).split(CARD_END)[0];
    expect(await at("DEN")).toContain("Not confirmed — don't count on Starlink for UA1604");
    expect(await at("SFO")).not.toMatch(/not confirmed/i);
  });
});

test("the planner reads its odds and its legs as before, and names the plane as its page does", () => {
  const reader = createReaderFactory(db)("UA");
  const plan = (flight: Kind) => {
    db.query("DELETE FROM upcoming_flights WHERE tail_number NOT IN (?, ?)").run(
      flight.tail,
      STARLINK
    );
    db.query("DELETE FROM flight_assignment_log WHERE tail_number != ?").run(flight.tail);
    return planRoute(reader, "SFO", "DEN", {
      targetDateUnix: DEPARTS,
      storedNo: plannerStoredNo(AIRLINES.UA, reader),
    });
  };
  const open = plan(CONTRADICTED);
  expect(open.baseline?.on_date).toEqual({
    date: DATE,
    basis: "no_starlink",
    tail: CONTRADICTED.tail,
    unconfirmed: true,
  });
  expect(open.baseline?.expected_starlink_hours).toBe(0);
  expect(open.itineraries).toEqual([]);
  // Off the list, the same plane plans the same trip.
  db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(CONTRADICTED.tail);
  const off = plan(CONTRADICTED);
  expect(off.baseline).toEqual({
    ...(open.baseline as NonNullable<typeof open.baseline>),
    on_date: { date: DATE, basis: "no_starlink", tail: CONTRADICTED.tail },
  });
  expect(off.itineraries).toEqual(open.itineraries);
});

test("a sure hangar note speaks before the listing, an unsure one doesn't", () => {
  const { tail } = KINDS["being fitted, by the list's own note"];
  expect(getUnconfirmedListing(db, "UA", tail, NOW)).toBeNull();
  db.query("UPDATE sheet_mod_notes SET unsure = 1 WHERE tail_number = ?").run(tail);
  expect(getUnconfirmedListing(db, "UA", tail, NOW)?.TailNumber).toBe(tail);
});

describe("while our checks of united.com are stopped", () => {
  const OLD_NO = /so a newer Starlink install may not show/g;
  beforeEach(() => setUnitedChecksStop({ lastAnsweredAt: NOW - 20 * 3600 }));
  afterEach(() => setUnitedChecksStop(null));

  const answers = async (flight: string) => [
    visible(await html(`/check-flight/${flight}`)),
    visible(await html(`/check-flight/${flight}/${DATE}`)),
    await calendar(flight),
    await tool("check_flight", { flight_number: flight, date: DATE }),
    checkAnyHtml(await hub(flight), false),
    (await api(flight)).message,
  ];

  test.each(OPEN)("%s: its last check is dated once, in its own sentence", async (_name, k) => {
    const said = await answers(k.flight);
    for (const page of said) expect(page).not.toMatch(OLD_NO);
    for (const page of said.slice(0, 5)) expect(page.split(note(k))).toHaveLength(2);
  });

  test("a sentence with no day of its own takes the day our checks stopped, once", async () => {
    // The newest check read another system than the one our checks settled on.
    read(db, CONTRADICTED.tail, 0.9, "Panasonic");
    for (const page of (await answers(CONTRADICTED.flight)).slice(0, 5)) {
      expect(page).toContain("our own check of united.com read Viasat Wi-Fi. Our last check of");
      expect(page.match(OLD_NO)).toHaveLength(1);
    }
  });

  test("a plain no keeps the date of our last check, once", async () => {
    for (const page of await answers(KINDS["the same, past the list's window"].flight)) {
      expect(page.match(OLD_NO)).toHaveLength(1);
    }
  });

  // Whichever leg the answer leads with: a traveller on the other reads its no too.
  test.each([
    ["Starlink, then a plain no", STARLINK, PLAIN.tail, 1],
    ["a plain no, then Starlink", PLAIN.tail, STARLINK, 1],
    ["a plain no, then not confirmed", PLAIN.tail, CONTRADICTED.tail, 1],
    ["not confirmed, then a plain no", CONTRADICTED.tail, PLAIN.tail, 1],
    ["a plain no, then a plane never checked", PLAIN.tail, "N599NC", 1],
    ["a plain no, then no plane known", PLAIN.tail, null, 1],
    ["a plain no on both", PLAIN.tail, PLAIN.tail, 1],
    ["Starlink, then not confirmed", STARLINK, CONTRADICTED.tail, 0],
    ["Starlink on both", STARLINK, STARLINK, 0],
  ])("a number with two flights, %s", async (_name, first, second, times) => {
    // The usual flights of its other days, so that both legs are the number's.
    for (let d = 1; d <= 6; d++) {
      fly(db, STARLINK, "UA1650", "SFO", "DEN", DEPARTS - d * DAY);
      fly(db, STARLINK, "UA1650", "DEN", "ORD", DEPARTS - d * DAY + 5 * 3600);
    }
    if (second === "N599NC") addFleet(db, second, "unknown");
    fly(db, first, "UA1650", "SFO", "DEN", DEPARTS);
    if (second) fly(db, second, "UA1650", "DEN", "ORD", DEPARTS + 5 * 3600);
    const seen = (tail: string, origin: string, destination: string, at: number) => ({
      tail_number: tail,
      aircraft_model: "Boeing 737-900",
      origin,
      destination,
      departure_time: at,
      arrival_time: at + 3 * 3600,
    });
    setAssignmentFetcher(async () => [
      seen(first, "SFO", "DEN", DEPARTS),
      ...(second ? [seen(second, "DEN", "ORD", DEPARTS + 5 * 3600)] : []),
    ]);
    const [undated, dated, event, said, onHub, message] = await answers("UA1650");
    const counted = { undated, dated, event, said, onHub, message: message ?? null };
    const no = Object.fromEntries(
      Object.entries(counted).map(([k, v]) => [
        k,
        v === null ? null : (v.match(OLD_NO)?.length ?? 0),
      ])
    );
    expect(no).toEqual({
      undated: times,
      dated: times,
      event: times,
      said: times,
      // It looks nothing up, and beside an unchecked plane has odds alone.
      onHub: second === "N599NC" ? 0 : times,
      // The public answer has a sentence of its own beside a no alone.
      message: message === undefined ? null : times,
    });
  });

  test("no check read Starlink: only of a plane it is true of", async () => {
    const page = await html("/newly-equipped");
    expect(row(page, KINDS["read with no Wi-Fi"].tail)).toContain(
      "and no check read Starlink on it"
    );
    const twice = KINDS["read with no Wi-Fi for months, after two readings of Starlink"].tail;
    expect(row(page, twice)).toContain("though 2 of our earlier checks read Starlink on it");
  });
});
