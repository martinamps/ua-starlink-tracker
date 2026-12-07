/**
 * The flight score line on United's flight pages: the stored hourly score in
 * the five-day report's words, beside a yes or no only, and gone when there is
 * no row to quote, the row is stale, its window ended over two days ago, or
 * either side has too few checks. The methodology page carries the passage
 * the line links to.
 */

import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import {
  FLIGHT_SCORE_MAX_AGE_SEC,
  FLIGHT_SCORE_MIN_CHECKS,
  flightScoreFigures,
  flightScoreText,
} from "../src/components/check-flight/flight-score";
import { pctTenths } from "../src/components/ui/format";
import { type StoredPrecisionScore, storePrecisionScore } from "../src/database/precision-store";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeSyntheticDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const NOW = Math.floor(Date.now() / 1000);
const T = NOW + 6 * 3600;
const FN = "UA5763";
const LINE = /<p id="flight-score-line"[^>]*>(.*?)<\/p>/s;

type Db = ReturnType<typeof makeSyntheticDb>;

function score(over: Partial<StoredPrecisionScore> = {}, yesN = 3374, noN = 1406) {
  const calls = (n: number, right: number) => ({
    n,
    right,
    swap: n - right,
    stale: 0,
    unattributed: 0,
  });
  return {
    v: 1 as const,
    computedAt: NOW - 600,
    newestCheckAt: NOW - 900,
    windowDays: 14,
    windowEnd: NOW - 900,
    plane: { yes: calls(10, 10), no: calls(10, 10), noBelief: 0 },
    flight: {
      checks: yesN + noN,
      yes: calls(yesN, yesN - 27),
      no: calls(noN, noN - 38),
      unscored: { noBelief: 0, noReading: 0, error: 0, swapNoReading: 0 },
    },
    swap: { identified: 100, swaps: 5, share: 0.05 },
    ...over,
  };
}

function verifiedTail(db: Db, tail: string) {
  addPlane(db, tail, "Starlink", { aircraft: "ERJ-175" });
  addFleet(db, tail, "confirmed", { aircraftType: "ERJ-175", verifiedWifi: "Starlink" });
}

async function html(db: Db, path: string, host = UA) {
  const res = await createApp(db).dispatch(req(path, host));
  return { status: res.status, html: (await res.text()).replace(/<!-- -->/g, "") };
}

const plain = (html: string) => readableText(html.replace(/<[^>]+>/g, ""));
const lineText = (page: string) => plain(page.match(LINE)?.[1] ?? "");

describe("the figures the page may quote", () => {
  test("a share is floored to the tenth, so the line never says more than was reached", () => {
    expect(pctTenths(3347, 3374)).toBe("99.1%");
    expect(pctTenths(1368, 1406)).toBe("97.2%");
    expect(pctTenths(992, 1000)).toBe("99.2%");
    expect(pctTenths(999, 1000)).toBe("99.9%");
    expect(pctTenths(9999, 10000)).toBe("99.9%");
    expect(pctTenths(5, 5)).toBe("100.0%");
    expect(pctTenths(0, 5)).toBe("0.0%");
  });

  test("no row, a stale row, or too few checks on either side quotes nothing", () => {
    expect(flightScoreFigures(null, NOW)).toBeNull();
    expect(
      flightScoreFigures(score({ computedAt: NOW - FLIGHT_SCORE_MAX_AGE_SEC - 1 }), NOW)
    ).toBeNull();
    expect(flightScoreFigures(score({}, FLIGHT_SCORE_MIN_CHECKS - 1), NOW)).toBeNull();
    expect(flightScoreFigures(score({}, 3374, FLIGHT_SCORE_MIN_CHECKS - 1), NOW)).toBeNull();
    expect(flightScoreFigures(score(), NOW)).not.toBeNull();
  });

  test("a fresh row over checks that ended over two days ago quotes nothing", () => {
    // The hourly job still runs, but United's site stopped answering the checker.
    expect(flightScoreFigures(score({ windowEnd: NOW - 10 * 86400 }), NOW)).toBeNull();
    expect(
      flightScoreFigures(score({ windowEnd: NOW - FLIGHT_SCORE_MAX_AGE_SEC - 1 }), NOW)
    ).toBeNull();
    expect(
      flightScoreFigures(score({ windowEnd: NOW - FLIGHT_SCORE_MAX_AGE_SEC }), NOW)
    ).not.toBeNull();
  });

  test("the words are the report's, with the stored n, share and date", () => {
    const end = Date.UTC(2026, 11, 6, 21) / 1000;
    const f = flightScoreFigures(score({ windowEnd: end }), end + 3600);
    if (!f) throw new Error("expected figures");
    expect(flightScoreText(f)).toBe(
      "Checked against United's site: of 3,374 recent checks where we expected a Starlink plane on a United flight, United showed one on 99.1%. Of 1,406 where we expected none, United showed none on 97.2%. 14 days to Dec 6, 2026."
    );
  });
});

