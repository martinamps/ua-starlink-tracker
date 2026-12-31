// The on-board banner's answer: the plane our stored schedule puts on the
// typed flight for the leg in the air now, or a plain "we can't name it".
// Every case is synthetic, so the snapshot's data can't move them.

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { PassengerBanner } from "../src/components/passenger-banner";
import { logFlightAssignments } from "../src/database/assignment-log";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { ONBOARD_STALE_SEC, legInAir, onboardAnswer } from "../src/server/onboard-answer";
import { SPEED_DOWN_PATH, SPEED_SAMPLE_PATH, SPEED_TOKEN_HEADER } from "../src/server/speed-check";
import { settleSpeedSamples } from "../src/server/speed-settle";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

const UA = AIRLINES.UA;
const SITE = SITES.united;
const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const AS_HOST = "alaskastarlinktracker.com";
const HA_HOST = "hawaiianstarlinktracker.com";
const NOW = Math.floor(Date.now() / 1000);
const ONBOARD_IP = "74.244.242.158";

type Db = ReturnType<typeof makeSyntheticDb>;

function leg(
  db: Db,
  tail: string,
  flight: string,
  dep: number,
  opts: { from?: string; to?: string; hours?: number; readAt?: number } = {}
) {
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(
    tail,
    flight,
    opts.from ?? "ORD",
    opts.to ?? "DEN",
    dep,
    dep + (opts.hours ?? 3) * 3600,
    opts.readAt ?? NOW - 1800
  );
}

