/**
 * What a calendar still holds when it isn't fetched again: a downloaded copy
 * never is, and a subscribed one only every few hours, while a plane can change
 * until the flight leaves. So the entry says when its answer dates from and where
 * to look again, and no later version may count lower than one a client holds.
 *
 * Seeded through the real writers with the clock pinned; no outside request.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { logResolvedAssignments } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { DAY_SEC } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { type WatchIcsInput, watchDescription } from "../src/utils/ics";
import { addFleet, addPlane, bodyOf, makeFreshDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const FN = "UA540";
const DATE = "2026-12-24";
/** ORD to DEN at 7 AM and DEN to SFO at noon, each on its own clock. */
const FIRST = utc("2026-12-24T13:00:00Z");
const SECOND = utc("2026-12-24T19:00:00Z");
const NOW = FIRST - 20 * HOUR;
const LOOK_AGAIN = "This can change until departure, so look again shortly before you leave:";

type Leg = Parameters<typeof updateFlights>[2][number];
const leg = (from: string, to: string, departure_time: number): Leg => ({
  flight_number: FN,
  departure_airport: from,
  arrival_airport: to,
  departure_time,
  arrival_time: departure_time + 2 * HOUR,
});
const A = leg("ORD", "DEN", FIRST);
const B = leg("DEN", "SFO", SECOND);

let db: Database;
const clock = (at: number) => setSystemTime(new Date(at * 1000));

beforeEach(() => {
  clock(NOW);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const tail of ["N1YES", "N2YES", "N3YES"]) {
    addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: NOW - DAY_SEC });
  }
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const lookedUp = (tail_number: string, leg: Leg) =>
  logResolvedAssignments(
    db,
    ["UA"],
    FN,
    [
      {
        tail_number,
        origin: leg.departure_airport,
        destination: leg.arrival_airport,
        departure_time: leg.departure_time,
        arrival_time: leg.arrival_time,
      },
    ],
    NOW
  );

async function entry(leg = "") {
  const { status, text } = await bodyOf(createApp(db), `/cal/${FN}/${DATE}.ics${leg}`, UA);
  expect(status).toBe(200);
  const lines = text.replace(/\r\n /g, "").split("\r\n");
  const prop = (name: string) =>
    lines
      .find((l) => l.startsWith(`${name}:`))
      ?.slice(name.length + 1)
      .replace(/\\([,;])/g, "$1") ?? "";
  return {
    title: prop("SUMMARY"),
    said: prop("DESCRIPTION").split("\\n"),
    version: Number(prop("SEQUENCE")),
  };
}