describe("United's flight pages", () => {
  test("an assigned departure's page shows the line, linked to the methodology passage", async () => {
    const db = makeSyntheticDb();
    verifiedTail(db, "N601UX");
    addFlight(db, "N601UX", FN, "DEN", T, { arrivalAirport: "EWR", lastUpdated: NOW - 1800 });
    storePrecisionScore(db, "UA", score());
    const page = await html(db, `/check-flight/${FN}`);
    expect(page.status).toBe(200);
    const m = page.html.match(LINE);
    expect(m).not.toBeNull();
    expect(lineText(page.html)).toMatch(
      /^Checked against United's site: of 3,374 recent checks .* United showed one on 99\.1%\. Of 1,406 .* United showed none on 97\.2%\. 14 days to [A-Z][a-z]{2} \d{1,2}, \d{4}\. How we measure this$/
    );
    expect(m?.[1]).toContain('href="/methodology#flight-score"');
    db.close();
  });

  test("a dated page with a firm answer shows the line under the answer card", async () => {
    const db = makeSyntheticDb();
    verifiedTail(db, "N601UX");
    addFlight(db, "N601UX", FN, "DEN", T, { arrivalAirport: "EWR", lastUpdated: NOW - 1800 });
    storePrecisionScore(db, "UA", score());
    const page = await html(db, `/check-flight/${FN}/${airportLocalDate("DEN", T)}`);
    const card = page.html.indexOf('id="flight-answer"');
    const line = page.html.indexOf('id="flight-score-line"');
    expect(card).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(card);
    db.close();
  });

  test("with no stored score, a stale one, or one over old checks, the line is not drawn", async () => {
    for (const stored of [
      null,
      score({ computedAt: NOW - FLIGHT_SCORE_MAX_AGE_SEC - 60 }),
      score({ windowEnd: NOW - 10 * 86400 }),
    ]) {
      const db = makeSyntheticDb();
      verifiedTail(db, "N601UX");
      addFlight(db, "N601UX", FN, "DEN", T, { arrivalAirport: "EWR", lastUpdated: NOW - 1800 });
      if (stored) storePrecisionScore(db, "UA", stored);
      const page = await html(db, `/check-flight/${FN}`);
      expect(page.status).toBe(200);
      expect(page.html).not.toContain("flight-score-line");
      expect(page.html).not.toContain("Checked against United's site");
      db.close();
    }
  });

  test("odds for a date with no aircraft yet carry no line", async () => {
    const db = makeSyntheticDb();
    storePrecisionScore(db, "UA", score());
    verifiedTail(db, "N601UX");
    // History on the number, but nothing assigned for the date asked.
    addFlight(db, "N601UX", FN, "DEN", NOW - 3 * 86400, { arrivalAirport: "EWR" });
    const far = airportLocalDate("DEN", NOW + 9 * 86400);
    const page = await html(db, `/check-flight/${FN}/${far}`);
    expect(page.html).toContain('id="flight-answer"');
    expect(page.html).not.toContain("flight-score-line");
    db.close();
  });

  test("a page with no assigned departure prints no empty block under its heading", async () => {
    const db = makeSyntheticDb();
    storePrecisionScore(db, "UA", score());
    verifiedTail(db, "N601UX");
    addFlight(db, "N601UX", FN, "DEN", NOW - 3 * 86400, { arrivalAirport: "EWR" });
    const far = airportLocalDate("DEN", NOW + 9 * 86400);
    const pages = [
      await html(db, `/check-flight/${FN}/${far}`),
      await html(db, "/check-flight"),
      await html(db, "/check-flight/AS118", SITES.alaska.canonicalHost),
    ];
    for (const page of pages) {
      expect(page.status).toBe(200);
      expect(page.html).not.toMatch(/<div class="mt-3">\s*<\/div>/);
    }
    db.close();
  });
});

describe("the methodology page", () => {
  test("United's page carries the passage at #flight-score, with the line when a score is stored", async () => {
    const db = makeSyntheticDb();
    storePrecisionScore(db, "UA", score());
    const page = await html(db, "/methodology");
    expect(page.status).toBe(200);
    const section = page.html.match(/<section id="flight-score"[^>]*>(.*?)<\/section>/s)?.[1];
    expect(section).toBeDefined();
    const text = plain(section ?? "");
    expect(text).toContain("How we score our flight answers");
    expect(text).toContain("Both readings are United's site, not what passengers got on board.");
    expect(text).toContain("Checked against United's site: of 3,374 recent checks");
    db.close();
  });

  test("with no stored score the passage stands without figures", async () => {
    const db = makeSyntheticDb();
    const page = await html(db, "/methodology");
    const section = page.html.match(/<section id="flight-score"[^>]*>(.*?)<\/section>/s)?.[1];
    expect(plain(section ?? "")).toContain("How we score our flight answers");
    expect(section).not.toContain("Checked against United's site");
    db.close();
  });

  test("Alaska's page has no flight score passage", async () => {
    const db = makeSyntheticDb();
    storePrecisionScore(db, "UA", score());
    const page = await html(db, "/methodology", SITES.alaska.canonicalHost);
    expect(page.html).not.toContain('id="flight-score"');
    db.close();
  });
});