function starlinkTail(db: Db, tail: string, verified = true) {
  addPlane(db, tail, verified ? "Starlink" : null, { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, tail, verified ? "confirmed" : "unknown", {
    aircraftType: "Boeing 737 MAX 9",
    verifiedWifi: verified ? "Starlink" : null,
  });
}

const ask = (db: Db, typed: string, now = NOW) =>
  onboardAnswer(UA, SITE, createReaderFactory(db)("UA"), typed, now);

describe("onboard answer", () => {
  test("a typed flight with a stored Starlink plane in the air names it", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37502");
    leg(db, "N37502", "UA2019", NOW - 3600);
    const a = ask(db, "ua 2019");
    expect(a.status).toBe("plane");
    expect(a.flight).toBe("UA2019");
    expect(a.tail).toBe("N37502");
    expect(a.has_starlink).toBe(true);
    expect(a.text).toContain("Our schedule has N37502, a 737 MAX 9, on UA2019");
    expect(a.text).toContain("ORD to DEN");
    expect(a.text).toContain("It has Starlink, on our list since");
    expect(a.record).toContain("stored schedule");
    expect(a.record).toContain("Planes can be swapped");
    expect(a.tail_href).toBe("/fleet/N37502");
    db.close();
  });

  test("a listed plane our checks haven't read is worded as listed, not verified", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37503", false);
    leg(db, "N37503", "UA2020", NOW - 3600);
    const a = ask(db, "UA2020");
    expect(a.status).toBe("plane");
    expect(a.has_starlink).toBe(true);
    expect(a.text).toContain("It probably has Starlink: it is listed, not yet verified.");
    expect(a.text).not.toContain("It has Starlink");
    db.close();
  });

  test("a plane settled on other Wi-Fi is a no, named", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N37504", "Starlink", { aircraft: "Boeing 737-800" });
    addFleet(db, "N37504", "negative", { aircraftType: "Boeing 737-800", verifiedWifi: "Viasat" });
    leg(db, "N37504", "UA2021", NOW - 3600);
    const a = ask(db, "UA2021");
    expect(a.status).toBe("plane");
    expect(a.has_starlink).toBe(false);
    expect(a.text).toContain("N37504");
    expect(a.text).toContain("not Starlink");
    db.close();
  });

  test("a stored plane we don't list is named as not on our list", () => {
    const db = makeSyntheticDb();
    addFleet(db, "N37505", null, { aircraftType: "Boeing 737-800" });
    leg(db, "N37505", "UA2022", NOW - 3600);
    const a = ask(db, "UA2022");
    expect(a.status).toBe("plane");
    expect(a.tail).toBe("N37505");
    expect(a.has_starlink).toBeNull();
    expect(a.text).toContain("not on our Starlink list");
    db.close();
  });

  test("a listed plane held for its fit is on our list, not counted, and never 'not listed'", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N37601", null, { aircraft: "Embraer E175" });
    addFleet(db, "N37601", "unknown", { aircraftType: "Embraer E175" });
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, unsure, holds_until, read_at)
       VALUES ('UA', 'N37601', 'TUL', '2026-12-01', 0, '2099-01-01', ?)`
    ).run(NOW);
    leg(db, "N37601", "UA5480", NOW - 3600);
    const a = ask(db, "UA5480");
    expect(a.status).toBe("plane");
    expect(a.tail).toBe("N37601");
    expect(a.has_starlink).toBeNull();
    expect(a.text).toContain("on our Starlink list, but our records don't count it");
    expect(a.text).not.toContain("not on our Starlink list");
    // No "yet": a listed plane our checks settled on other Wi-Fi isn't coming.
    expect(a.text).toContain("our records don't count it as equipped.");
    expect(a.text).not.toContain("equipped yet");
    db.close();
  });

  test("on a through flight, a visitor still in the air gets the leg in the air, not the next", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37602");
    starlinkTail(db, "N37603");
    // Leg 1 lands in 15 min; leg 2 boards now and leaves in 45 min.
    leg(db, "N37602", "UA2100", NOW - 2 * 3600, { from: "EWR", to: "ORD", hours: 2.25 });
    leg(db, "N37603", "UA2100", NOW + 45 * 60, { from: "ORD", to: "SFO", hours: 4.5 });
    const a = ask(db, "UA2100");
    expect(a.tail).toBe("N37602");
    expect(a.text).toContain("EWR to ORD");
    // Between leg 1's landing and leg 2's departure, either could be the
    // visitor's: name neither. Once leg 2 is up, it answers.
    const between = ask(db, "UA2100", NOW + 30 * 60);
    expect(between.status).toBe("none");
    expect(between.tail).toBeNull();
    expect(between.leg).toBe("several");
    // Two legs are up: "has no UA2100 in the air" would be untrue.
    expect(between.text).toContain("more than one leg of UA2100");
    expect(ask(db, "UA2100", NOW + 50 * 60).tail).toBe("N37603");
    db.close();
  });

  test("of two legs under one number, the one in the air answers", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37506");
    starlinkTail(db, "N37507");
    leg(db, "N37506", "UA2023", NOW - 8 * 3600, { from: "EWR", to: "ORD", hours: 2 });
    leg(db, "N37507", "UA2023", NOW - 3600, { from: "ORD", to: "SFO", hours: 4 });
    leg(db, "N37506", "UA2023", NOW + 10 * 3600, { from: "SFO", to: "HNL", hours: 5 });
    expect(ask(db, "UA2023").tail).toBe("N37507");
    db.close();
  });

  test("a flight not in the air is answered for its next departure, and ties nothing to it", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37508");
    starlinkTail(db, "N37512");
    leg(db, "N37508", "UA2024", NOW + 20 * 3600, { from: "SFO", to: "LIH" });
    leg(db, "N37512", "UA2024", NOW + 44 * 3600, { from: "SFO", to: "LIH" });
    const a = ask(db, "UA2024");
    // The speed check ties a result to `tail` alone, and holds a "none".
    expect(a.status).toBe("none");
    expect(a.leg).toBe("next");
    expect(a.tail).toBeNull();
    expect(a.tail_href).toBeNull();
    expect(a.has_starlink).toBeNull();
    expect(a.text).toContain("has no UA2024 in the air right now");
    // Said before the plane: a visitor in the air must not take it for theirs.
    expect(a.text).toMatch(
      /can't name the plane you're on\. The next UA2024 we have a plane for is SFO to LIH, due to leave .+ (AM|PM) P[SD]T, with N37508, a/
    );
    expect(a.text).toContain("It has Starlink, on our list since");
    expect(a.text).not.toContain("N37512");
    expect(a.text).not.toContain(",.");
    // Our stored schedule never hears of a cancellation.
    expect(a.record).toContain("swapped, or the flight moved or cancelled");
    expect(a.record).not.toContain("the one you're on");
    db.close();
  });

  test("a next departure on a plane without Starlink says so", () => {
    const db = makeSyntheticDb();
    addPlane(db, "N37513", "Starlink", { aircraft: "Boeing 737-800" });
    addFleet(db, "N37513", "negative", { aircraftType: "Boeing 737-800", verifiedWifi: "Viasat" });
    leg(db, "N37513", "UA2028", NOW + 5 * 3600);
    const a = ask(db, "UA2028");
    expect(a.leg).toBe("next");
    expect(a.text).toContain("N37513");
    expect(a.text).toContain("not Starlink");
    db.close();
  });

  test("a flight later than the late landing still gets the plane it was on", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37514");
    starlinkTail(db, "N37515");
    // Due in 2 hours ago; the next day's leg is further off.
    leg(db, "N37514", "UA2029", NOW - 5 * 3600);
    leg(db, "N37515", "UA2029", NOW + 19 * 3600);
    const a = ask(db, "UA2029");
    expect(a.status).toBe("none");
    expect(a.leg).toBe("landed");
    expect(a.tail).toBeNull();
    expect(a.text).toMatch(
      /UA2029 \(ORD to DEN\) was due in on .+ M[SD]T\. If it's running late and you're on it/
    );
    expect(a.text).toContain("the plane we have for it is N37514, a 737 MAX 9.");
    expect(a.text).not.toContain("N37515");
    // Seven hours past its time it is no flight anyone is on: the next one is told.
    expect(ask(db, "UA2029", NOW + 5 * 3600).leg).toBe("next");
    db.close();
  });

  test("a flight hours late is told its own plane, not a later leg's that leaves sooner", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37518");
    starlinkTail(db, "N37519");
    // Due in 3 hours ago; the onward leg, on another plane, leaves in 2.
    const late = { from: "SFO", to: "ORD", hours: 4 };
    leg(db, "N37518", "UA2034", NOW - 7 * 3600, { ...late, readAt: NOW - 3600 });
    leg(db, "N37519", "UA2034", NOW + 2 * 3600, { from: "ORD", to: "EWR" });
    const a = ask(db, "UA2034");
    expect(a.leg).toBe("landed");
    expect(a.text).toContain("N37518");
    expect(a.text).not.toContain("N37519");
    // Last read before it was due: nothing says it is late, so the nearer leg is told.
    db.run("UPDATE upcoming_flights SET last_updated = ? WHERE tail_number = 'N37518'", [
      NOW - 4 * 3600,
    ]);
    const b = ask(db, "UA2034");
    expect(b.leg).toBe("next");
    expect(b.text).toContain("N37519");
    expect(b.tail).toBeNull();
    db.close();
  });

  test("a leg we can't name doesn't hide the plane we hold for another", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37520");
    starlinkTail(db, "N37521");
    leg(db, "N37520", "UA2035", NOW + 5 * 3600, { readAt: NOW - ONBOARD_STALE_SEC - 3600 });
    leg(db, "N37521", "UA2035", NOW + 29 * 3600);
    const a = ask(db, "UA2035");
    expect(a.leg).toBe("next");
    expect(a.text).toContain("The next UA2035 we have a plane for");
    expect(a.text).toContain("N37521");
    db.close();
  });

  test("a departed leg stored with no arrival is given no due time", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37522");
    leg(db, "N37522", "UA2036", NOW - 2 * 3600);
    db.run("UPDATE upcoming_flights SET arrival_time = 0");
    const a = ask(db, "UA2036");
    expect(a.leg).toBeNull();
    expect(a.text).toContain("can't name");
    db.close();
  });

  test("nothing stored, nothing near, or only an old read: names nothing and says what we follow", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37516");
    leg(db, "N37516", "UA2030", NOW - 12 * 3600, { hours: 3 });
    leg(db, "N37516", "UA2030", NOW + 60 * 3600);
    leg(db, "N37516", "UA2031", NOW + 5 * 3600, { readAt: NOW - ONBOARD_STALE_SEC - 3600 });
    for (const typed of ["UA2030", "UA2031", "UA9"]) {
      const a = ask(db, typed);
      expect(a.status).toBe("none");
      expect(a.leg).toBeNull();
      expect(a.tail).toBeNull();
      expect(a.record).toBeNull();
      expect(a.text).toContain("can't name");
      expect(a.text).toContain("Starlink list");
      expect(a.text).not.toContain("N37516");
    }
    db.close();
  });

  test("a stale read says how old it is and names no plane", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37509");
    leg(db, "N37509", "UA2025", NOW - 3600, { readAt: NOW - ONBOARD_STALE_SEC - 3600 });
    const a = ask(db, "UA2025");
    expect(a.status).toBe("stale");
    expect(a.tail).toBeNull();
    expect(a.has_starlink).toBeNull();
    expect(a.text).not.toContain("N37509");
    expect(a.text).toContain("13 hours old");
    db.close();
  });

  test("bad input never errors: invalid, or another carrier's number", () => {
    const db = makeSyntheticDb();
    for (const typed of ["", "<b>", "2019", "UA12345", "UA2019\n,env:prod", "x".repeat(500)]) {
      const a = ask(db, typed);
      expect(a.status).toBe("invalid");
      expect(a.flight).toBeNull();
      expect(a.text).not.toContain("<");
    }
    const delta = ask(db, "DL123");
    expect(delta.status).toBe("not_tracked");
    expect(delta.text).toContain("United");
    db.close();
  });

  test("legInAir counts boarding and a late landing, and nothing past them", () => {
    const slot = (dep: number, arr: number) =>
      ({ departure_time: dep, arrival_time: arr }) as Parameters<typeof legInAir>[0][number];
    expect(legInAir([slot(NOW + 30 * 60, NOW + 4 * 3600)], NOW)).not.toBeNull();
    expect(legInAir([slot(NOW - 4 * 3600, NOW - 60 * 60)], NOW)).not.toBeNull();
    expect(legInAir([slot(NOW + 2 * 3600, NOW + 5 * 3600)], NOW)).toBeNull();
    expect(legInAir([slot(NOW - 6 * 3600, NOW - 3 * 3600)], NOW)).toBeNull();
    // Between its times beats a boarding or late window; two either way name none.
    const flying = slot(NOW - 2 * 3600, NOW + 15 * 60);
    expect(legInAir([flying, slot(NOW + 45 * 60, NOW + 5 * 3600)], NOW)).toBe(flying);
    expect(legInAir([flying, slot(NOW - 3600, NOW + 3600)], NOW)).toBeNull();
    expect(
      legInAir([slot(NOW + 30 * 60, NOW + 3 * 3600), slot(NOW - 4 * 3600, NOW - 3600)], NOW)
    ).toBeNull();
  });
});

describe("the probe route answers the banner", () => {
  const FEED = "74.244.242.0/24,US,US-IL,Chicago,\n";

  async function post(db: Db, host: string, body: Record<string, unknown>, ip = ONBOARD_IP) {
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    return createApp(db).dispatch(
      new Request(`https://${host}/api/passenger-probe`, {
        method: "POST",
        // The banner's own request: a browser's fetch to its own origin.
        headers: {
          host,
          "cf-connecting-ip": ip,
          "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605.1.15",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify(body),
      })
    );
  }

  test("a typed flight gets the stored plane, and the report is still kept", async () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37510");
    leg(db, "N37510", "UA2026", NOW - 3600);
    const res = await post(db, UA_HOST, {
      source: "manual",
      outcome: "manual_report",
      claimed_flight: "UA2026",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { answer } = (await res.json()) as { answer: Record<string, unknown> };
    expect(answer.status).toBe("plane");
    expect(answer.tail).toBe("N37510");
    const rows = db.query("SELECT claimed_flight, source FROM passenger_reports").all();
    expect(rows).toEqual([{ claimed_flight: "UA2026", source: "manual" }]);
    db.close();
  });

  test("each answer is counted by its kind and leg, never by its flight", async () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37517");
    leg(db, "N37517", "UA2032", NOW - 3600);
    leg(db, "N37517", "UA2033", NOW + 5 * 3600);
    const seen: unknown[] = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.PASSENGER_ANSWER) seen.push(tags);
    };
    try {
      for (const claimed_flight of ["UA2032", "UA2033", "UA9"]) {
        await post(db, UA_HOST, { source: "manual", claimed_flight });
      }
      await post(db, UA_HOST, { source: "probe", outcome: "timeout" });
    } finally {
      metrics.increment = original;
    }
    expect(seen).toEqual([
      { airline: "united", answer: "plane", leg: "in_air" },
      { airline: "united", answer: "none", leg: "next" },
      { airline: "united", answer: "none", leg: "none" },
    ]);
    db.close();
  });

  test("the page-load probe and the hub keep their bare 202", async () => {
    const db = makeSyntheticDb();
    const probe = await post(db, UA_HOST, { source: "probe", outcome: "timeout" });
    expect(probe.status).toBe(202);
    expect(await probe.text()).toBe("");
    const hub = await post(db, HUB_HOST, {
      source: "manual",
      outcome: "manual_report",
      claimed_flight: "UA2026",
    });
    expect(hub.status).toBe(202);
    db.close();
  });

  test("only the banner's audience is answered: United's site, from a Starlink address", async () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37511");
    leg(db, "N37511", "UA2027", NOW - 3600);
    const typed = { source: "manual", outcome: "manual_report", claimed_flight: "UA2027" };
    const ground = await post(db, UA_HOST, typed, "8.8.8.8");
    expect(ground.status).toBe(202);
    expect(await ground.text()).toBe("");
    for (const host of [AS_HOST, HA_HOST]) {
      const other = await post(db, host, typed);
      expect(other.status).toBe(202);
      expect(await other.text()).toBe("");
    }
    // None of them is the banner's audience, so none is kept
    // (passenger-detect.test.ts: counted, never stored).
    const kept = db.query("SELECT COUNT(*) AS n FROM passenger_reports").get() as { n: number };
    expect(kept.n).toBe(0);
    db.close();
  });

  test("a hostile body is answered as invalid, never an error", async () => {
    const db = makeSyntheticDb();
    for (const claimed of ["<script>", "UA2019\n,env:prod", 12, null]) {
      const res = await post(db, UA_HOST, { source: "manual", claimed_flight: claimed });
      expect([200, 202]).toContain(res.status);
      if (res.status === 200) {
        const { answer } = (await res.json()) as { answer: { status: string } };
        expect(answer.status).toBe("invalid");
      }
    }
    const junk = await createApp(db).dispatch(
      new Request(`https://${UA_HOST}/api/passenger-probe`, {
        method: "POST",
        headers: { host: UA_HOST, "cf-connecting-ip": ONBOARD_IP },
        body: "not json",
      })
    );
    expect(junk.status).toBe(202);
    db.close();
  });
});

