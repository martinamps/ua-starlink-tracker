/**
 * Alaska's mainline planes we don't list: the flight updater polls each once
 * a day, inside the same 3,840 requests, and their flights get a dated answer
 * from Alaska's own count for their type.
 *
 * Before, the updater polled only the planes we list (12 Alaska MAX 8s of 255
 * mainline planes) and its roster fallback never ran, so about 5% of Alaska's
 * coming mainline departures had a plane named, and a page whose next slot
 * flew an unlisted 737 opened with odds, or let that slot hide a later
 * listed plane's answer.
 *
 * Stepped clock, seeded rows, no network.
 */

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES, enabledAirlines } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import {
  resolveFlightVerdict,
  slotTypeVerdict,
  slotVerdict,
  verdictSummary,
} from "../src/api/check-flight-core";
import { FLIGHT_UPDATER_INTERVAL_MS, pickNextTail } from "../src/api/flight-updater";
import { flightAnswerKey } from "../src/components/check-flight/answer-key";
import { firmDescription } from "../src/components/check-flight/firm-lead";
import type { FlightFacts } from "../src/components/check-flight/types";
import { utcDay } from "../src/database/chart-bounds";
import {
  getDepartureSlots,
  getNextAlaskaVerifyTarget,
  getRosterLapTailDue,
  isRosterLapTail,
  stampFlightsPolled,
  updateFlights,
  updateLastFlightCheck,
} from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFlight, jsonIsland, makeSyntheticDb, req } from "./helpers";
import { expectLastingDescription } from "./lasting-description";

const AS_HOST = SITES.alaska.canonicalHost;
const UA_HOST = "unitedstarlinktracker.com";
const HOUR = 3600;
const DAY_MS = 86_400_000;
const TICK_SEC = FLIGHT_UPDATER_INTERVAL_MS / 1000;
const TICKS_PER_DAY = DAY_MS / FLIGHT_UPDATER_INTERVAL_MS;
const LAP = AIRLINES.AS.rosterPollLap as { hours: number; subfleet: string };
const LAP_SEC = LAP.hours * 3600;
// A replayed day is 3,840 ticks of real queries, about 3 s on CI: two days
// run past bun's 5 s default.
const REPLAY_MS = 30_000;

let db: Database | undefined;

afterEach(() => {
  setSystemTime();
  db?.close();
  db = undefined;
});

function rosterRow(d: Database, tail: string, type: string, airline = "AS", fleet = "mainline") {
  const now = Math.floor(Date.now() / 1000);
  d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', ?)`
  ).run(tail, type, now, now, fleet, airline);
}

