/**
 * A no given a day ahead says that it can still change, on the types where a
 * plane with Starlink often takes its place: about half the time on the
 * 737-800. Never beside the 97.9% that compares our reading with United's at
 * one moment. These shares are worked out, not measured, and say so. The clock
 * is held, as in ahead-yes.test.ts.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AHEAD_SHARES, noAhead } from "../src/airlines/ahead-shares";
import { SITES } from "../src/airlines/registry";
import { type AnswerContext, renderFlightAnswer } from "../src/client/flight-answer";
import { storePrecisionScore } from "../src/database/precision-store";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeFreshDb, readableText, req, utc } from "./helpers";

const HOUR = 3600;
const NOW = utc(`${AHEAD_SHARES.no.to}T12:00:00Z`);
const STALE = NOW + 61 * 24 * HOUR;
const FN = "UA1621";
const TAIL = "N37548";
const B738 = "Boeing 737-824";
const B739 = "Boeing 737-924(ER)";
const MAX9 = "Boeing 737 MAX 9";
const MAX8 = "Boeing 737 MAX 8";
/** The report's sentences with no figure: too far ahead, or a type not known. */
const WORDS = "This can still change. Check again on the day you fly.";
const DATES = "(Dec 14 to Dec 25, 2026)";
/** The page's sentence for a 737-800 a day ahead. */
const HALF =
  "This can still change: of 737-800 flights planned without Starlink a day or two ahead, we estimate that about half leave with it after all.";

let db: Database;
const clock = (sec: number) => setSystemTime(new Date(sec * 1000));
beforeEach(() => {
  clock(NOW);
  db = makeFreshDb();
});
afterEach(() => {
  setSystemTime();
  db.close();
});

function score(now: number) {
  const calls = (n: number, right: number) => ({
    n,
    right,
    swap: n - right,
    stale: 0,
    unattributed: 0,
  });
  storePrecisionScore(db, "UA", {
    v: 1,
    computedAt: now - 600,
    newestCheckAt: now - 900,
    windowDays: 14,
    windowEnd: now - 900,
    plane: { yes: calls(10, 10), no: calls(10, 10), noBelief: 0 },
    flight: {
      checks: 5000,
      yes: calls(3307, 3270),
      no: calls(1322, 1294),
      unscored: { noBelief: 0, noReading: 0, error: 0, swapNoReading: 0 },
    },
    swap: { identified: 100, swaps: 5, share: 0.05 },
  });
}

/** `type`, verified with Viasat, on UA1621 from Los Angeles `hours` from `now`. */
function leg(type: string, hours: number, now = NOW, airline = "UA", fn = FN) {
  addPlane(db, TAIL, "Viasat", { aircraft: type, airline });
  addFleet(db, TAIL, "negative", { aircraftType: type, verifiedWifi: "Viasat", airline });
  const departs = now + hours * HOUR;
  addFlight(db, TAIL, fn, "LAX", departs, {
    arrivalAirport: "MCO",
    lastUpdated: now - 1800,
    airline,
  });
  return departs;
}

