/**
 * Chrome extension v2 logic + cross-contract tests.
 *
 * The extension's pure logic (chrome-extension/lib.js) normalizes every API
 * payload into a claim-ladder answer before rendering. Unit tests pin that
 * mapping; the dispatch tests feed the normalizer REAL responses from the
 * frozen /api/check-flight contract and the hub's /api/check-any-flight, so
 * a wire-shape change that would break the shipped extension fails here.
 * Assertions are shape-based — they must survive snapshot data drift.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { inferSubfleet } from "../src/airlines/flight-number";
import { AIRLINES } from "../src/airlines/registry";
import { dohDateISO } from "../src/api/qatar-status";
import { type QatarVerdict, addDaysISO, qatarHistoryReason } from "../src/api/qatar-verdict";
import { probLabel, shareLabel, sharePhrase } from "../src/components/ui/format";
import { upsertQatarEquipmentHistory, upsertQatarSchedule } from "../src/database/database";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { jsonOf, makeSyntheticDb, openSnapshot } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";

const CLAIM_STATUSES = ["verified", "installed", "predicted", "no_starlink", "unknown"];

// ─────────────────────────────────────────────────────────────────────────────
// Endpoint routing
// ─────────────────────────────────────────────────────────────────────────────

describe("extension endpoint routing", () => {
  test("UA stays on the frozen per-airline check-flight contract", () => {
    const url = extLib.endpointFor("UA123", "2026-06-01");
    expect(url).toStartWith(`https://${UA_HOST}/api/check-flight?`);
    expect(url).toContain("flight_number=UA123");
    expect(url).toContain("date=2026-06-01");
  });

  test("non-UA tracked carriers route to the hub's check-any-flight", () => {
    for (const fn of ["HA50", "AS2402"]) {
      const url = extLib.endpointFor(fn, "2026-06-01");
      expect(url).toStartWith(`https://${HUB_HOST}/api/check-any-flight?`);
      expect(url).toContain(`flight_number=${fn}`);
    }
  });

  test("untracked carriers and malformed input never produce a URL", () => {
    expect(extLib.endpointFor("DL123", "2026-06-01")).toBeNull();
    expect(extLib.endpointFor("UA12345", "2026-06-01")).toBeNull();
    expect(extLib.endpointFor("UA123", "06/01/2026")).toBeNull();
    expect(extLib.endpointFor("UA123", "2026-06-01x")).toBeNull();
    expect(extLib.endpointFor(null, "2026-06-01")).toBeNull();
  });

  test("lowercase input is normalized before hitting the wire", () => {
    expect(extLib.endpointFor("ua123", "2026-06-01")).toContain("flight_number=UA123");
    expect(extLib.detectCarrier("ha50")).toBe("HA");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Flight extraction
// ─────────────────────────────────────────────────────────────────────────────

describe("Travel Impact Model URL parsing", () => {
  test("parses comma- and dash-separated itinerary segments", () => {
    for (const sep of [",", "-"]) {
      const url = `https://travelimpactmodel.org/lookup/flight?itinerary=${["SFO", "EWR", "UA", "1234", "20260601"].join(sep)}`;
      const segments = extLib.parseTimSegments(url);
      expect(segments).toHaveLength(1);
      expect(segments[0]).toEqual({
        origin: "SFO",
        destination: "EWR",
        carrier: "UA",
        flightNumber: "UA1234",
        date: "2026-06-01",
      });
    }
  });

  test("multi-leg itineraries yield one segment per leg, deduped", () => {
    const url =
      "https://x/flight?itinerary=SFO,DEN,UA,500,20260601,DEN,EWR,UA,1500,20260601,DEN,EWR,UA,1500,20260601";
    const segments = extLib.parseTimSegments(url);
    expect(segments).toHaveLength(2);
    expect(segments.map((s: { flightNumber: string }) => s.flightNumber)).toEqual([
      "UA500",
      "UA1500",
    ]);
  });

  test("carries untracked carriers through (caller filters)", () => {
    const segments = extLib.parseTimSegments("https://x/flight?itinerary=JFK,LAX,B6,623,20260601");
    expect(segments).toHaveLength(1);
    expect(segments[0].carrier).toBe("B6");
    expect(extLib.detectCarrier(segments[0].flightNumber)).toBeNull();
  });

  test("garbage in, empty array out — never throws", () => {
    for (const bad of [null, undefined, 42, "", "no segments here", "UA,123"]) {
      expect(extLib.parseTimSegments(bad)).toEqual([]);
    }
  });
});

describe("per-card itinerary aggregation", () => {
  const tim = (itinerary: string) => `https://travelimpactmodel.org/lookup/flight?${itinerary}`;

  test("decoded segments are authoritative, tracked or not", () => {
    const ours = extLib.timCardSegments([tim("itinerary=SFO,EWR,UA,123,20260601")]);
    expect(ours.parsed).toBe(true);
    expect(ours.segments).toEqual([
      { flightNumber: "UA123", date: "2026-06-01", origin: "SFO", destination: "EWR" },
    ]);

    // Decoded and foreign: parsed stays true so the caller skips the
    // heuristics rather than text-matching a competitor's card.
    const theirs = extLib.timCardSegments([tim("itinerary=JFK,LAX,B6,623,20260601")]);
    expect(theirs.parsed).toBe(true);
    expect(theirs.segments).toEqual([]);
  });

  test("an itinerary encoding that no longer decodes falls back, it does not settle", () => {
    // The attribute is present and the flight IS United; only the separator
    // changed. Reporting parsed:false is what keeps the heuristics available.
    const drifted = extLib.timCardSegments([tim("itinerary=SFO.EWR.UA.123.20260601")]);
    expect(drifted.parsed).toBe(false);
    expect(drifted.segments).toEqual([]);
    expect(extLib.timCardSegments([]).parsed).toBe(false);
    expect(extLib.timCardSegments(null).parsed).toBe(false);
  });

  test("legs repeated across elements are deduped", () => {
    const url = tim("itinerary=SFO,DEN,UA,500,20260601,DEN,EWR,UA,1500,20260601");
    const both = extLib.timCardSegments([url, url]);
    expect(both.segments.map((s: { flightNumber: string }) => s.flightNumber)).toEqual([
      "UA500",
      "UA1500",
    ]);
  });
});

describe("attribute and text extraction fallbacks", () => {
  const ALL = ["UA", "HA", "AS"];

  test("attribute forms: XX-NNNN-YYYYMMDD, XX-NNNN, /XX/NNNN/", () => {
    expect(extLib.parseAttrFlightNumber("foo UA-1234-20260601 bar", ALL)).toBe("UA1234");
    expect(extLib.parseAttrFlightNumber("HA-50", ALL)).toBe("HA50");
    expect(extLib.parseAttrFlightNumber("/booking/AS/118/details", ALL)).toBe("AS118");
    expect(extLib.parseAttrFlightNumber("DL-1234-20260601", ALL)).toBeNull();
    expect(extLib.parseAttrFlightNumber("", ALL)).toBeNull();
    expect(extLib.parseAttrFlightNumber(null, ALL)).toBeNull();
  });

  test("attribute extraction is gated on the carriers named in the card", () => {
    // Google's obfuscated attribute soup is full of two-letter fragments. Only
    // an airline the card actually names may be matched out of it.
    expect(extLib.parseAttrFlightNumber("data-jsdata=deferred;AS-12;x", ["UA"])).toBeNull();
    expect(extLib.parseAttrFlightNumber("/gws/HA/9/img", ["UA"])).toBeNull();
    expect(extLib.parseAttrFlightNumber("data-jsdata=deferred;AS-12;x", ["AS"])).toBe("AS12");
    // Fails closed: no gate supplied, no match, ever.
    expect(extLib.parseAttrFlightNumber("foo UA-1234-20260601 bar")).toBeNull();
    expect(extLib.parseAttrFlightNumber("foo UA-1234-20260601 bar", [])).toBeNull();
    expect(extLib.parseAttrFlightNumber("foo UA-1234-20260601 bar", ["DL"])).toBeNull();
  });

  test("carriersNamedIn is the shared airline-name gate", () => {
    expect(extLib.carriersNamedIn("United · UA 1234 · 5h 30m")).toEqual(["UA"]);
    expect(extLib.carriersNamedIn("Alaska/Hawaiian codeshare")).toEqual(["HA", "AS"]);
    expect(extLib.carriersNamedIn("Delta · DL 456")).toEqual([]);
    expect(extLib.carriersNamedIn(null)).toEqual([]);
  });

  test("text extraction requires the airline-name marker", () => {
    expect(extLib.extractFlightNumbersFromText("United · UA 1234 · 5h 30m")).toEqual(["UA1234"]);
    expect(extLib.extractFlightNumbersFromText("Alaska AS2402 nonstop")).toEqual(["AS2402"]);
    // "AS 123" without "Alaska" in the card is a common-word trap, not a flight.
    expect(extLib.extractFlightNumbersFromText("listed AS 123 options")).toEqual([]);
    expect(extLib.extractFlightNumbersFromText("Delta DL 456 nonstop")).toEqual([]);
    expect(extLib.extractFlightNumbersFromText("")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Claim normalization (unit)
// ─────────────────────────────────────────────────────────────────────────────

describe("claim normalization", () => {
  test("check-flight shapes map onto the ladder", () => {
    expect(
      extLib.normalizeClaim({ hasStarlink: true, confidence: "verified", flights: [] })
    ).toMatchObject({ status: "verified" });
    expect(
      extLib.normalizeClaim({ hasStarlink: true, confidence: "likely", flights: [] })
    ).toMatchObject({ status: "installed" });
    expect(
      extLib.normalizeClaim({ hasStarlink: false, confidence: "verified", flights: [] })
    ).toMatchObject({ status: "no_starlink" });

    const predicted = extLib.normalizeClaim({
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.92, confidence: "high", n_observations: 14 },
      flights: [],
    });
    expect(predicted).toEqual({
      status: "predicted",
      probability: 0.92,
      predictionConfidence: "high",
      nObservations: 14,
      airline: null,
    });
  });

  test("check-any-flight shapes map onto the ladder (top-level probability)", () => {
    const predicted = extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Alaska Airlines",
      probability: 0.85,
      confidence: "medium",
      reason: "x",
      flights: [],
    });
    expect(predicted).toMatchObject({
      status: "predicted",
      probability: 0.85,
      predictionConfidence: "medium",
      airline: "Alaska Airlines",
    });

    // Type-level answers carry no probability — honest unknown, not a badge.
    const typeOnly = extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Hawaiian Airlines",
      confidence: "type",
      reason: "determined by aircraft type",
      flights: [],
    });
    expect(typeOnly.status).toBe("unknown");
  });

  test("hostile or drifted payloads land on unknown, never a yes", () => {
    for (const payload of [
      null,
      undefined,
      [],
      "yes",
      { error: "Airline not tracked. Tracked: UA, HA, AS" },
      { hasStarlink: "true" },
      { hasStarlink: null, prediction: { probability: "0.9" } },
      { hasStarlink: null, probability: Number.NaN },
      {},
    ]) {
      expect(extLib.normalizeClaim(payload).status).toBe("unknown");
    }
    // Out-of-range probabilities clamp instead of rendering ~150%.
    expect(extLib.normalizeClaim({ hasStarlink: null, probability: 1.5 }).probability).toBe(1);
  });

  test("transport failures are retryable; parsed answers are settled", () => {
    expect(extLib.claimFromResponse({ success: false, error: "timeout" })).toEqual({
      claim: extLib.unknownClaim(),
      retryable: true,
    });
    expect(extLib.claimFromResponse(undefined).retryable).toBe(true);
    const settled = extLib.claimFromResponse({ success: true, data: { error: "not tracked" } });
    expect(settled.retryable).toBe(false);
    expect(settled.claim.status).toBe("unknown");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Badging policy
// ─────────────────────────────────────────────────────────────────────────────

describe("badging policy", () => {
  const predicted = (probability: number, predictionConfidence = "high") => ({
    ...extLib.unknownClaim(),
    status: "predicted",
    probability,
    predictionConfidence,
  });

  test("verified and installed always badge; negatives and unknowns never do", () => {
    expect(extLib.shouldBadge({ ...extLib.unknownClaim(), status: "verified" })).toBe(true);
    expect(extLib.shouldBadge({ ...extLib.unknownClaim(), status: "installed" })).toBe(true);
    expect(extLib.shouldBadge({ ...extLib.unknownClaim(), status: "no_starlink" })).toBe(false);
    expect(extLib.shouldBadge(extLib.unknownClaim())).toBe(false);
    expect(extLib.shouldBadge(null)).toBe(false);
  });

  test("predictions badge only at ≥ threshold with non-low confidence", () => {
    expect(extLib.shouldBadge(predicted(0.92))).toBe(true);
    expect(extLib.shouldBadge(predicted(extLib.PREDICTION_BADGE_THRESHOLD))).toBe(true);
    expect(extLib.shouldBadge(predicted(0.79))).toBe(false);
    expect(extLib.shouldBadge(predicted(0.95, "low"))).toBe(false);
  });

  // What content.js adds to the claim of a card whose itinerary data holds one flight.
  const oneFlight = (claim: object, flightNumber = "UA1234") => ({
    ...extLib.combineClaims([{ ...claim, flightNumber }]),
    oneFlight: true,
  });

  test("a United mainline flight's own history badges from 60%, on a one-flight card only", () => {
    const answer = (probability: number, confidence = "high", n_observations = 20) =>
      extLib.normalizeClaim({
        hasStarlink: null,
        confidence: "predicted",
        prediction: { probability, confidence, n_observations },
        flights: [],
      });
    expect(extLib.FLIGHT_ODDS_BADGE_THRESHOLD).toBe(0.6);
    expect(extLib.shouldBadge(oneFlight(answer(0.6)))).toBe(true);
    expect(extLib.filterTier(oneFlight(answer(0.6)))).toBe("starlink");
    expect(extLib.badgeLabel(oneFlight(answer(0.64)))).toBe("Starlink ~64%");
    expect(extLib.shouldBadge(oneFlight(answer(0.59)))).toBe(false);
    // A low grade, and a number with no history (its subfleet's share), stay off.
    expect(extLib.shouldBadge(oneFlight(answer(0.7, "low")))).toBe(false);
    expect(extLib.shouldBadge(oneFlight(answer(0.7, "high", 0)))).toBe(false);

    // United Express keeps the 80% bar, by the site's own number rule.
    for (const n of [1, 999, 2999, 3000, 5212, 6999]) {
      const express = inferSubfleet(AIRLINES.UA, `UA${n}`) === "express";
      expect(extLib.shouldBadge(oneFlight(answer(0.79), `UA${n}`))).toBe(!express);
      expect(extLib.shouldBadge(oneFlight(answer(0.8), `UA${n}`))).toBe(true);
    }

    // A connection, or a card not known to hold one flight, keeps the 80% bar.
    const connection = extLib.combineClaims([answer(0.7), answer(0.75)]);
    expect(extLib.shouldBadge(connection)).toBe(false);
    expect(extLib.filterTier(connection)).toBe("maybe");
    expect(extLib.shouldBadge(extLib.combineClaims([answer(0.7)]))).toBe(false);
    expect(extLib.shouldBadge(extLib.combineClaims([answer(0.85), answer(0.99)]))).toBe(true);
  });

  test("a share of aircraft keeps the 80% bar: no replay has tested it", () => {
    const alaska = (probability: number) =>
      extLib.normalizeClaim({
        hasStarlink: null,
        airline: "Alaska Airlines",
        probability,
        confidence: "type",
        flights: [],
      });
    const qatar = (probability: number) =>
      extLib.normalizeClaim({
        hasStarlink: null,
        airline: "Qatar Airways",
        probability,
        confidence: "high",
        basis: "history",
        n_recent_observations: 20,
        flights: [],
      });
    for (const claimOf of [alaska, qatar]) {
      expect(extLib.shouldBadge(oneFlight(claimOf(0.79)))).toBe(false);
      expect(extLib.shouldBadge(oneFlight(claimOf(0.8)))).toBe(true);
    }
  });

  test("Starlink only sorts settled answers into three tiers, never unknowns", () => {
    const claim = (status: string) => ({ ...extLib.unknownClaim(), status });
    expect(extLib.filterTier(claim("verified"))).toBe("starlink");
    expect(extLib.filterTier(claim("installed"))).toBe("starlink");
    expect(extLib.filterTier(predicted(0.92))).toBe("starlink");
    expect(extLib.filterTier(claim("no_starlink"))).toBe("no");
    expect(extLib.filterTier(predicted(0.4))).toBe("no");
    // Odds held off the badge are not a no: a low grade, or just under the bar.
    expect(extLib.filterTier(predicted(0.95, "low"))).toBe("maybe");
    expect(extLib.filterTier(predicted(0.74))).toBe("maybe");
    expect(extLib.filterTier(predicted(0.5))).toBe("maybe");
    expect(extLib.filterTier(predicted(0.49))).toBe("no");
    expect(extLib.filterTier(extLib.unknownClaim())).toBeNull();
    expect(extLib.filterTier(null)).toBeNull();
  });

  test("multi-leg combine: the weakest leg wins", () => {
    const verified = { ...extLib.unknownClaim(), status: "verified" };
    const installed = { ...extLib.unknownClaim(), status: "installed" };
    expect(extLib.combineClaims([verified, installed]).status).toBe("installed");
    expect(extLib.combineClaims([verified, extLib.unknownClaim()]).status).toBe("unknown");
    expect(
      extLib.combineClaims([verified, { ...extLib.unknownClaim(), status: "no_starlink" }]).status
    ).toBe("no_starlink");
    const combined = extLib.combineClaims([predicted(0.95), predicted(0.82)]);
    expect(combined.status).toBe("predicted");
    expect(combined.probability).toBe(0.82);
    expect(extLib.combineClaims([]).status).toBe("unknown");
  });

  test("multi-leg combine: probability and confidence grade are both worst-case", () => {
    // The least-likely leg is not necessarily the least-trusted one. Inheriting
    // the min-probability leg's grade laundered a low-confidence leg — which
    // shouldBadge suppresses on its own — into a badge via its sibling.
    const mixed = extLib.combineClaims([predicted(0.95, "low"), predicted(0.88, "high")]);
    expect(mixed.probability).toBe(0.88);
    expect(mixed.predictionConfidence).toBe("low");
    expect(extLib.shouldBadge(mixed)).toBe(false);
    expect(extLib.shouldBadge(predicted(0.95, "low"))).toBe(false);

    expect(extLib.combineClaims([predicted(0.9, "high"), predicted(0.95, "medium")])).toMatchObject(
      {
        probability: 0.9,
        predictionConfidence: "medium",
      }
    );
    // An ungraded prediction (registry/subfleet answer) neither weakens a
    // graded sibling nor invents a grade of its own.
    expect(
      extLib.combineClaims([predicted(0.99, null), predicted(0.9, "high")]).predictionConfidence
    ).toBe("high");
    expect(
      extLib.combineClaims([predicted(0.99, null), predicted(0.9, null)]).predictionConfidence
    ).toBeNull();
  });

  test("badge copy states the rung, never a bare boolean", () => {
    expect(extLib.badgeLabel({ ...extLib.unknownClaim(), status: "verified" })).toBe("Starlink");
    expect(extLib.badgeLabel({ ...extLib.unknownClaim(), status: "installed" })).toBe(
      "Starlink (installed)"
    );
    expect(extLib.badgeLabel(predicted(0.876))).toBe("Starlink ~88%");
    expect(extLib.badgeLabel(predicted(0.998))).toBe("Starlink ~99%");
    expect(extLib.badgeTitle({ ...extLib.unknownClaim(), status: "installed" })).toContain(
      "not confirmed on the airline's site"
    );
    const title = extLib.badgeTitle({ ...predicted(0.876), nObservations: 3 });
    expect(title).toContain("~88%");
    expect(title).toContain("3 observed departures");
    expect(extLib.badgeClass(predicted(0.9))).toContain("starlink-wifi-badge--predicted");
  });

  test("localTodayIso yields a YYYY-MM-DD in local time", () => {
    expect(extLib.localTodayIso()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(extLib.localTodayIso(new Date(2026, 0, 5))).toBe("2026-01-05");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Qatar (v2.1): equipment-type answers from the hub
// ─────────────────────────────────────────────────────────────────────────────

describe("Qatar claims", () => {
  const tim = (itinerary: string) => `https://travelimpactmodel.org/lookup/flight?${itinerary}`;

  test("QR is detected, routed to the hub, and named-gated", () => {
    expect(extLib.detectCarrier("qr7")).toBe("QR");
    expect(extLib.endpointFor("QR7", "2026-06-01")).toStartWith(
      `https://${HUB_HOST}/api/check-any-flight?`
    );
    expect(extLib.carriersNamedIn("Qatar Airways · QR 7")).toEqual(["QR"]);
    expect(extLib.extractFlightNumbersFromText("Qatar Airways QR 701")).toEqual(["QR701"]);
  });

  test("QR+QR itineraries are two legs; QR+BA stays unbadged", () => {
    const qrqr = extLib.timCardSegments([
      tim("itinerary=JFK,DOH,QR,702,20260601,DOH,BKK,QR,830,20260602"),
    ]);
    expect(qrqr.segments.length).toBe(2);
    expect(qrqr.untrackedLegs).toBe(0);
    const qrba = extLib.timCardSegments([
      tim("itinerary=DOH,LHR,QR,7,20260601,LHR,EDI,BA,1440,20260601"),
    ]);
    expect(qrba.untrackedLegs).toBe(1);
  });

  test("schedule yes → installed, titled with the scheduled type", () => {
    const claim = extLib.normalizeClaim({
      hasStarlink: true,
      airline: "Qatar Airways",
      confidence: "type",
      basis: "schedule",
      reason: "x",
      flights: [{ tail_number: null, aircraft_type: "Boeing 777-300ER", starlink: "yes" }],
    });
    expect(claim.status).toBe("installed");
    expect(extLib.shouldBadge(claim)).toBe(true);
    expect(extLib.badgeTitle(claim)).toContain("Scheduled aircraft (Boeing 777-300ER)");
    expect(extLib.badgeTitle(claim)).not.toContain("verified");
  });

  test("schedule no and type-only null never badge", () => {
    const no = extLib.normalizeClaim({ hasStarlink: false, confidence: "type", basis: "schedule" });
    expect(extLib.shouldBadge(no)).toBe(false);
    const rolling = extLib.normalizeClaim({
      hasStarlink: null,
      confidence: "type",
      basis: "schedule",
    });
    expect(rolling.status).toBe("unknown");
    expect(extLib.shouldBadge(rolling)).toBe(false);
  });

  test("history probability → predicted; low grade or zero never badges", () => {
    const history = (probability: number, confidence: string) =>
      extLib.normalizeClaim({
        hasStarlink: null,
        airline: "Qatar Airways",
        probability,
        confidence,
        basis: "history",
        n_recent_observations: 12,
        flights: [],
      });
    const good = history(0.86, "medium");
    expect(good.status).toBe("predicted");
    expect(extLib.shouldBadge(good)).toBe(true);
    expect(extLib.badgeTitle(good)).toContain("12 recent and scheduled operating days");
    expect(extLib.badgeTitle(good)).toContain("At least ~86%");
    expect(extLib.shouldBadge(history(0.94, "low"))).toBe(false);
    expect(extLib.shouldBadge(history(0, "high"))).toBe(false);
  });

  test("a swap-risk probability names the scheduled type, not 'publishes later'", () => {
    const claim = extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Qatar Airways",
      probability: 0.84,
      confidence: "high",
      basis: "schedule",
      n_recent_observations: 20,
      flights: [{ tail_number: null, aircraft_type: "Boeing 777-300ER", starlink: "yes" }],
    });
    expect(claim.status).toBe("predicted");
    const title = extLib.badgeTitle(claim);
    expect(title).toContain("Boeing 777-300ER");
    expect(title).not.toContain("publishes the actual aircraft");
  });

  test("an HA payload with top-level n_recent_observations keeps its pre-2.1 claim", () => {
    const claim = extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Hawaiian Airlines",
      probability: 0.9,
      confidence: "medium",
      n_recent_observations: 7,
      reason: "x",
      flights: [],
    });
    expect(claim).toEqual({
      status: "predicted",
      probability: 0.9,
      predictionConfidence: "medium",
      nObservations: null,
      airline: "Hawaiian Airlines",
    });
    expect(extLib.badgeTitle(claim)).toBe(
      "~90% chance this flight gets a Starlink-equipped aircraft (Hawaiian Airlines). Airlines assign the actual aircraft ~2 days before departure."
    );
  });

  describe("round trip through the hub handler", () => {
    let app: ReturnType<typeof createApp>;
    // Pinned mid IATA summer season: the verdict uses only the query's own
    // season once it has enough days, so a wall-clock window that straddles
    // the late-Oct or late-Mar changeover drops the days before it and the
    // "20 days" below stop being 20.
    const nowSec = Date.parse("2026-07-15T12:00:00Z") / 1000;
    const day = (offset: number) => addDaysISO(dohDateISO(nowSec), offset);

    afterAll(() => setSystemTime());

    beforeAll(() => {
      setSystemTime(new Date(nowSec * 1000));
      const db = makeSyntheticDb();
      const leg = (fn: string, date: string, eq: string) => {
        const dep = Date.parse(`${date}T06:40:00Z`) / 1000;
        upsertQatarSchedule(db, {
          flight_number: fn,
          scheduled_date: date,
          departure_airport: "DOH",
          arrival_airport: "LHR",
          departure_time: dep,
          arrival_time: dep + 7 * 3600,
          equipment_code: eq,
          wifi_verdict: null,
          flight_status: "SCHEDULED",
          last_updated: nowSec,
        });
      };
      leg("QR1", day(1), "77W");
      leg("QR3", day(1), "388");
      for (let i = -19; i <= 0; i++) {
        const date = day(i);
        const dep = Date.parse(`${date}T06:40:00Z`) / 1000;
        upsertQatarEquipmentHistory(
          db,
          {
            flight_number: "QR15",
            departure_airport: "DOH",
            service_date: date,
            arrival_airport: "LHR",
            departure_time: dep,
            arrival_time: null,
            equipment_code: "77W",
            flight_status: "ARRIVED",
            fetch_origin: "DOH",
            fetch_destination: "LHR",
            fetch_date: date,
          },
          nowSec
        );
      }
      app = createApp(db);
    });

    const claimFor = async (fn: string, date: string) =>
      extLib.normalizeClaim(
        await jsonOf(app, `/api/check-any-flight?flight_number=${fn}&date=${date}`, HUB_HOST)
      );

    // A 777-300ER is never "installed": nine of the type are held back by name
    // (tests/qatar-held-back.test.ts covers the odds it gets instead).
    test("in-window 777-300ER is not installed; A380 → no_starlink", async () => {
      expect((await claimFor("QR1", day(1))).status).not.toBe("installed");
      expect((await claimFor("QR3", day(1))).status).toBe("no_starlink");
    });

    test("+20 on 20 all-777 days → predicted and badged", async () => {
      const claim = await claimFor("QR15", day(20));
      expect(claim.status).toBe("predicted");
      expect(extLib.shouldBadge(claim)).toBe(true);
      expect(claim.nObservations).toBe(20);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Cross-contract: normalizer × real API responses
// ─────────────────────────────────────────────────────────────────────────────

describe("extension normalizer against live handler responses", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    db = openSnapshot();
    app = createApp(db);
  });

  // Past date sits outside FR24's lookup window, so no network is attempted.
  test("UA frozen endpoint: prediction branch normalizes to a predicted claim", async () => {
    const body = await jsonOf(
      app,
      "/api/check-flight?flight_number=UA1234&date=2024-01-15",
      UA_HOST
    );
    const claim = extLib.normalizeClaim(body);
    expect(claim.status).toBe("predicted");
    expect(claim.probability).toBeGreaterThanOrEqual(0);
    expect(claim.probability).toBeLessThanOrEqual(1);
    expect(["high", "medium", "low"]).toContain(claim.predictionConfidence);
    expect(typeof claim.nObservations).toBe("number");
  });

  test.each([
    ["HA9999", "HNL", 1774200000],
    ["AS118", "SEA", 1774200000],
  ])(
    "hub check-any-flight: %s canary normalizes to a firm-yes rung",
    async (flightNumber, airport, departureTime) => {
      const date =
        airportLocalDate(airport, departureTime) ??
        new Date(departureTime * 1000).toISOString().slice(0, 10);
      const body = await jsonOf(
        app,
        `/api/check-any-flight?flight_number=${flightNumber}&date=${date}`,
        HUB_HOST
      );
      const claim = extLib.normalizeClaim(body);
      expect(["verified", "installed"]).toContain(claim.status);
      expect(typeof claim.airline).toBe("string");
      expect(extLib.shouldBadge(claim)).toBe(true);
    }
  );

  // Carriers with no flight-history model answer from the registry instead. A
  // single-subfleet answer carries a probability the ladder can read; a
  // per-type split carries none, and must stay off the badge rather than blend
  // "always yes" types with "never" ones.
  test("hub registry answers: a probability badges, its absence abstains", async () => {
    for (const fn of ["AS850", "AS2402", "HA50"]) {
      const body = await jsonOf(
        app,
        `/api/check-any-flight?flight_number=${fn}&date=2024-06-01`,
        HUB_HOST
      );
      const claim = extLib.normalizeClaim(body);
      if (body.probability === undefined) {
        expect(claim.status, fn).toBe("unknown");
        expect(extLib.shouldBadge(claim), fn).toBe(false);
        continue;
      }
      expect(claim.status, fn).toBe("predicted");
      expect(claim.probability, fn).toBeGreaterThanOrEqual(0);
      expect(claim.probability, fn).toBeLessThanOrEqual(1);
      // "type" is not a history grade and must never be dressed up as one.
      expect(claim.predictionConfidence, fn).toBeNull();
    }
  });

  test("hub check-any-flight: untracked carrier settles as unknown (no badge)", async () => {
    for (const fn of ["DL123", "EK123"]) {
      const body = await jsonOf(
        app,
        `/api/check-any-flight?flight_number=${fn}&date=2026-06-01`,
        HUB_HOST
      );
      const claim = extLib.normalizeClaim(body);
      expect(claim.status).toBe("unknown");
      expect(extLib.shouldBadge(claim)).toBe(false);
    }
  });

  test("every normalized status stays inside the ladder vocabulary", async () => {
    const bodies = await Promise.all([
      jsonOf(app, "/api/check-flight?flight_number=UA1&date=2024-06-01", UA_HOST),
      jsonOf(app, "/api/check-any-flight?flight_number=HA50&date=2024-06-01", HUB_HOST),
      jsonOf(app, "/api/check-any-flight?flight_number=AS2402&date=2024-06-01", HUB_HOST),
    ]);
    for (const body of bodies) {
      expect(CLAIM_STATUSES).toContain(extLib.normalizeClaim(body).status);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// v2.0.1: mixed carriers, pass scheduling, client tag, release guardrails
// ─────────────────────────────────────────────────────────────────────────────

describe("mixed-carrier itineraries fail closed", () => {
  const tim = (itinerary: string) => `https://travelimpactmodel.org/lookup/flight?${itinerary}`;

  test("an untracked leg is counted, so the card can refuse to badge", () => {
    const card = extLib.timCardSegments([
      tim("itinerary=SFO-SEA-AS-3490-20260920,SEA-ORD-AS-1478-20260920,ORD-MSN-AA-4217-20260920"),
    ]);
    expect(card.parsed).toBe(true);
    expect(card.segments).toHaveLength(2);
    expect(card.untrackedLegs).toBe(1);
  });

  test("an all-tracked itinerary reports zero untracked legs", () => {
    const card = extLib.timCardSegments([
      tim("itinerary=SFO,DEN,UA,500,20260601,DEN,EWR,UA,1500,20260601"),
    ]);
    expect(card.untrackedLegs).toBe(0);
    expect(card.segments).toHaveLength(2);
  });

  // An airline's code may start with a digit (IndiGo 6E, Cape Air 9K, Silver
  // 3M). The pattern wanted a letter first, so such a leg was not seen at
  // all and its card counted as the other flight alone.
  test("a leg on an airline whose code starts with a digit is seen, and counted", () => {
    for (const code of ["6E", "9K", "3M", "5J", "7C"]) {
      for (const sep of [",", "-"]) {
        const leg = ["BOS", "ACK", code, "12", "20260601"].join(sep);
        const [seg] = extLib.parseTimSegments(tim(`itinerary=${leg}`));
        expect(seg).toMatchObject({ carrier: code, flightNumber: `${code}12`, origin: "BOS" });
        const ours = ["ORD", "BOS", "UA", "544", "20260601"].join(sep);
        const card = extLib.timCardSegments([tim(`itinerary=${ours},${leg}`)]);
        expect(card.segments.map((s: { flightNumber: string }) => s.flightNumber)).toEqual([
          "UA544",
        ]);
        expect(card.untrackedLegs).toBe(1);
      }
    }
    // Two digits are no airline code, and a date is not read as a flight.
    expect(extLib.parseTimSegments(tim("itinerary=BOS-ACK-12-34-20260601"))).toEqual([]);
    expect(
      extLib.parseTimSegments(tim("itinerary=ORD-BOS-UA-544-20260601,BOS-ACK-9K-12-20260601"))
    ).toHaveLength(2);
  });

  test("a foreign leg repeated across TIM URLs is counted once", () => {
    const url = tim("itinerary=SFO,ORD,UA,1,20260601,ORD,FRA,LH,431,20260601");
    const card = extLib.timCardSegments([url, url, tim("itinerary=ORD,FRA,LH,431,20260601")]);
    expect(card.untrackedLegs).toBe(1);
  });

  test("the claim a dropped leg stands in for never badges", () => {
    const verified = { ...extLib.unknownClaim(), status: "verified" };
    expect(
      extLib.shouldBadge(extLib.combineClaims([verified, verified, extLib.unknownClaim()]))
    ).toBe(false);
  });
});

describe("claim lookup and pass scheduling", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  type Runner = {
    trigger: () => Promise<void>;
    isRunning: () => boolean;
    requestRerun: () => void;
  };

  function manualRunner(pass: () => Promise<unknown>) {
    const queued: Array<() => Promise<void>> = [];
    const runner: Runner = extLib.createPassRunner(pass, {
      schedule: (fn: () => Promise<void>) => queued.push(fn),
    });
    const drain = async () => {
      while (queued.length) await (queued.shift() as () => Promise<void>)();
    };
    return { runner, drain };
  }

  test("two cards with the same flight in one pooled pass send one message", async () => {
    const sent: unknown[] = [];
    const lookup = extLib.createClaimLookup(async (message: unknown) => {
      sent.push(message);
      await tick();
      return { success: true, data: { hasStarlink: true, confidence: "verified", flights: [] } };
    });
    const results: string[] = [];
    await extLib.runPool(["card-a", "card-b"], 3, async () => {
      const outcome = await lookup.get("UA123", "2026-06-01");
      results.push(outcome.claim.status);
    });
    expect(sent).toHaveLength(1);
    expect(results).toHaveLength(2);
    expect(new Set(results).size).toBe(1);
    expect(lookup.isKnown(extLib.claimKey("UA123", "2026-06-01"))).toBe(true);
  });

  test("a send that throws synchronously is retryable and does not wedge the key", async () => {
    let calls = 0;
    let now = 0;
    const lookup = extLib.createClaimLookup(
      () => {
        calls++;
        throw new Error("Extension context invalidated");
      },
      () => now
    );
    const first = await lookup.get("UA1", "2026-06-01");
    expect(first.retryable).toBe(true);
    now += extLib.CACHE_TTL.error + 1;
    expect(lookup.isKnown(extLib.claimKey("UA1", "2026-06-01"))).toBe(false);
    await lookup.get("UA1", "2026-06-01");
    expect(calls).toBe(2);
  });

  test("the pool starts items in order and caps concurrency", async () => {
    const started: number[] = [];
    let inFlight = 0;
    let peak = 0;
    await extLib.runPool([0, 1, 2, 3, 4, 5, 6], 3, async (i: number) => {
      started.push(i);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight--;
    });
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(peak).toBeLessThanOrEqual(3);
  });

  test("a trigger that lands mid-pass runs a second pass instead of being dropped", async () => {
    let passes = 0;
    let release: () => void = () => {};
    const { runner, drain } = manualRunner(async () => {
      passes++;
      if (passes === 1) {
        await new Promise<void>((r) => {
          release = r;
        });
      }
      return { newCards: 1 };
    });
    const first = runner.trigger();
    expect(runner.isRunning()).toBe(true);
    await runner.trigger();
    release();
    await first;
    await drain();
    expect(passes).toBe(2);
  });

  test("a trigger with no overlap runs exactly once", async () => {
    let passes = 0;
    const { runner, drain } = manualRunner(async () => {
      passes++;
      return { newCards: 1 };
    });
    await runner.trigger();
    await drain();
    expect(passes).toBe(1);
  });

  test("reruns are capped while every pass keeps finding cards", async () => {
    let passes = 0;
    let runner: Runner | null = null;
    const made = manualRunner(async () => {
      passes++;
      runner?.requestRerun();
      return { newCards: 1 };
    });
    runner = made.runner;
    await runner.trigger();
    await made.drain();
    expect(passes).toBe(6);
  });
});

describe("extension client tag", () => {
  test("endpointFor appends client=ext-<version> without disturbing the lookup params", () => {
    for (const fn of ["UA123", "HA50", "AS2402"]) {
      const url = new URL(extLib.endpointFor(fn, "2026-06-01", "2.0.1"));
      expect(url.searchParams.get("client")).toBe("ext-2.0.1");
      expect(url.searchParams.get("flight_number")).toBe(fn);
      expect(url.searchParams.get("date")).toBe("2026-06-01");
    }
    expect(extLib.endpointFor("UA123", "2026-06-01")).not.toContain("client=");
  });
});

describe("extension release guardrails", () => {
  const manifest = require("../chrome-extension/manifest.json");

  // Any new permission disables the extension for every installed user until
  // they re-approve it.
  test("the manifest asks for no permission beyond the v1 host", () => {
    expect(manifest.host_permissions).toEqual(["https://unitedstarlinktracker.com/*"]);
    expect(manifest.permissions).toBeUndefined();
    expect(manifest.optional_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toBeUndefined();
    expect(manifest.version).toMatch(/^\d{1,2}\.\d{1,3}\.\d{1,3}$/);
  });

  test("2.1 names Qatar within the store's description limit", () => {
    expect(manifest.description.length).toBeLessThanOrEqual(132);
    expect(manifest.description).toContain("Qatar");
  });

  // Google Flights is a single-page app: starting on /travel/flights (the
  // home page, or a ?q= link from Search) and searching never loads a new
  // document, so a match that requires "/travel/flights/" never injected the
  // content script for that whole session. The matches stay on the one host
  // 1.2.0 already scripted; Chrome's permission prompt is per host, not path.
  test("content scripts match Flights' home and search URLs on the 1.2.0 host only", () => {
    const matches: string[] = manifest.content_scripts.flatMap(
      (cs: { matches: string[] }) => cs.matches
    );
    expect(matches).toEqual([
      "https://www.google.com/flights/*",
      "https://www.google.com/travel/flights*",
    ]);
    for (const m of matches) expect(new URL(m.replace("*", "")).host).toBe("www.google.com");
    const glob = (pattern: string) =>
      new RegExp(`^${pattern.replace(/[.?]/g, "\\$&").replace(/\*/g, ".*")}$`);
    const covered = (url: string) => matches.some((m) => glob(m).test(url));
    for (const url of [
      "https://www.google.com/travel/flights",
      "https://www.google.com/travel/flights?hl=en",
      "https://www.google.com/travel/flights?q=Flights%20to%20EWR%20from%20SFO",
      "https://www.google.com/travel/flights/search?tfs=CBwQAhoe",
      "https://www.google.com/travel/flights/booking?tfs=CBwQAhoe",
    ]) {
      expect(covered(url)).toBe(true);
    }
    expect(covered("https://www.google.com/search?q=flights")).toBe(false);
  });

  test("the package ships the runtime files and no docs", async () => {
    const { runtimeFiles } = await import("../scripts/package-extension");
    const files = runtimeFiles(manifest);
    for (const f of ["manifest.json", "background.js", "content.js", "lib.js", "styles.css"]) {
      expect(files).toContain(f);
    }
    expect(files.some((f: string) => f.endsWith(".md"))).toBe(false);
  });

  test("the store-version check reads the listing's version cell", async () => {
    const { parseListingVersion } = await import("../scripts/check-cws-version");
    expect(parseListingVersion('<div>Version</div><div class="nBZElf">1.2.0</div>')).toBe("1.2.0");
    expect(parseListingVersion("<html>no version here</html>")).toBeNull();
  });

  test("2.5.0 adds Virgin Atlantic and SAS, answered for the aircraft type a card states", () => {
    expect(manifest.version).toBe("2.5.0");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// v2.1: every TIM leg is its own lookup
// ─────────────────────────────────────────────────────────────────────────────

describe("leg-scoped lookups", () => {
  const tim = (itinerary: string) => `https://travelimpactmodel.org/lookup/flight?${itinerary}`;
  const legsOf = (segments: { origin?: string; destination?: string }[]) =>
    segments.map((s) => `${s.origin}-${s.destination}`);

  test("a through flight keeps both legs of one number", () => {
    const segments = extLib.parseTimSegments(
      tim("itinerary=ORD-DEN-UA-1217-20261006,DEN-DRO-UA-1217-20261006")
    );
    expect(segments).toHaveLength(2);
    expect(segments.map((s: { origin: string }) => s.origin)).toEqual(["ORD", "DEN"]);
  });

  test("card segments carry airports, keep same-number legs, collapse repeats", () => {
    const url = tim("itinerary=ORD,DEN,UA,1217,20261006,DEN,DRO,UA,1217,20261006");
    const card = extLib.timCardSegments([url, url, url]);
    expect(legsOf(card.segments)).toEqual(["ORD-DEN", "DEN-DRO"]);
    expect(card.segments[1]).toEqual({
      flightNumber: "UA1217",
      date: "2026-10-06",
      origin: "DEN",
      destination: "DRO",
    });
    const foreign = extLib.timCardSegments([
      tim("itinerary=SFO,ORD,UA,1,20260601,ORD,FRA,LH,431,20260601"),
      tim("itinerary=ORD,FRA,LH,431,20260601"),
    ]);
    expect(foreign.untrackedLegs).toBe(1);
  });

  test("legOf sends only IATA-shaped, distinct airports", () => {
    expect(extLib.legOf({ origin: "DEN", destination: "DRO" })).toEqual({
      origin: "DEN",
      destination: "DRO",
    });
    expect(extLib.legOf({ origin: "DEN", destination: "de" })).toEqual({ origin: "DEN" });
    expect(extLib.legOf({ origin: "XXX", destination: "XXX" })).toBeUndefined();
    expect(extLib.legOf({ origin: "De", destination: "DRO" })).toBeUndefined();
    expect(extLib.legOf({ flightNumber: "UA1", date: null })).toBeUndefined();
    expect(extLib.legOf(undefined)).toBeUndefined();
  });

  test("claimKey: unscoped keeps its old key, legs get distinct keys", () => {
    expect(extLib.claimKey("UA1217", "2026-10-06")).toBe("UA1217-2026-10-06");
    const a = extLib.claimKey("UA1217", "2026-10-06", { origin: "ORD", destination: "DEN" });
    const b = extLib.claimKey("UA1217", "2026-10-06", { origin: "DEN", destination: "DRO" });
    expect(a).not.toBe(b);
    expect(extLib.claimKey("UA1217", "2026-10-06", { origin: "DEN" })).not.toBe(b);
  });

  test("endpointFor: no leg is the pre-2.1 URL; a leg rides before client", () => {
    expect(extLib.endpointFor("UA123", "2026-06-01", "2.1.0")).toBe(
      "https://unitedstarlinktracker.com/api/check-flight?flight_number=UA123&date=2026-06-01&client=ext-2.1.0"
    );
    expect(extLib.endpointFor("UA123", "2026-06-01")).toBe(
      "https://unitedstarlinktracker.com/api/check-flight?flight_number=UA123&date=2026-06-01"
    );
    const scoped = extLib.endpointFor("UA1217", "2026-10-06", "2.1.0", {
      origin: "DEN",
      destination: "DRO",
    });
    const url = new URL(scoped);
    expect(url.searchParams.get("origin")).toBe("DEN");
    expect(url.searchParams.get("destination")).toBe("DRO");
    expect([...url.searchParams.keys()].at(-1)).toBe("client");
    for (const bad of [{ origin: "den" }, { origin: "D3N", destination: "DRO" }, {}, null]) {
      expect(extLib.endpointFor("UA1217", "2026-10-06", "2.1.0", bad)).not.toContain("origin=");
    }
    const hub = new URL(extLib.endpointFor("AS2402", "2026-10-06", "2.1.0", { origin: "SEA" }));
    expect(hub.hostname).toBe(HUB_HOST);
    expect(hub.searchParams.get("origin")).toBe("SEA");
    expect(hub.searchParams.has("destination")).toBe(false);
  });

  test("createClaimLookup: one send per leg, one for a repeated leg", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const lookup = extLib.createClaimLookup(async (message: Record<string, unknown>) => {
      sent.push(message);
      return { success: true, data: { hasStarlink: true, confidence: "verified", flights: [] } };
    });
    const ordDen = { origin: "ORD", destination: "DEN" };
    const denDro = { origin: "DEN", destination: "DRO" };
    await Promise.all([
      lookup.get("UA1217", "2026-10-06", ordDen),
      lookup.get("UA1217", "2026-10-06", denDro),
      lookup.get("UA1217", "2026-10-06", denDro),
    ]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ flightNumber: "UA1217", origin: "DEN", destination: "DRO" });
    await lookup.get("UA9", "2026-10-06");
    expect(sent[2]).toEqual({ action: "checkFlight", flightNumber: "UA9", date: "2026-10-06" });
  });

  test("normalizeClaim grades identically with a leg echo and carries it", () => {
    const predicted = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.9, confidence: "high", n_observations: 40 },
      flights: [],
    };
    const leg = { origin: "DEN", destination: "DRO", match: "exact", otherLegs: [] };
    const plain = extLib.normalizeClaim(predicted);
    const scoped = extLib.normalizeClaim({ ...predicted, leg });
    const { leg: echoed, ...rest } = scoped;
    expect(rest).toEqual(plain);
    expect(extLib.shouldBadge(plain)).toBe(true);
    expect(extLib.shouldBadge(scoped)).toBe(true);
    expect(echoed).toEqual({ origin: "DEN", destination: "DRO" });
    const unscoped = extLib.normalizeClaim({
      ...predicted,
      leg: { ...leg, match: "unscoped", reason: "invalid_airport" },
    });
    expect("leg" in unscoped).toBe(false);
  });

  // The server answered for the flight number, not this leg: a tooltip naming
  // the leg would assert leg-specific odds the response disclaimed.
  test("only an exact leg match is echoed; the grade is unchanged either way", () => {
    const predicted = {
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.9, confidence: "high", n_observations: 40 },
      flights: [],
    };
    const plain = extLib.normalizeClaim(predicted);
    for (const match of ["origin", "unmatched", "no_data"]) {
      const claim = extLib.normalizeClaim({
        ...predicted,
        leg: { origin: "DEN", destination: "DRO", match, otherLegs: [] },
      });
      expect("leg" in claim).toBe(false);
      expect(claim).toEqual(plain);
    }
  });

  test("the tooltip names the leg that set a multi-leg badge", () => {
    const strong = {
      ...extLib.normalizeClaim({ hasStarlink: true, confidence: "verified", flights: [] }),
      flightNumber: "UA318",
      leg: { origin: "ORD", destination: "DEN" },
    };
    const weak = {
      ...extLib.normalizeClaim({ hasStarlink: true, confidence: "likely", flights: [] }),
      flightNumber: "UA1217",
      leg: { origin: "DEN", destination: "DRO" },
    };
    const combined = extLib.combineClaims([strong, weak]);
    expect(extLib.cardBadgeTitle(combined, [strong, weak])).toStartWith("UA1217 DEN→DRO: ");
    expect(extLib.cardBadgeTitle(strong, [strong])).toBe(extLib.badgeTitle(strong));
    // Legs that agree name none: no single leg set the badge.
    const twin = { ...strong, flightNumber: "UA1217", leg: { origin: "DEN", destination: "DRO" } };
    const agreed = extLib.combineClaims([strong, twin]);
    expect(extLib.cardBadgeTitle(agreed, [strong, twin])).toBe(extLib.badgeTitle(agreed));
    // No exact leg echo: name the flight that set the badge, not a route.
    const { leg: _leg, ...weakNoLeg } = weak;
    const unlegged = extLib.combineClaims([strong, weakNoLeg]);
    expect(extLib.cardBadgeTitle(unlegged, [strong, weakNoLeg])).toBe(
      `UA1217: ${extLib.badgeTitle(unlegged)}`
    );
  });

  test("settled cards: a stripped badge is restored, a reused card is redone", () => {
    const badged = { signature: "SFO-EWR-UA-1-20261005", badged: true };
    const bare = { signature: "SFO-EWR-UA-2-20261005", badged: false };
    expect(extLib.settledCardAction(undefined, "x", false)).toBe("process");
    expect(extLib.settledCardAction(badged, badged.signature, true)).toBe("skip");
    expect(extLib.settledCardAction(badged, badged.signature, false)).toBe("restore");
    expect(extLib.settledCardAction(bare, bare.signature, false)).toBe("skip");
    expect(extLib.settledCardAction(badged, bare.signature, true)).toBe("process");
    expect(extLib.settledCardAction(bare, badged.signature, false)).toBe("process");
  });

  test("a scoped UA response normalizes inside the ladder", async () => {
    const app = createApp(openSnapshot());
    const body = await jsonOf(
      app,
      "/api/check-flight?flight_number=UA1234&date=2024-01-15&origin=SFO&destination=EWR",
      UA_HOST
    );
    expect(body.leg.origin).toBe("SFO");
    expect(CLAIM_STATUSES).toContain(extLib.normalizeClaim(body).status);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// v2.3: type-share tooltips and the "maybe" tier, on the hub's answers as they
// are today and as the open Qatar changes will make them
// ─────────────────────────────────────────────────────────────────────────────

describe("type-share odds and the Starlink-only tiers", () => {
  const SWAP_WORDING = "has flown other aircraft";
  const ASSIGN_WORDING = "~2 days before departure";

  const qatarLeg = (type: string) => [
    { tail_number: null, aircraft_type: type, starlink: "yes", departure_airport: "DOH" },
  ];

  // The hub's answer for a scheduled 777-300ER today: a yes by type.
  const scheduleYes = {
    hasStarlink: true,
    airline: "Qatar Airways",
    confidence: "type",
    basis: "schedule",
    reason: "Scheduled Boeing 777-300ER DOH→LHR.",
    flights: qatarLeg("Boeing 777-300ER"),
  };
  // The same flight once some aircraft of the type are held back: no yes, the
  // type's fitted share as `probability`, still `confidence: "type"`.
  const scheduleShare = (probability: number, type: string) => ({
    hasStarlink: null,
    airline: "Qatar Airways",
    probability,
    confidence: "type",
    basis: "schedule",
    reason: `Scheduled ${type} DOH→LHR.`,
    flights: qatarLeg(type),
  });
  const history = (probability: number, confidence: string, basis = "history") => ({
    hasStarlink: null,
    airline: "Qatar Airways",
    probability,
    confidence,
    basis,
    n_recent_observations: 35,
    n_flown: 28,
    n_scheduled: 7,
    window_days: 60,
    type_mix: [],
    season_shift: confidence === "low",
    reason: "x",
    flights: basis === "schedule" ? qatarLeg("Boeing 777-300ER") : [],
  });
  // Alaska, any date with no aircraft on file: the subfleet's equipped share.
  const alaskaShare = {
    hasStarlink: null,
    airline: "Alaska Airlines",
    confidence: "type",
    probability: 0.994,
    reason: "~99% Starlink probability",
    flights: [],
  };

  test("a scheduled type's fitted share says what the number is, not a swap history", () => {
    for (const [p, type, pct] of [
      [0.8421052631578947, "Boeing 777-300ER", "84%"],
      [0.9375, "Boeing 787-8", "93%"],
    ] as const) {
      const claim = extLib.normalizeClaim(scheduleShare(p, type));
      expect(claim.status).toBe("predicted");
      expect(claim.typeShare).toBe(true);
      expect(claim.predictionConfidence).toBeNull();
      expect(extLib.shouldBadge(claim)).toBe(true);
      expect(extLib.badgeLabel(claim)).toBe(`Starlink ~${pct}`);
      const title = extLib.badgeTitle(claim);
      expect(title).toBe(
        `Scheduled aircraft type (${type}): about ${pct} of that type in the Qatar Airways fleet counts as fitted with Starlink. Qatar Airways doesn't say which aircraft flies, and a swap can change the type.`
      );
      expect(title).not.toContain(SWAP_WORDING);
      expect(title).not.toContain("verified");
    }
  });

  test("answers that are not a type share keep their wording", () => {
    const yes = extLib.normalizeClaim(scheduleYes);
    expect(yes.status).toBe("installed");
    expect(yes.typeShare).toBeUndefined();
    expect(extLib.badgeTitle(yes)).toContain("Scheduled aircraft (Boeing 777-300ER) is a type");

    // Swap risk: graded, on the schedule basis. This one has flown other aircraft.
    const swap = extLib.normalizeClaim(history(0.84, "high", "schedule"));
    expect(swap.typeShare).toBeUndefined();
    expect(extLib.badgeTitle(swap)).toContain(SWAP_WORDING);

    const far = extLib.normalizeClaim(history(0.928, "medium"));
    expect(far.typeShare).toBeUndefined();
    expect(extLib.badgeTitle(far)).toContain("35 recent and scheduled operating days");

    // United's frozen shape carries its grade inside `prediction`.
    const ua = extLib.normalizeClaim({
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability: 0.9, confidence: "high", n_observations: 8 },
      flights: [],
    });
    expect(ua.status).toBe("predicted");
    expect(ua.typeShare).toBeUndefined();
    expect(extLib.badgeTitle(ua)).toContain(ASSIGN_WORDING);
  });

  test("an Alaska share never speaks of the two-day assignment, at any distance", () => {
    const claim = extLib.normalizeClaim(alaskaShare);
    expect(claim.status).toBe("predicted");
    expect(claim.typeShare).toBe(true);
    expect(extLib.shouldBadge(claim)).toBe(true);
    const title = extLib.badgeTitle(claim);
    expect(title).toBe(
      "Over 99% of the Alaska Airlines aircraft that fly flights like this one have Starlink. The tracker has no specific aircraft on file for this flight."
    );
    expect(extLib.badgeLabel(claim)).toBe("Starlink ~99%");
    expect(title).not.toContain(ASSIGN_WORDING);
    // A whole subfleet is sent as 1, and is the one share that reads 100.
    const all = extLib.normalizeClaim({ ...alaskaShare, probability: 1 });
    expect(extLib.badgeLabel(all)).toBe("Starlink ~100%");
    expect(extLib.badgeTitle(all)).toStartWith("All of the Alaska Airlines aircraft");
    // No airline name on the payload still reads as a sentence.
    const { airline: _airline, ...anonymous } = alaskaShare;
    expect(extLib.badgeTitle(extLib.normalizeClaim(anonymous))).toContain(
      "of the airline's aircraft that fly"
    );
  });

  test("a type share that is the weakest leg keeps its wording on the card", () => {
    const share = { ...extLib.normalizeClaim(alaskaShare), flightNumber: "AS801" };
    const verified = {
      ...extLib.normalizeClaim({ hasStarlink: true, confidence: "verified", flights: [] }),
      flightNumber: "AS2100",
    };
    const combined = extLib.combineClaims([verified, share]);
    expect(combined.typeShare).toBe(true);
    const title = extLib.cardBadgeTitle(combined, [verified, share]);
    expect(title).toStartWith("AS801: Over 99% of the Alaska Airlines aircraft");
    expect(title).not.toContain(ASSIGN_WORDING);
  });

  test("next-season odds graded low: no badge, and not dimmed like a no", () => {
    // QR7 on a date in the next schedule season: "medium" today, "low" once
    // next-season dates are graded down. The number is the same either way.
    const today = extLib.normalizeClaim(history(0.928, "medium"));
    expect(extLib.shouldBadge(today)).toBe(true);
    expect(extLib.filterTier(today)).toBe("starlink");

    const graded = extLib.normalizeClaim(history(0.928, "low"));
    expect(extLib.shouldBadge(graded)).toBe(false);
    expect(extLib.filterTier(graded)).toBe("maybe");

    const a380 = extLib.normalizeClaim({ ...scheduleYes, hasStarlink: false });
    expect(extLib.filterTier(a380)).toBe("no");
    expect(extLib.filterTier(extLib.normalizeClaim(history(0, "high")))).toBe("no");
    // Two seasons out the hub sends no number: unknown, never dimmed.
    const { probability: _p, ...tooFar } = history(0, "none");
    expect(extLib.filterTier(extLib.normalizeClaim(tooFar))).toBeNull();
  });

  test("a far-out 777-300ER under the bar is a maybe, not a no", () => {
    const claim = extLib.normalizeClaim(history(0.7417460899984867, "high"));
    expect(extLib.shouldBadge(claim)).toBe(false);
    expect(extLib.filterTier(claim)).toBe("maybe");
  });

  test("an itinerary is filtered by its weakest leg", () => {
    const verified = extLib.normalizeClaim({ hasStarlink: true, confidence: "verified" });
    const maybe = extLib.normalizeClaim(history(0.928, "low"));
    const no = extLib.normalizeClaim({ hasStarlink: false, confidence: "verified" });
    expect(extLib.filterTier(extLib.combineClaims([verified, maybe]))).toBe("maybe");
    expect(extLib.filterTier(extLib.combineClaims([verified, maybe, no]))).toBe("no");
    expect(extLib.filterTier(extLib.combineClaims([verified, extLib.unknownClaim()]))).toBeNull();
  });

  test("the content script and stylesheet carry both dim tiers", async () => {
    const dir = `${import.meta.dir}/../chrome-extension`;
    const [content, css] = await Promise.all([
      Bun.file(`${dir}/content.js`).text(),
      Bun.file(`${dir}/styles.css`).text(),
    ]);
    for (const cls of ["starlink-only-dim", "starlink-only-maybe"]) {
      expect(content).toContain(`"${cls}"`);
      expect(css).toContain(`.${cls} {`);
    }
    expect(content).toContain("lib.filterTier(");
    expect(content).not.toContain("shouldDim");
  });

  describe("against the hub handler", () => {
    let app: ReturnType<typeof createApp>;

    beforeAll(() => {
      app = createApp(openSnapshot());
    });

    // Tomorrow and three weeks out get the same registry answer whenever no
    // aircraft is on file, so the tooltip must be true for both.
    test("Alaska registry odds read the same one day out and three weeks out", async () => {
      const today = extLib.localTodayIso();
      for (const fn of ["AS850", "AS2402"]) {
        const titles: string[] = [];
        for (const offset of [1, 21]) {
          const body = await jsonOf(
            app,
            `/api/check-any-flight?flight_number=${fn}&date=${addDaysISO(today, offset)}`,
            HUB_HOST
          );
          const claim = extLib.normalizeClaim(body);
          if (claim.status !== "predicted") continue;
          expect(body.confidence, fn).toBe("type");
          expect(claim.typeShare, fn).toBe(true);
          const title = extLib.badgeTitle(claim);
          expect(title, fn).toContain("aircraft that fly flights like this one");
          expect(title, fn).not.toContain(ASSIGN_WORDING);
          titles.push(title);
        }
        expect(new Set(titles).size, fn).toBeLessThanOrEqual(1);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// One number on the badge and on the site
// ─────────────────────────────────────────────────────────────────────────────

describe("the badge prints the whole percentage the site prints", () => {
  // Thirds, sixteenths and nineteenths are real fleet shares (15 of 16 787-8s,
  // 16 of 19 777-300ERs); the hundredths include 0.29 and 0.57, where
  // p * 100 lands just under the whole number in floating point.
  const SHARES = [
    ...Array.from({ length: 101 }, (_, i) => i / 100),
    ...Array.from({ length: 17 }, (_, i) => i / 16),
    ...Array.from({ length: 20 }, (_, i) => i / 19),
    1 / 3,
    2 / 3,
    0.8421052631578947,
    0.9375,
    0.985,
    0.9899,
    0.99,
    0.9901,
    0.994,
    0.995,
    0.9999,
    0.999999,
  ];
  const digits = (text: string) => Number(/(\d+)%/.exec(text)?.[1]);

  // The server's own sentence for a Qatar history answer, which is where its
  // round-down rule is printed.
  const serverQatarPct = (probability: number) => {
    const verdict: Extract<QatarVerdict, { kind: "qatar_history" }> = {
      kind: "qatar_history",
      window: { from: 0, to: 0 } as never,
      normalized: "QR7",
      daysOut: 30,
      basis: "history",
      nDays: 20,
      nFlown: 20,
      nScheduled: 0,
      yesDays: 19,
      rollingDays: 0,
      noDays: 1,
      unknownDays: 0,
      probability,
      grade: "high",
      mix: [],
      season: { query: null, used: "W26", shifted: false, tooFar: false },
      mostlyRolling: false,
    };
    const stated = /\(at least (\d+)%\)/.exec(qatarHistoryReason(verdict));
    // The server leaves the number out when it rounds down to 0.
    return stated ? Number(stated[1]) : 0;
  };

  const qatar = (probability: number, extra: Record<string, unknown>) =>
    extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Qatar Airways",
      probability,
      flights: [{ aircraft_type: "Boeing 787-8" }],
      ...extra,
    });
  const alaska = (probability: number) =>
    extLib.normalizeClaim({
      hasStarlink: null,
      airline: "Alaska Airlines",
      confidence: "type",
      probability,
      flights: [],
    });
  const united = (probability: number) =>
    extLib.normalizeClaim({
      hasStarlink: null,
      confidence: "predicted",
      prediction: { probability, confidence: "high", n_observations: 8 },
      flights: [],
    });

  test("Qatar answers round down, as the server's sentence does", () => {
    for (const p of SHARES.filter((s) => s < 1)) {
      const want = serverQatarPct(p);
      const share = qatar(p, { confidence: "type", basis: "schedule" });
      const swap = qatar(p, { confidence: "high", basis: "schedule" });
      const history = qatar(p, { confidence: "high", basis: "history" });
      expect(share.typeShare).toBe(true);
      for (const claim of [share, swap, history]) {
        expect(digits(extLib.badgeLabel(claim))).toBe(want);
        expect(digits(extLib.badgeTitle(claim))).toBe(want);
      }
    }
    expect(extLib.badgeLabel(qatar(0.9375, { confidence: "type", basis: "schedule" }))).toBe(
      "Starlink ~93%"
    );
  });

  test("an Alaska share reads the number the site's pages print for it", () => {
    for (const p of SHARES.filter((s) => s > 0)) {
      const claim = alaska(p);
      expect(claim.typeShare).toBe(true);
      // A share: the fleet page's percent for the same counts, rounded down.
      const site = digits(shareLabel(p));
      expect(digits(extLib.badgeLabel(claim))).toBe(site);
      const title = extLib.badgeTitle(claim);
      if (p >= 1) expect(title).toStartWith("All of the Alaska Airlines aircraft");
      else {
        expect(title.toLowerCase()).toStartWith(
          `${sharePhrase(p)} of the alaska airlines aircraft`
        );
      }
    }
  });

  test("United's history odds keep the site's nearest-whole rounding, short of 100", () => {
    for (const p of SHARES.filter((s) => s > 0 && s < 1)) {
      expect(digits(extLib.badgeLabel(united(p)))).toBe(digits(probLabel(p)));
    }
    // Odds are never a certainty, even when the model says 1.
    expect(extLib.badgeLabel(united(1))).toBe("Starlink ~99%");
  });

  test("100 is read only for a whole subfleet", () => {
    for (const p of [0.995, 0.9999, 0.999999]) {
      expect(extLib.badgeLabel(alaska(p))).toBe("Starlink ~99%");
      expect(extLib.badgeTitle(alaska(p))).toStartWith("Over 99% of");
      const q = qatar(p, { confidence: "type", basis: "schedule" });
      expect(extLib.badgeLabel(q)).toBe("Starlink ~99%");
      expect(extLib.badgeTitle(q)).toContain("about 99% of that type");
    }
    expect(extLib.badgeLabel(alaska(1))).toBe("Starlink ~100%");
    expect(extLib.badgeLabel(alaska(1.5))).toBe("Starlink ~100%");
    expect(extLib.badgeLabel(qatar(1, { confidence: "type", basis: "schedule" }))).toBe(
      "Starlink ~100%"
    );
    // No share, no percentage: nothing to print and nothing to badge.
    for (const probability of [undefined, null, Number.NaN, "0.9"]) {
      const claim = extLib.normalizeClaim({
        hasStarlink: null,
        airline: "Alaska Airlines",
        confidence: "type",
        probability,
        flights: [],
      });
      expect(claim.status).toBe("unknown");
      expect(extLib.shouldBadge(claim)).toBe(false);
    }
    expect(extLib.shouldBadge(alaska(0))).toBe(false);
  });
});