function listed(d: Database, tail: string, type: string, airline = "AS", checkedAt = 0) {
  d.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline, last_flight_check, last_check_successful)
     VALUES (?, 'Starlink', '2026-06-01', ?, ?, 'mainline', 'Starlink', ?, ?, 1)`
  ).run(type, tail, airline === "AS" ? "Alaska Airlines" : "United Airlines", airline, checkedAt);
}

// ── the lap ───────────────────────────────────────────────────────────────────

describe("the roster lap", () => {
  const T0 = Date.parse("2026-12-10T00:00:00Z");
  const MAIN = 1040;
  const AF = 136;
  const ROSTER = 243;
  const AF_LAP_SEC = (AIRLINES.AF.flightPollLapHours as number) * 3600;

  /** Production's shape on 10 Dec 2026: 1,040 listed tails, Air France's
   * 136, and Alaska's 243 unlisted mainline planes, which no lap polled. */
  function seedProduction(d: Database) {
    const start = Math.floor(T0 / 1000);
    const insert = d.prepare(
      `INSERT INTO starlink_planes
         (Aircraft, WiFi, TailNumber, OperatedBy, fleet, last_flight_check, last_check_successful, airline)
       VALUES ('Boeing 737-800', 'StrLnk', ?, ?, 'mainline', ?, 1, ?)`
    );
    const types = [
      "Boeing 737-800",
      "Boeing 737-990ER",
      "Boeing 737 MAX 9",
      "Boeing 737 MAX 8",
      "Boeing 737-790",
      "Boeing 787-9",
    ];
    d.transaction(() => {
      for (let i = 0; i < MAIN; i++) {
        insert.run(`N${10000 + i}`, "United Airlines", start - (MAIN - i) * TICK_SEC, "UA");
      }
      for (let i = 0; i < AF; i++) {
        insert.run(`F-T${100 + i}`, "Air France", start - 3600 - (AF - i) * TICK_SEC, "AF");
      }
      for (let i = 0; i < ROSTER; i++) rosterRow(d, `N${300 + i}AK`, types[i % types.length]);
      // Not the lap's: a listed MAX 8 (the main queue's), Horizon's E175s
      // (no such type in the mainline subfleet), a United plane on the roster.
      rosterRow(d, "N800AS", "Boeing 737 MAX 8");
      listed(d, "N800AS", "Boeing 737 MAX 8", "AS", start - 600);
      rosterRow(d, "N601QX", "Embraer E175LR", "AS", "horizon");
      rosterRow(d, "N77001", "Boeing 737-800", "UA");
    })();
  }

  /** Run `ticks` ticks; a poll is stood in for by the stamps a real one
   * leaves (pollTailFlights stamps both, whatever the vendor returned). */
  function runTicks(d: Database, ticks: number, from = T0) {
    const polls: Array<{ at: number; tail: string; tier: string }> = [];
    for (let i = 0; i < ticks; i++) {
      const at = from + i * FLIGHT_UPDATER_INTERVAL_MS;
      setSystemTime(new Date(at));
      const { tail, tier } = pickNextTail(d);
      if (!tail) continue;
      updateLastFlightCheck(d, tail, true);
      stampFlightsPolled(d, tail);
      polls.push({ at, tail, tier });
    }
    return polls;
  }

  test("is Alaska's alone, on its mainline", () => {
    const lapped = enabledAirlines().filter((a) => a.rosterPollLap);
    expect(lapped.map((a) => a.code)).toEqual(["AS"]);
    expect(LAP).toEqual({ hours: 24, subfleet: "mainline" });
    expect(AIRLINES.UA.rosterPollLap).toBeUndefined();
    expect(AIRLINES.HA.rosterPollLap).toBeUndefined();
  });

  test(
    "polls each unlisted plane once a day, inside the 3,840 a day, and every lap keeps its turn",
    () => {
      db = makeSyntheticDb();
      seedProduction(db);
      // Two days: the first spreads the lap from a deploy, the second is steady.
      const polls = runTicks(db, 2 * TICKS_PER_DAY);
      expect(polls.length).toBe(2 * TICKS_PER_DAY);

      const roster = polls.filter((p) => p.tier === "roster_lap");
      const af = polls.filter((p) => p.tier === "slow_lap");
      const main = polls.filter((p) => p.tier === "starlink");
      expect(roster.length + af.length + main.length).toBe(polls.length);
      expect(roster.every((p) => /^N\d{3}AK$/.test(p.tail))).toBe(true);
      expect(af.every((p) => p.tail.startsWith("F-"))).toBe(true);
      expect(main.every((p) => !/AK$/.test(p.tail) && !p.tail.startsWith("F-"))).toBe(true);

      // Every unlisted plane, a lap apart and never sooner; none of the others.
      const byTail = new Map<string, number[]>();
      for (const p of roster) byTail.set(p.tail, [...(byTail.get(p.tail) ?? []), p.at]);
      expect(byTail.size).toBe(ROSTER);
      for (const at of byTail.values()) {
        for (let i = 1; i < at.length; i++) {
          expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(LAP_SEC * 1000);
          expect(at[i] - at[i - 1]).toBeLessThanOrEqual(
            LAP_SEC * 1000 + 2 * FLIGHT_UPDATER_INTERVAL_MS
          );
        }
      }
      // Its share of a day's ticks is its tail count, no more.
      const day2 = (p: { at: number }) => p.at >= T0 + DAY_MS;
      expect(roster.filter(day2).length).toBeLessThanOrEqual(ROSTER);
      expect(roster.filter(day2).length).toBeGreaterThanOrEqual(ROSTER - 1);

      // Air France's lap is untouched: each tail a lap apart, at its own share.
      const afByTail = new Map<string, number[]>();
      for (const p of af) afByTail.set(p.tail, [...(afByTail.get(p.tail) ?? []), p.at]);
      expect(afByTail.size).toBe(AF);
      for (const at of afByTail.values()) {
        for (let i = 1; i < at.length; i++) {
          expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(AF_LAP_SEC * 1000);
          expect(at[i] - at[i - 1]).toBeLessThanOrEqual(
            AF_LAP_SEC * 1000 + 2 * FLIGHT_UPDATER_INTERVAL_MS
          );
        }
      }

      // The listed planes keep every other tick: the lap stretches from about
      // 7.5 h to about 8 h, and each comes round within it.
      const mainTails = MAIN + 1;
      const last = new Map<string, number>();
      let worst = 0;
      for (const p of main.filter(day2)) {
        const prev = last.get(p.tail);
        if (prev !== undefined) worst = Math.max(worst, p.at - prev);
        last.set(p.tail, p.at);
      }
      expect(last.size).toBe(mainTails);
      const mainShare = main.filter(day2).length;
      const lapHours = (mainTails / mainShare) * 24;
      expect(lapHours).toBeGreaterThan(7.5);
      expect(lapHours).toBeLessThan(8.2);
      expect(worst).toBeLessThanOrEqual(8.2 * 3600 * 1000);
      expect(main.some((p) => p.tail === "N800AS")).toBe(true);
    },
    REPLAY_MS
  );

  test(
    "is spread over the day, a slot apart, from the first tick after a deploy",
    () => {
      db = makeSyntheticDb();
      seedProduction(db);
      const roster = runTicks(db, TICKS_PER_DAY).filter((p) => p.tier === "roster_lap");
      const stepMs =
        Math.ceil((LAP_SEC / ROSTER - TICK_SEC) / TICK_SEC) * FLIGHT_UPDATER_INTERVAL_MS;
      expect(roster[0].at).toBe(T0);
      for (let i = 1; i < roster.length; i++) {
        expect(roster[i].at - roster[i - 1].at).toBeGreaterThanOrEqual(stepMs);
      }
      // The first day's lap is under a day: a stamp a slot apart for each.
      expect(roster.length).toBe(ROSTER);
    },
    REPLAY_MS
  );

  test("keeps its spacing across a restart and an outage, since the table holds it", () => {
    db = makeSyntheticDb();
    for (let i = 0; i < 4; i++) rosterRow(db, `N50${i}AS`, "Boeing 737-800");
    const now = Math.floor(T0 / 1000);
    const slot = LAP_SEC / 4;
    db.run("UPDATE united_fleet SET flights_polled_at = ?", [now - 3 * LAP_SEC]);
    expect(getRosterLapTailDue(db, now)).toBe("N500AS");
    stampFlightsPolled(db, "N500AS", now);
    // An outage's backlog is not caught up: the next is a slot on.
    expect(getRosterLapTailDue(db, now + TICK_SEC, TICK_SEC)).toBeNull();
    expect(getRosterLapTailDue(db, now + slot - TICK_SEC, TICK_SEC)).toBe("N501AS");
    expect(getRosterLapTailDue(db, now + slot - TICK_SEC - 1, TICK_SEC)).toBeNull();
    // A tail is left alone until its own lap is up.
    db.run("UPDATE united_fleet SET flights_polled_at = ?", [now]);
    expect(getRosterLapTailDue(db, now + LAP_SEC - 1)).toBeNull();
    expect(getRosterLapTailDue(db, now + LAP_SEC)).toBe("N500AS");
  });

  test("is not held by a stamp ahead of the clock", () => {
    db = makeSyntheticDb();
    for (let i = 0; i < 4; i++) rosterRow(db, `N50${i}AS`, "Boeing 737-800");
    const now = Math.floor(T0 / 1000);
    db.run("UPDATE united_fleet SET flights_polled_at = ?", [now - LAP_SEC - 100]);
    db.run("UPDATE united_fleet SET flights_polled_at = ? WHERE tail_number = 'N500AS'", [
      now + 6 * HOUR,
    ]);
    expect(getRosterLapTailDue(db, now)).toBe("N501AS");
  });

  test("takes only Alaska's unlisted mainline planes", () => {
    db = makeSyntheticDb();
    seedProduction(db);
    rosterRow(db, "N900AS", "Boeing 737 MAX 9 (freighter)");
    expect(isRosterLapTail(db, "AS", "N300AK")).toBe(true);
    expect(isRosterLapTail(db, "AS", "N800AS")).toBe(false);
    expect(isRosterLapTail(db, "AS", "N601QX")).toBe(false);
    expect(isRosterLapTail(db, "UA", "N77001")).toBe(false);
    expect(isRosterLapTail(db, "AS", "N77001")).toBe(false);
    // A plane once listed leaves the lap for the main queue.
    listed(db, "N300AK", "Boeing 737-800");
    expect(isRosterLapTail(db, "AS", "N300AK")).toBe(false);
  });

  test("leaves United and the other airlines' queues as they were", () => {
    db = makeSyntheticDb();
    const start = Math.floor(T0 / 1000);
    for (let i = 0; i < 5; i++) listed(db, `N1000${i}`, "Boeing 737-800", "UA", start - 1000 + i);
    rosterRow(db, "N77001", "Boeing 737-800", "UA");
    rosterRow(db, "N77002", "Airbus A321neo", "HA");
    setSystemTime(new Date(T0 + DAY_MS));
    expect(getRosterLapTailDue(db, start + 86400)).toBeNull();
    expect(pickNextTail(db)).toEqual({ tail: "N10000", tier: "starlink" });
  });
});

// ── the Alaska site check ─────────────────────────────────────────────────────

describe("the Alaska site check", () => {
  test("skips the lap's planes and still reads Alaska's listed planes and Hawaiian's", () => {
    db = makeSyntheticDb();
    rosterRow(db, "N500AS", "Boeing 737-800");
    rosterRow(db, "N900AS", "Boeing 787-9");
    rosterRow(db, "N601QX", "Embraer E175LR", "AS", "horizon");
    rosterRow(db, "N800AS", "Boeing 737 MAX 8");
    listed(db, "N800AS", "Boeing 737 MAX 8");
    rosterRow(db, "N380HA", "Airbus A330-200", "HA");
    // The check reads a plane with a flight to come: the lap gives each of
    // its planes one, which would have queued them all.
    const soon = Math.floor(Date.now() / 1000) + 6 * HOUR;
    for (const [tail, airline] of [
      ["N500AS", "AS"],
      ["N900AS", "AS"],
      ["N601QX", "AS"],
      ["N800AS", "AS"],
      ["N380HA", "HA"],
    ]) {
      addFlight(db, tail, "AS1", "SEA", soon, { arrivalAirport: "LAX", airline });
    }
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const next = getNextAlaskaVerifyTarget(db, "AS");
      if (!next) break;
      seen.add(next.tail_number);
      db.run("UPDATE united_fleet SET verified_at = ? WHERE tail_number = ?", [
        Math.floor(Date.now() / 1000),
        next.tail_number,
      ]);
    }
    expect([...seen].sort()).toEqual(["N601QX", "N800AS"]);
    expect(getNextAlaskaVerifyTarget(db, "HA")?.tail_number).toBe("N380HA");
  });
});

// ── the answer ────────────────────────────────────────────────────────────────

const MONTH_NAMES = "Jan. Feb. March April May June July Aug. Sept. Oct. Nov. Dec.".split(" ");
const newsroom = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8))}, ${iso.slice(0, 4)}`;