const plain = (html: string) =>
  readableText(
    html.replace(/<(script|style|head).*?<\/\1>/gs, "").replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
async function page(path: string, host = SITES.united.canonicalHost) {
  const res = await createApp(db).dispatch(req(path, host));
  expect(res.status).toBe(200);
  const html = (await res.text()).replace(/<!-- -->/g, "");
  return { html, text: plain(html) };
}
const dated = (departs: number) => page(`/check-flight/${FN}/${airportLocalDate("LAX", departs)}`);
const at = (type: string | null, hours: number, now = NOW) =>
  noAhead("UA", [{ aircraft_type: type, departure_time: now + hours * HOUR }], now);

describe("what is said of a no ahead", () => {
  test("the four types still being fitted get their estimate, with its dates", () => {
    const said = (words: string, plane: string, when: string, again: string) =>
      `This can still change. We estimate that ${words} flights assigned a ${plane} without Starlink ${when} leave with Starlink after all ${DATES}. Check again ${again}.`;
    const day = ["a day or two ahead", "on the day you fly"] as const;
    expect(at(MAX9, 30)?.note).toBe(said("about 1 in 4", "737 MAX 9", ...day));
    expect(at(MAX8, 30)?.note).toBe(said("about 1 in 10", "737 MAX 8", ...day));
    expect(at(B739, 30)?.note).toBe(said("about 4 in 10", "737-900", ...day));
    expect(at(B738, 30)?.note).toBe(said("about half of the", "737-800", ...day));
    const hours = ["12 to 24 hours ahead", "before you leave for the airport"] as const;
    for (const at12 of [12, 18, 23.99]) {
      expect(at(MAX9, at12)?.note).toBe(said("about 1 in 7", "737 MAX 9", ...hours));
      expect(at(MAX8, at12)?.note).toBe(said("about 1 in 15", "737 MAX 8", ...hours));
      expect(at(B739, at12)?.note).toBe(said("about 3 in 10", "737-900", ...hours));
      expect(at(B738, at12)?.note).toBe(said("about 1 in 3", "737-800", ...hours));
    }
  });

  test("the pages say the same in fewer words, without the dates", () => {
    const said = (words: string, plane: string, when: string, again: string) =>
      `This can still change: of ${plane} flights planned without Starlink ${when}, we estimate that ${words} leave with it after all. Check again ${again}.`;
    const day = ["a day or two ahead", "on the day you fly"] as const;
    expect(at(MAX9, 30)?.brief).toBe(said("about 1 in 4", "737 MAX 9", ...day));
    expect(at(B738, 30)?.brief).toBe(said("about half", "737-800", ...day));
    expect(at(B738, 18)?.brief).toBe(
      said("about 1 in 3", "737-800", "12 to 24 hours ahead", "before you leave for the airport")
    );
  });

  test("the words of a row are those of its figure", () => {
    const value = (words: string) => {
      const [, n, of] = words.match(/^about (\d+) in (\d+)$/) ?? [];
      return words === "about half" ? 0.5 : Number(n) / Number(of);
    };
    const quoted = AHEAD_SHARES.types.filter((t) => t.noWords);
    expect(quoted.length).toBeGreaterThan(0);
    for (const t of quoted) {
      t.noWords?.forEach((words, i) => {
        expect(Math.abs(value(words) - (t.no[i + 1] ?? Number.NaN))).toBeLessThan(0.05);
      });
    }
    expect(AHEAD_SHARES.no.basis).toBe("estimated");
    expect(AHEAD_SHARES.yes.basis).toBe("measured");
  });

  test("no figure further ahead, for a type too few leave on, or once it is old", () => {
    for (const type of [MAX9, MAX8, B739, B738]) {
      expect(at(type, 47.99)?.note).toContain("We estimate");
      expect(at(type, 47.99)?.brief).toContain("we estimate");
      expect(at(type, 48)).toMatchObject({ note: WORDS, brief: WORDS });
      expect(at(type, 30, STALE)).toMatchObject({ note: WORDS, brief: WORDS });
    }
    for (const type of ["Airbus A321-271NX", "E175SC", "Mitsubishi CRJ-550"])
      expect(at(type, 30)).toEqual({ note: WORDS, brief: WORDS, unsure: false });
  });

  test("nothing under twelve hours ahead, or on a type that hardly ever turns", () => {
    for (const type of [MAX9, B738, "E175SC"]) expect(at(type, 11.99)).toBeNull();
    for (const type of [
      "Boeing 777-224(ER)",
      "Boeing 787-9 Dreamliner",
      "Boeing 767-322(ER)",
      "Airbus A319-131",
      "Airbus A320-232",
      "Boeing 757-224",
      "Boeing 737-724",
      "Mitsubishi CRJ-200",
      "Embraer E170SE",
      "Airbus A321-271NY(XLR)",
      null,
    ])
      expect(at(type, 30)).toBeNull();
  });

  test("not final on the 737-800 and 737-900, whatever the figure's age", () => {
    for (const now of [NOW, STALE])
      for (const hours of [24, 30, 60]) {
        expect(at(B738, hours, now)?.unsure).toBe(true);
        expect(at(B739, hours, now)?.unsure).toBe(true);
        expect(at(MAX9, hours, now)?.unsure).toBe(false);
        expect(at(MAX8, hours, now)?.unsure).toBe(false);
      }
    // Half a day ahead only the 737-800's still turn one time in three.
    expect(at(B738, 18)?.unsure).toBe(true);
    expect(at(B739, 18)?.unsure).toBe(false);
  });

  test("over several legs the likeliest to turn speaks", () => {
    const legs = [MAX8, B738].map((aircraft_type) => ({
      aircraft_type,
      departure_time: NOW + 30 * HOUR,
    }));
    for (const l of [legs, [...legs].reverse()])
      expect(noAhead("UA", l, NOW)).toMatchObject({
        note: expect.stringContaining("a 737-800 without"),
        unsure: true,
      });
  });
});

describe("the dated page", () => {
  test("a 737-800 a day ahead isn't worded as final, and has no 97.9% line", async () => {
    score(NOW);
    const { html, text } = await dated(leg(B738, 30));
    expect(text).toContain("UA1621 on Dec 26 has no Starlink plane planned so far");
    expect(text).not.toContain("No — UA1621");
    // How far to trust it comes straight after it, before the plane.
    expect(text).toContain(
      `planned so far ${HALF} Check again on the day you fly. The assigned aircraft, `
    );
    expect(text).toContain(HALF);
    expect(text).not.toContain("Checked against United's site");
    expect(text.match(/can be swapped|can still change/g)).toHaveLength(1);
    const meta = html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
    expect(meta).toMatch(/^UA1621 on Dec 26 has no Starlink plane planned so far/);
  });

  test("a MAX 9 keeps its no, with the estimate in place of the 97.9% line", async () => {
    score(NOW);
    const { text } = await dated(leg(MAX9, 30));
    expect(text).toContain("No — UA1621 on Dec 26 doesn't have Starlink");
    expect(text).toContain("we estimate that about 1 in 4 leave with it after all");
    expect(text).not.toContain("Checked against United's site");
  });

  for (const [name, type, hours] of [
    ["a 777 a day ahead", "Boeing 777-224(ER)", 30],
    ["a 737-800 on the day", B738, 5],
  ] as const) {
    test(`${name} is what it was`, async () => {
      score(NOW);
      const { text } = await dated(leg(type, hours));
      expect(text).toMatch(/No — UA1621 on Dec 2[56] doesn't have Starlink/);
      expect(text).toContain("Aircraft can be swapped before departure.");
      expect(text).not.toContain("can still change");
      expect(text).toContain("Checked against United's site");
    });
  }

  test("a no from the live look-up says the same", () => {
    const ctx = {
      flightNumber: FN,
      date: "2026-12-26",
      daysOut: 1,
      nowSec: NOW,
      airlineName: "United Airlines",
      zoneFor: () => "America/Los_Angeles",
      liveTv: null,
      watchEnabled: false,
      routePlannerEnabled: false,
      tailPages: false,
      aheadShares: "UA",
    } satisfies AnswerContext;
    const body = {
      hasStarlink: false,
      flights: [],
      fallback: {
        segments: [
          {
            tail_number: TAIL,
            aircraft_model: B738,
            origin: "LAX",
            destination: "MCO",
            departure_time: NOW + 30 * HOUR,
            hasStarlink: false,
            verified_wifi: "Viasat",
          },
        ],
      },
    };
    const answer = renderFlightAnswer(body, ctx);
    expect(answer.headline).toBe("UA1621 on Dec 26 has no Starlink plane planned so far");
    expect(answer).toMatchObject({ tone: "no", firm: true, ahead: { unsure: true } });
    expect(plain(answer.html)).toContain(HALF);
    // A no for one leg of the day names it, and is no more final.
    const leg = { scheduled: true, departure_time: NOW + 30 * HOUR };
    const legs = [
      { ...leg, origin: "LAX", destination: "MCO", tail_number: TAIL, hasStarlink: false },
      { ...leg, origin: "MCO", destination: "SFO", tail_number: null, hasStarlink: null },
    ];
    expect(renderFlightAnswer({ ...body, legs }, ctx)).toMatchObject({
      headline: "No Starlink so far on UA1621 LAX → MCO on Dec 26",
      ahead: { unsure: true },
    });
    // Another airline's no takes none of United's figures.
    const { aheadShares: _, ...other } = ctx;
    expect(renderFlightAnswer(body, other).headline).toBe(
      "No — UA1621 on Dec 26 doesn't have Starlink"
    );
  });

  test("the shared picture prints no bare No over it", async () => {
    const { flightSharePicture } = await import("../src/api/share-picture");
    const picture = (type: string) =>
      flightSharePicture(
        SITES.united,
        { flightNumber: FN, routes: [] } as never,
        {
          flightNumber: FN,
          date: "2026-12-26",
          daysOut: 1,
          body: {
            hasStarlink: false,
            message: `${FN} is assigned to tail ${TAIL}, verified as Viasat WiFi — not Starlink.`,
          },
          assignedLeg: {
            tail: TAIL,
            aircraft: type,
            origin: "LAX",
            destination: "MCO",
            departure_time: NOW + 30 * HOUR,
          },
        } as never
      ).answer;
    expect(picture(B738).figure).toBe("Not so far");
    expect(picture(MAX9).figure).toBe("No");
  });
});

describe("the methodology page", () => {
  test("gives the days and the basis of both figures, and drops them with the figures", async () => {
    const { text } = await page("/methodology");
    expect(text).toContain("How often a planned plane changes");
    expect(text).toContain("We measured this from Dec 13 to Dec 25, 2026:");
    expect(text).toContain(
      "For a flight planned 12 to 48 hours ahead on a 737 MAX 8, 737 MAX 9, 737-800 or 737-900 without Starlink,"
    );
    expect(text).toContain("the schedule and the flights of Dec 14 to Dec 25, 2026");
    expect(text).toContain("for 60 days after the last day they cover");
    clock(STALE);
    expect((await page("/methodology")).text).not.toContain("How often a planned plane changes");
    clock(NOW);
    const alaska = await page("/methodology", SITES.alaska.canonicalHost);
    // Alaska's page gives its own yes and nothing of United's, or of a no.
    expect(alaska.text).toContain("How often a planned plane changes");
    expect(alaska.text).not.toMatch(/Dec 13 to Dec 25|without Starlink, the page says|737-800/);
  });
});

describe("the undated page", () => {
  test("opens on a 737-800 without a flat no, and says how often it turns", async () => {
    score(NOW);
    leg(B738, 24.5);
    addFlight(db, TAIL, FN, "LAX", NOW - HOUR / 2, { arrivalAirport: "MCO" });
    const { html, text } = await page(`/check-flight/${FN}`);
    expect(html).toMatch(/<strong[^>]*>Not so far<\/strong>: as of /);
    expect(text).toContain(HALF);
    expect(text).not.toContain("Checked against United's site");
  });

  test("so it does with a plane that an earlier look-up named", async () => {
    score(NOW);
    const departs = NOW + 24.5 * HOUR;
    // On no list of ours, so our schedule never holds it.
    addFleet(db, TAIL, "negative", { aircraftType: B738, verifiedWifi: "Viasat" });
    addFlight(db, "N1LISTED", FN, "LAX", NOW - HOUR / 2, { arrivalAirport: "MCO" });
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen, looked_up)
       VALUES ('UA', ?, ?, 'LAX', 'MCO', ?, 0, ?, ?, ?, ?, 1)`
    ).run(
      FN,
      airportLocalDate("LAX", departs),
      TAIL,
      departs,
      departs + 5 * HOUR,
      NOW - HOUR,
      NOW - HOUR
    );
    const { html, text } = await page(`/check-flight/${FN}`);
    expect(html).toMatch(/<strong[^>]*>Not so far<\/strong>: as of /);
    expect(text).toContain(HALF);
  });

  test("a 777's page is what it was", async () => {
    score(NOW);
    leg("Boeing 777-224(ER)", 24.5);
    addFlight(db, TAIL, FN, "LAX", NOW - HOUR / 2, { arrivalAirport: "MCO" });
    const { html, text } = await page(`/check-flight/${FN}`);
    expect(html).toMatch(/<strong[^>]*>No<\/strong>: as of /);
    expect(text).toContain("Checked against United's site");
    expect(text).not.toContain("can still change");
  });
});
