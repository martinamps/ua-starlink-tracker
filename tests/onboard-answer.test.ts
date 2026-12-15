// The on-board banner's answer: the plane our stored schedule puts on the
// typed flight for the leg in the air now, or a plain "we can't name it".
// Every case is synthetic, so the snapshot's data can't move them.

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { PassengerBanner } from "../src/components/passenger-banner";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { ONBOARD_STALE_SEC, legInAir, onboardAnswer } from "../src/server/onboard-answer";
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
    expect(a.text).toContain("Starlink: listed, not yet verified");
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

  test("none stored for the flight, or none in the air now, says so and names nothing", () => {
    const db = makeSyntheticDb();
    starlinkTail(db, "N37508");
    // Tomorrow's leg, and one that landed hours ago: neither is the visitor's.
    leg(db, "N37508", "UA2024", NOW + 20 * 3600);
    leg(db, "N37508", "UA2024", NOW - 9 * 3600, { hours: 3 });
    for (const typed of ["UA2024", "UA9"]) {
      const a = ask(db, typed);
      expect(a.status).toBe("none");
      expect(a.tail).toBeNull();
      expect(a.tail_href).toBeNull();
      expect(a.text).toContain("can't name");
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

describe("banner markup", () => {
  const html = renderToStaticMarkup(PassengerBanner({ site: SITE }));

  test("says it shows our stored record and carries the answer's slots", () => {
    expect(html).toContain("stored record");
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