// Alaska's chart at a small scale: no 737-800 connected, MAX 8 2 of 4 (both
// ours), MAX 9 2 of 5 (none ours). No line for the 737-700.
const CHART: Array<[string, string, string]> = [
  ["Embraer 175", "3", "Update complete"],
  ["Boeing 737-800", "-", "4"],
  ["Boeing 737-8 MAX", "2", "2"],
  ["Boeing 737-900 ER", "-", "3"],
  ["Boeing 737-9 MAX", "2", "3"],
];

/** The clocks each answer is read at: a UTC afternoon, a Pacific late
 * evening that is already tomorrow in UTC, and a Sunday morning. */
const CLOCKS = ["2026-12-10T20:00:00Z", "2026-12-11T07:30:00Z", "2026-12-13T16:05:00Z"];

/** Alaska's roster and chart at `iso`, no flights yet. */
async function alaska(iso: string, chart = true): Promise<{ d: Database; now: number }> {
  const ms = Date.parse(iso);
  setSystemTime(new Date(ms));
  const d = makeSyntheticDb();
  db = d;
  const types: Array<[string, string, number]> = [
    ["Boeing 737-800", "50", 4],
    ["Boeing 737 MAX 8", "80", 4],
    ["Boeing 737-990ER", "40", 3],
    ["Boeing 737 MAX 9", "90", 5],
    ["Boeing 737-790", "70", 2],
  ];
  for (const [type, prefix, n] of types) {
    for (let i = 0; i < n; i++) rosterRow(d, `N${prefix}${i}AS`, type);
  }
  listed(d, "N800AS", "Boeing 737 MAX 8");
  listed(d, "N801AS", "Boeing 737 MAX 8");
  if (chart) {
    const date = utcDay(ms - 2 * DAY_MS);
    const html = `<p>This chart was last updated on ${newsroom(date)}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${CHART.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    await runAlaskaTrackerSync(d, async () => html);
  }
  return { d, now: Math.floor(ms / 1000) };
}

const chartDate = (now: number) => formatFactDate(utcDay(now * 1000 - 2 * DAY_MS));

/** The flight updater's write for one plane: its schedule and the poll's log. */
function polled(d: Database, tail: string, legs: Array<[string, number, string?, string?]>) {
  updateFlights(
    d,
    tail,
    legs.map(([fn, dep, from = "SEA", to = "LAX"]) => ({
      flight_number: fn,
      departure_airport: from,
      arrival_airport: to,
      departure_time: dep,
      arrival_time: dep + 3 * HOUR,
    }))
  );
}

async function page(d: Database, path: string, host = AS_HOST) {
  const res = await createApp(d).dispatch(req(path, host));
  const html = (await res.text()).replace(/<!-- -->/g, "");
  const header = html.match(/<h1[^>]*>.*?<\/h1>(.*?)<\/header>/s)?.[1] ?? "";
  const paragraphs = [...header.matchAll(/<p[^>]*>(.*?)<\/p>/gs)].map((m) =>
    m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/&#x27;/g, "'")
      .replace(/&amp;/g, "&")
  );
  const meta = (name: string) =>
    (
      html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? ""
    ).replace(/&#x27;/g, "'");
  return {
    status: res.status,
    html,
    header,
    opening: paragraphs[0] ?? "",
    verdict: header.match(/data-verdict="([a-z]+)"/)?.[1] ?? null,
    kind: html.includes('id="check-flight-undated"')
      ? (jsonIsland(html, "check-flight-undated") as { kind: string }).kind
      : null,
    shared: meta("og:description"),
    search: meta("description"),
  };
}

/** The upcoming list's rows, as text: route, time, tail, type, Wi-Fi word. */
function upcomingRows(html: string, fn: string): string[] {
  const at = html.indexOf(`Next ${fn} departures`);
  const block = at < 0 ? "" : html.slice(at, html.indexOf("</ul>", at));
  return [...block.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) =>
    m[1]
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

describe.each(CLOCKS)("an unlisted plane's flight, at %s", (iso) => {
  test("a 737-800: not yet, by Alaska's own count, worded as the dated answer words it", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N500AS", [["AS700", now + 3 * HOUR]]);
    const p = await page(d, "/check-flight/AS700");
    expect(p.status).toBe(200);
    expect(p.opening).toStartWith("Not yet: as of ");
    expect(p.opening).toContain("Alaska Airlines flight AS700 from SEA to LAX on ");
    expect(p.opening).toContain(
      ` is assigned N500AS, a 737-800. Alaska's own chart (${chartDate(now)}) counts none of its 4 Boeing 737-800s as connected.`
    );
    expect(p.verdict).toBe("no");
    expect(p.kind).toBe("no");
    expect(p.shared).toStartWith("Not yet: as of ");
    expect(p.shared).toContain("AS700 SEA–LAX on ");
    expect(p.shared).toMatch(/is assigned N500AS, a 737-800\. Alaska's (own chart|count) \(/);
    expect(p.shared.length).toBeLessThanOrEqual(158);
    expectLastingDescription(p.search);
    expect(p.header).not.toContain("text-success");
  });

  test("a MAX 9: its type's share, as a chance, never a yes or a no", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N900AS", [["AS710", now + 5 * HOUR]]);
    const p = await page(d, "/check-flight/AS710");
    expect(p.opening).toStartWith("About 40% chance: as of ");
    expect(p.opening).toContain(
      ` is assigned N900AS, a 737 MAX 9. Alaska's own chart (${chartDate(now)}) counts 2 of its 5 Boeing 737 MAX 9s as connected.`
    );
    expect(p.verdict).toBe("likely");
    expect(p.kind).toBe("likely");
    expect(p.shared.length).toBeLessThanOrEqual(158);
    expectLastingDescription(p.search);
    expect(p.shared).toStartWith("About 40% chance: as of ");
    expect(p.shared).toMatch(
      /Alaska's (own chart \(.*\) counts 2 of its 5|count \(.*\): 2 of 5) 737 MAX 9s/
    );
  });

  test("an unlisted MAX 8: not yet, since we name every MAX 8 the chart counts", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N802AS", [["AS720", now + 2 * HOUR]]);
    const p = await page(d, "/check-flight/AS720");
    expect(p.opening).toStartWith("Not yet: as of ");
    expect(p.opening).toContain(
      "counts 2 of its 4 Boeing 737 MAX 8s as connected. We name 2 of them by tail, and N802AS is not one."
    );
    expect(p.verdict).toBe("no");
    expect(p.shared).toMatch(/(N802AS is not one|2 of 4 connected, all on our list)\.$/);
  });

  test("a 737-700, a type the chart has no line for: not yet, by our own count of it", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N700AS", [["AS725", now + 2 * HOUR]]);
    const p = await page(d, "/check-flight/AS725");
    expect(p.opening).toStartWith("Not yet: as of ");
    expect(p.opening).toContain("has no line for the 737-700");
    expect(p.verdict).toBe("no");
  });

  test("a listed MAX 8 flying the slot keeps its own likely yes", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N800AS", [["AS730", now + 4 * HOUR]]);
    const p = await page(d, "/check-flight/AS730");
    expect(p.opening).toStartWith("Likely yes: as of ");
    expect(p.opening).toContain(
      "is assigned N800AS, a 737 MAX 8 on our list of Starlink aircraft."
    );
    expect(p.verdict).toBe("yes");
    expect(p.kind).toBe("yes");
  });

  test("an unlisted plane on the sooner slot leads with its count; the later listed plane stays in the list as Starlink", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N500AS", [["AS740", now + 3 * HOUR]]);
    polled(d, "N800AS", [["AS740", now + 27 * HOUR]]);
    const p = await page(d, "/check-flight/AS740");
    expect(p.opening).toStartWith("Not yet: as of ");
    expect(p.opening).toContain("is assigned N500AS, a 737-800.");
    const rows = upcomingRows(p.html, "AS740");
    expect(rows.some((r) => r.includes("N500AS") && r.includes("No Starlink yet"))).toBe(true);
    expect(rows.some((r) => r.includes("N800AS") && r.includes("Starlink"))).toBe(true);
  });

  test("an unlisted plane no count prices is passed over: the later listed plane leads, and the sooner one is named as unanswered", async () => {
    const { d, now } = await alaska(iso, false);
    polled(d, "N500AS", [["AS750", now + 3 * HOUR]]);
    polled(d, "N800AS", [["AS750", now + 27 * HOUR]]);
    const p = await page(d, "/check-flight/AS750");
    expect(p.opening).toStartWith("Not answered here for AS750 from SEA to LAX on ");
    expect(p.opening).toContain("day's page says what we know of its aircraft. On ");
    expect(p.opening).toContain(
      ", AS750 is assigned N800AS, a 737 MAX 8 on our list of Starlink aircraft"
    );
    expect(p.verdict).toBe("unknown");
    expect(p.html).toContain('id="check-unheld-date"');
    const rows = upcomingRows(p.html, "AS750");
    expect(rows.some((r) => r.includes("N500AS") && r.includes("Not known"))).toBe(true);
  });

  test("the type answer is the dated lookup's for that aircraft, through verdictSummary", async () => {
    const { d, now } = await alaska(iso);
    polled(d, "N900AS", [["AS710", now + 5 * HOUR]]);
    const reader = createReaderFactory(d)("AS");
    const [slot] = getDepartureSlots(d, "AS", {
      from: now,
      to: now + 2 * 86400,
      flightNumbers: ["AS710"],
    });
    expect(slotVerdict(AIRLINES.AS, reader, "AS710", slot, now)).toBeNull();
    const typed = slotTypeVerdict(AIRLINES.AS, reader, "AS710", slot, now);
    expect(typed?.answer.aircraft?.tail).toBe("N900AS");
    expect(verdictSummary(typed!).probability).toBeCloseTo(0.4, 6);
    expect(verdictSummary(typed!).hasStarlink).toBeNull();

    // The dated lookup with no live call, as the dated page's first paint
    // makes it: the poll's own row names the plane, so the same share.
    const date = airportLocalDate("SEA", slot.departure_time) as string;
    const verdict = await resolveFlightVerdict(AIRLINES.AS, reader, "AS710", date, {
      lookupTail: null,
      storedSightings: true,
    });
    expect(verdict.kind).toBe("no_model");
    const dated = verdictSummary(verdict);
    expect(dated.hasStarlink).toBeNull();
    expect(dated.probability).toBeCloseTo(0.4, 6);
    const p = await page(d, `/check-flight/AS710/${date}`);
    expect(p.status).toBe(200);
    expect(p.html).toContain("N900AS");
  });

  test("a swap onto an unlisted plane replaces the listed plane's stale row, on the page and on the date", async () => {
    const { d, now } = await alaska(iso);
    const dep = now + 6 * HOUR;
    // Our last read of the MAX 8 had it on the flight; the lap's later read
    // of the 737-800 has that plane on the same departure.
    setSystemTime(new Date((now - 2 * HOUR) * 1000));
    polled(d, "N800AS", [["AS760", dep]]);
    setSystemTime(new Date(now * 1000));
    polled(d, "N500AS", [["AS760", dep]]);
    const p = await page(d, "/check-flight/AS760");
    expect(p.opening).toStartWith("Not yet: as of ");
    expect(p.opening).toContain("is assigned N500AS, a 737-800.");
    const date = airportLocalDate("SEA", dep) as string;
    const verdict = await resolveFlightVerdict(
      AIRLINES.AS,
      createReaderFactory(d)("AS"),
      "AS760",
      date,
      {
        lookupTail: null,
        storedSightings: true,
      }
    );
    const dated = verdictSummary(verdict);
    expect(dated.hasStarlink).not.toBe(true);
    expect(dated.probability).toBe(0);
  });
});