describe("the entry says when its answer dates from", () => {
  test("at the departure airport's clock, with the page to look again on", async () => {
    updateFlights(db, "N1YES", [A]);
    const { title, said } = await entry();
    expect(title).toContain("Starlink ✅ N1YES");
    expect(said.slice(-2)).toEqual([
      `As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`,
      `https://${UA}/check-flight/${FN}/${DATE}?utm_source=cal`,
    ]);
    expect(said.join("\n")).not.toMatch(/refreshes|days out/);
  });

  test("each look at the plane says its own time, and none after departure says to look before it", async () => {
    updateFlights(db, "N1YES", [A]);
    clock(NOW + 5 * HOUR);
    expect((await entry()).said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);
    updateFlights(db, "N1YES", [A]);
    expect((await entry()).said.join("\n")).toContain("As of Dec 23, 4:00 PM CST. This can change");
    clock(FIRST + HOUR);
    updateFlights(db, "N1YES", [A]);
    const { said } = await entry();
    expect(said.at(-2)).toBe("As of Dec 24, 8:00 AM CST.");
  });

  test("an answer read back from an earlier sighting dates from that sighting", async () => {
    addFleet(db, "N1NO", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY_SEC });
    lookedUp("N1NO", A);
    clock(NOW + 15 * HOUR);
    const { title, said } = await entry();
    expect(title).toContain("No Starlink");
    expect(said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);
  });

  test("so does a yes that leaves out a leg last seen earlier", async () => {
    addFleet(db, "N1NO", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY_SEC });
    lookedUp("N1NO", B);
    clock(NOW + 15 * HOUR);
    updateFlights(db, "N1YES", [A]);
    const { title, said } = await entry();
    expect(title).toContain("Starlink ✅ ORD→DEN, not DEN→SFO");
    expect(said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);
    // The entry of the leg it covers names no such plane.
    const { said: ofLeg } = await entry("?origin=ORD&destination=DEN");
    expect(ofLeg.at(-2)).toBe(`As of Dec 24, 2:00 AM CST. ${LOOK_AGAIN}`);
  });

  test("so does one that names a listed plane by a lookup, beside one just read", async () => {
    addPlane(db, "N1OFF", "Viasat", { aircraft: "Boeing 737-900" });
    addFleet(db, "N1OFF", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY_SEC });
    const asOf = async () => (await entry()).said.at(-2);
    const seen = `As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`;

    // A listed plane that a lookup put on the next leg: one without Starlink,
    // which the yes leaves out, then one with it.
    lookedUp("N1OFF", B);
    clock(NOW + 5 * HOUR);
    updateFlights(db, "N1YES", [A]);
    expect((await entry()).title).toContain("not DEN→SFO");
    expect(await asOf()).toBe(seen);
    db.query("DELETE FROM flight_assignment_log WHERE tail_number = 'N1OFF'").run();
    lookedUp("N2YES", B);
    expect((await entry()).title).toContain("DEN→SFO on N2YES");
    expect(await asOf()).toBe(seen);
  });

  test("so does a no, by the plane on its other leg", async () => {
    addPlane(db, "N1OFF", "Viasat", { aircraft: "Boeing 737-900" });
    for (const tail of ["N1OFF", "N1NO"]) {
      addFleet(db, tail, "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY_SEC });
    }
    lookedUp("N1NO", B);
    clock(NOW + 15 * HOUR);
    updateFlights(db, "N1OFF", [A]);
    const { title, said } = await entry();
    expect(title).toBe("UA540 · No Starlink (N1OFF, Viasat)");
    expect(said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);

    // A plane we haven't checked on it: a no for the first leg alone.
    db.query("DELETE FROM flight_assignment_log WHERE tail_number = 'N1NO'").run();
    lookedUp("N9NEW", B);
    const part = await entry();
    expect(part.said.join("\n")).toContain("DEN → SFO is on N9NEW, which we haven't checked.");
    expect(part.said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);
    const { said: ofLeg } = await entry("?origin=ORD&destination=DEN");
    expect(ofLeg.at(-2)).toBe(`As of Dec 24, 2:00 AM CST. ${LOOK_AGAIN}`);
  });

  test("an entry that says when we last looked at the schedule gives the same time below", async () => {
    addPlane(db, "N1OFF", "Viasat", { aircraft: "Boeing 737-900" });
    addFleet(db, "N1OFF", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - DAY_SEC });
    const both = async () => {
      const { said } = await entry();
      return [said.find((l) => /our last look at .* schedule was/.test(l)), said.at(-2)];
    };
    updateFlights(db, "N1OFF", [B]);
    clock(NOW + 3 * HOUR);
    updateFlights(db, "N1YES", [A]);
    clock(NOW + 16 * HOUR);
    // The yes was read at 20:00 UTC, and the leg it leaves out three hours before.
    const left = await both();
    expect(left[0]).toContain("schedule was Dec 23, 17:00 UTC");
    expect(left[1]).toBe("As of Dec 23, 11:00 AM CST.");

    updateFlights(db, "N1OFF", []);
    db.query("DELETE FROM flight_assignment_log WHERE tail_number = 'N1OFF'").run();
    const alone = await both();
    expect(alone[0]).toContain("schedule was Dec 23, 20:00 UTC");
    expect(alone[1]).toBe("As of Dec 23, 2:00 PM CST.");
  });

  const base: WatchIcsInput = {
    canonicalHost: UA,
    fn: FN,
    date: DATE,
    verdict: { state: "prediction", probability: 0.27, observations: 12 },
    history: [],
    alternatives: [],
    dep: null,
    arr: null,
    depUnix: null,
    arrUnix: null,
    now: NOW,
  };

  test("odds too, and they alone say when a plane is usually named", () => {
    const said = watchDescription(base);
    expect(said).toContain("Aircraft usually assigned ~2 days out.");
    expect(said.at(-2)).toBe(`As of Dec 23, 5:00 PM UTC. ${LOOK_AGAIN}`);
  });

  test("the time alone under a note that already asks to check again", () => {
    const note = "This can still change. Check again on the day you fly.";
    const plane = { tail: "N1YES", aircraft: null } as const;
    const on = { ...plane, confidence: "verified" } as const;
    const off = { ...plane, wifi: "Thales" } as const;
    for (const verdict of [
      { state: "yes", ...on, planned: note },
      { state: "yes", ...on, oldRead: note },
      { state: "no", ...off, soFar: note },
      { state: "no", ...off, oldRead: note },
    ] as const) {
      const said = watchDescription({ ...base, verdict });
      expect(said).toContain(note);
      expect(said.at(-2)).toBe("As of Dec 23, 5:00 PM UTC.");
    }
    const plain = watchDescription({ ...base, verdict: { state: "no", ...off } });
    expect(plain.at(-2)).toEndWith(LOOK_AGAIN);
  });

  test("a cancelled flight too, since it can be put back on", () => {
    const said = watchDescription({
      ...base,
      verdict: { state: "cancelled", confirmed: true, message: "Listed as cancelled." },
      dep: "ORD",
      arr: "DEN",
      depUnix: FIRST,
    });
    expect(said.at(-2)).toBe(`As of Dec 23, 11:00 AM CST. ${LOOK_AGAIN}`);
  });

  test("a partner's flight asks for no second look: none would tell its Wi-Fi", () => {
    const said = watchDescription({
      ...base,
      verdict: { state: "none", message: "A partner's plane.", partner: true },
    });
    expect(said.at(-2)).toBe("As of Dec 23, 5:00 PM UTC.");
    expect(said.join("\n")).not.toMatch(/look again|days out/);
  });
});