describe("a speed check beside an answer about another leg", () => {
  test("is never tied to the plane the box tells, at once or after that leg has flown", async () => {
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
    const app = createApp(db);
    const base = `https://${UA_HOST}`;
    const headers = {
      host: UA_HOST,
      "cf-connecting-ip": ONBOARD_IP,
      "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/605.1.15",
      "sec-fetch-site": "same-origin",
    };
    const check = async (flight: string) => {
      const down = await app.dispatch(new Request(`${base}${SPEED_DOWN_PATH}?r=1`, { headers }));
      const t = down.headers.get(SPEED_TOKEN_HEADER);
      const body = JSON.stringify({ t, f: flight, b: 1_000_000, d: 500, r: 60 });
      const sent = new Request(`${base}${SPEED_SAMPLE_PATH}`, { method: "POST", headers, body });
      return (await app.dispatch(sent)).json();
    };
    for (const [tail, flight, dep, told] of [
      ["N37523", "UA2037", NOW + 5 * 3600, "next"],
      ["N37524", "UA2038", NOW - 6 * 3600, "landed"],
    ] as const) {
      starlinkTail(db, tail);
      leg(db, tail, flight, dep);
      const flown = {
        flight_number: flight,
        departure_airport: "ORD",
        arrival_airport: "DEN",
        departure_time: dep,
        arrival_time: dep + 3 * 3600,
      };
      logFlightAssignments(db, "UA", tail, [flown], dep - 1800);
      const a = ask(db, flight);
      expect(a.leg).toBe(told);
      expect(a.text).toContain(tail);
      expect(await check(flight)).toMatchObject({ recorded: true, counts: false });
    }
    // The next departure has landed by the last two passes.
    for (const hours of [1, 6, 9, 30]) {
      expect(settleSpeedSamples(db, createReaderFactory(db), NOW + hours * 3600).placed).toBe(0);
    }
    const rows = db.query("SELECT tail_number AS t FROM speed_samples").all();
    expect(rows).toEqual([{ t: null }, { t: null }]);
    db.close();
  });
});

describe("banner markup", () => {
  const html = renderToStaticMarkup(PassengerBanner({ site: SITE }));

  test("says it shows our stored record and carries the answer's slots", () => {
    expect(html).toContain("stored record");
    // The box is for the flight the visitor is on, and a report confirms no
    // plane: nothing reads one back but the repeat check.
    expect(html).toContain("the flight you&#x27;re on");
    expect(html).not.toContain("confirm");
    for (const id of [
      "psgr-answer",
      "psgr-answer-text",
      "psgr-answer-note",
      "psgr-answer-record",
      "psgr-answer-link",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
  });
});