describe("what the type answer leaves alone", () => {
  test("its lead keys as no lead, so rotation moves no sitemap date", async () => {
    const { d, now } = await alaska(CLOCKS[0]);
    polled(d, "N500AS", [["AS700", now + 3 * HOUR]]);
    const facts = {
      flightNumber: "AS700",
      airlineName: "Alaska Airlines",
      observedTotal: 0,
      observedStarlink: 0,
      aircraftTypes: [],
      lastStarlink: null,
      routes: [],
      upcoming: [],
      siblings: [],
      nextAssigned: {
        hasStarlink: false,
        verified: false,
        tail: "N500AS",
        aircraft: "737-800",
        wifi: null,
        origin: "SEA",
        destination: "LAX",
        departure: now + 3 * HOUR,
        departureZone: "America/Los_Angeles",
        seenAt: now,
        byType: {
          probability: 0,
          counted:
            "Alaska's own chart (Dec 1, 2026) counts none of its 59 Boeing 737-800s as connected.",
          count: {
            airline: "Alaska",
            aircraft: "737-800",
            connected: 0,
            total: 59,
            named: 0,
            asOf: "2026-12-01",
          },
        },
      },
    } satisfies FlightFacts;
    expect(JSON.parse(flightAnswerKey(facts)).firm).toBeNull();
    // The share text keeps the count: whole, then its figures, then whose it is.
    const snippet = firmDescription(facts, facts.nextAssigned, 158);
    expect(snippet.length).toBeLessThanOrEqual(158);
    expect(snippet).toStartWith("Not yet: as of ");
    expect(snippet).toEndWith(
      " is assigned N500AS, a 737-800. Alaska's count (Dec 1): 0 of 59 737-800s connected."
    );
    const short = firmDescription(facts, facts.nextAssigned, 120);
    expect(short.length).toBeLessThanOrEqual(120);
    expect(short).toEndWith(" a 737-800. By the count for its type.");
  });

  test("a United page on a plane we list reads as before", async () => {
    setSystemTime(new Date(CLOCKS[0]));
    const d = makeSyntheticDb();
    db = d;
    const now = Math.floor(Date.parse(CLOCKS[0]) / 1000);
    listed(d, "N12345", "Boeing 737-900", "UA");
    rosterRow(d, "N12345", "Boeing 737-900", "UA");
    polled(d, "N12345", [["UA1234", now + 3 * HOUR, "EWR", "ORD"]]);
    const p = await page(d, "/check-flight/UA1234", UA_HOST);
    expect(p.opening).toStartWith("Yes: as of ");
    expect(p.verdict).toBe("yes");
  });
});