test("once the date is over, the page's answer dates from our last sight of the plane, until it is final", async () => {
  updateFlights(db, "N1YES", [A]);
  // 1 AM in Chicago, the day after.
  clock(FIRST + 18 * HOUR);
  const { title, said, version } = await entry();
  expect(title).toBe("UA540 · aircraft not confirmed (last seen assigned: N1YES)");
  expect(said.slice(-2)).toEqual([
    "As of Dec 23, 11:00 AM CST.",
    `https://${UA}/check-flight/${FN}/${DATE}?utm_source=cal`,
  ]);
  expect(said.join("\n")).not.toMatch(/look again|\d% chance|final/);
  clock(FIRST + 3 * DAY_SEC);
  const last = await entry();
  expect(last.said.join("\n")).toContain("This calendar is final");
  expect(last.said.join("\n")).not.toContain("As of ");
  expect(last.version).toBeGreaterThan(version);
});

test("the version never falls when the first leg leaves and the answer moves to the next", async () => {
  updateFlights(db, "N1YES", [A]);
  updateFlights(db, "N2YES", [B]);
  clock(NOW + HOUR);
  updateFlights(db, "N1YES", []);
  updateFlights(db, "N3YES", [A]);
  const before = await entry();
  expect(before.title).toContain("N3YES");

  clock(FIRST + 3 * HOUR);
  noteLeftDepartures(db, ["UA"], [{ ...A, departed_at: FIRST + 600 }], FIRST + HOUR, "N3YES");
  updateFlights(db, "N3YES", []);
  updateFlights(db, "N2YES", [B]);
  const after = await entry();
  expect(after.title).toContain("N2YES");
  expect(after.title).not.toBe(before.title);
  expect(after.version).toBeGreaterThanOrEqual(before.version);
});

test("a swap raises the version though the new plane flies the day's other leg too", async () => {
  updateFlights(db, "N1YES", [A]);
  updateFlights(db, "N2YES", [B]);
  const before = await entry();

  clock(NOW + HOUR);
  updateFlights(db, "N2YES", []);
  updateFlights(db, "N1YES", [A, B]);
  expect((await entry()).version).toBeGreaterThan(before.version);
});
