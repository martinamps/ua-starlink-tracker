/**
 * A yes given a day ahead says how often such a yes lasted, by the type of
 * plane named, and never beside the 98.8% that compares our list with United's
 * at one moment. Where too many broke, the headline says a Starlink plane is
 * planned, not that the flight has one. The clock is held: the figures are
 * quoted for 60 days after they were measured.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AHEAD_SHARES, SWAP_CAVEAT_ON_DAY, aheadOn, yesAhead } from "../src/airlines/ahead-shares";
import { SITES } from "../src/airlines/registry";
import { checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import { probLabel } from "../src/components/ui/format";
import { storePrecisionScore } from "../src/database/precision-store";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { addFleet, addFlight, addPlane, makeFreshDb, readableText, req, utc } from "./helpers";
import { expectLastingDescription } from "./lasting-description";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const NOW = utc(`${AHEAD_SHARES.yes.to}T12:00:00Z`);
const STALE = NOW + 61 * 24 * HOUR;
const FN = "UA1864";
const MAX9 = "Boeing 737 MAX 9";
const MAX8 = "Boeing 737 MAX 8";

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
      no: calls(1406, 1368),
      unscored: { noBelief: 0, noReading: 0, error: 0, swapNoReading: 0 },
    },
    swap: { identified: 100, swaps: 5, share: 0.05 },
  });
}

function leg(type: string, hours: number, tail = "N27419", from = "EWR", to = "LAS", now = NOW) {
  addPlane(db, tail, "Starlink", { aircraft: type });
  addFleet(db, tail, "confirmed", { aircraftType: type, verifiedWifi: "Starlink" });
  const departs = now + hours * HOUR;
  addFlight(db, tail, FN, from, departs, { arrivalAirport: to, lastUpdated: now - 1800 });
  return departs;
}

const plain = (html: string) =>
  readableText(
    html.replace(/<(script|style|head).*?<\/\1>/gs, "").replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
async function page(path: string, host = UA) {
  const res = await createApp(db).dispatch(req(path, host));
  expect(res.status).toBe(200);
  const html = (await res.text()).replace(/<!-- -->/g, "");
  return { html, text: plain(html) };
}
const dated = (departs: number, from = "EWR") =>
  page(`/check-flight/${FN}/${airportLocalDate(from, departs)}`);
const meta = (html: string) => html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
const shared = (html: string) =>
  html.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? "";

const share = (name: string, band: number) => {
  const cell = AHEAD_SHARES.types.find((t) => t.name === name)?.yes[band];
  if (!cell) throw new Error(`no figure for ${name}`);
  return probLabel(cell[0] / cell[1]).replace(">", "over ");
};

describe("what is said of a yes ahead", () => {
  const at = (type: string | null, hours: number, now = NOW) =>
    yesAhead("UA", [{ aircraft_type: type, departure_time: now + hours * HOUR }], now);

  test("names the type, the hours, the share and its dates", () => {
    expect(at(MAX9, 30)?.note).toBe(
      `This can still change. When we named a 737 MAX 9 with Starlink 24 to 48 hours ahead, ${share("737 MAX 9", 2)} of those flights left with Starlink (Dec 13 to Dec 25, 2026). Check again on the day you fly.`
    );
    expect(at("E175SC", 30)?.note).toContain("named an E175 with Starlink");
    expect(at("ERJ-175", 30)?.note).toContain("over 99% of those flights");
    expect(at("Airbus A321-271NX", 30)?.note).toContain("named an A321neo with Starlink");
  });

  test("the pages say the same in fewer words, without the dates", () => {
    const brief = (type: string, h: number) => at(type, h)?.brief ?? "";
    expect(brief(MAX9, 30)).toBe(
      `This can still change: of 737 MAX 9 flights planned with Starlink a day or two ahead, ${share("737 MAX 9", 2)} left with it. Check again on the day you fly.`
    );
    expect(brief(MAX9, 14)).toContain(
      `planned with Starlink 12 to 24 hours ahead, ${share("737 MAX 9", 1)} left with it. Check again before you leave`
    );
    // Counted no further than 72 hours ahead, and quoted no further.
    expect(brief(MAX9, 71)).toContain(`two or three days ahead, ${share("737 MAX 9", 3)} left`);
    expect(brief(MAX9, 73)).toBe(SWAP_CAVEAT_ON_DAY);
    expect(brief("Boeing 777-224(ER)", 30)).toContain("of 777, 787 and 767 flights planned");
    expect(aheadOn(brief(MAX9, 30), "Saturday")).toStartWith(
      "Saturday's plane can still change: of 737 MAX 9 flights "
    );
  });

  test("each stretch of hours has its own share, on its edges too", () => {
    const said = (h: number) => at(MAX9, h)?.note ?? "";
    expect(at(MAX9, 11.99)).toBeNull();
    expect(said(12)).toContain(`12 to 24 hours ahead, ${share("737 MAX 9", 1)} `);
    expect(said(23.99)).toContain(`12 to 24 hours ahead, ${share("737 MAX 9", 1)} `);
    expect(said(24)).toContain(`24 to 48 hours ahead, ${share("737 MAX 9", 2)} `);
    expect(said(47.99)).toContain(`24 to 48 hours ahead, ${share("737 MAX 9", 2)} `);
    expect(said(48)).toContain(`more than 48 hours ahead, ${share("737 MAX 9", 3)} `);
    // On the evening before, "the day you fly" can be today.
    expect(said(14)).toContain("before you leave for the airport");
  });

  test("planned where under four in five lasted, whatever the figure's age", () => {
    for (const now of [NOW, STALE]) {
      expect(at(MAX8, 30, now)?.unsure).toBe(true);
      expect(at(MAX9, 30, now)?.unsure).toBe(true);
      expect(at("Boeing 737-824", 30, now)?.unsure).toBe(false);
      expect(at("E175SC", 60, now)?.unsure).toBe(false);
    }
    // Too few widebodies were seen over 48 hours ahead to give a share, and
    // they are no surer there than a day ahead.
    expect(at("Boeing 787-8 Dreamliner", 60)).toEqual({
      note: SWAP_CAVEAT_ON_DAY,
      brief: SWAP_CAVEAT_ON_DAY,
      unsure: true,
    });
  });

  test("no figure for a type or a reach that wasn't scored, or once it is old", () => {
    const words = { note: SWAP_CAVEAT_ON_DAY, brief: SWAP_CAVEAT_ON_DAY, unsure: false };
    for (const type of ["Airbus A321-271NY(XLR)", "Airbus A321XLR", "CRJ-450", "Airbus A320", null])
      expect(at(type, 30)).toEqual(words);
    expect(at("Boeing 737-824", 80)).toEqual(words);
    expect(at("Boeing 777-224(ER)", 14)).toEqual(words);
    expect(at("Boeing 737-824", 30, NOW + 59 * 24 * HOUR)?.note).toContain("%");
    expect(at("Boeing 737-824", 30, STALE)).toEqual(words);
    expect(at("Boeing 737-824", 30, utc(`${AHEAD_SHARES.yes.from}T00:00:00Z`) - 1)).toEqual(words);
  });

  test("over several legs the least certain one speaks", () => {
    const legs = [
      { aircraft_type: "E175SC", departure_time: NOW + 26 * HOUR },
      { aircraft_type: MAX8, departure_time: NOW + 30 * HOUR },
    ];
    for (const l of [legs, [...legs].reverse()]) {
      expect(yesAhead("UA", l, NOW)?.note).toContain("a 737 MAX 8 with Starlink");
      expect(yesAhead("UA", l, NOW)?.unsure).toBe(true);
    }
    // A leg about to leave is past this question.
    expect(
      yesAhead("UA", [{ aircraft_type: MAX8, departure_time: NOW + HOUR }, legs[0]], NOW)?.unsure
    ).toBe(false);
  });
});

describe("the dated page", () => {
  test("a MAX a day ahead is planned, with its share and without the 98.8% line", async () => {
    score(NOW);
    const { html, text } = await dated(leg(MAX9, 30));
    // How far to trust it comes straight after it, before the plane.
    expect(text).toContain(
      "UA1864 on Dec 26 has a Starlink plane planned (N27419, verified) This can still change: "
    );
    expect(text).not.toContain("has Starlink (");
    expect(text).toContain(`${share("737 MAX 9", 2)} left with it.`);
    expect(text).not.toContain("Checked against United's site");
    expect(meta(html)).toMatch(/^UA1864 on Dec 26 has a Starlink plane planned/);
    // The page's one swap caveat, not two.
    expect(text.match(/can be swapped|can still change/g)).toHaveLength(1);
  });

  test("a type that lasts keeps its yes, with its own share", async () => {
    score(NOW);
    const { text } = await dated(leg("Boeing 737-824", 30));
    expect(text).toContain("Yes — UA1864 on Dec 26 has Starlink (N27419, verified)");
    expect(text).toContain(`${share("737-800", 2)} left with it.`);
    expect(text).not.toContain("Checked against United's site");
  });

  test("close to departure the page is what it was", async () => {
    score(NOW);
    const { text } = await dated(leg(MAX8, 5));
    expect(text).toContain("Yes — UA1864 on Dec 25 has Starlink (N27419, verified)");
    expect(text).toContain("Aircraft can be swapped before departure.");
    expect(text).toContain("Checked against United's site");
    expect(text).not.toContain("left with it");
  });

  test("figures gone old leave the words, and never bring the 98.8% back", async () => {
    clock(STALE);
    score(STALE);
    const { text } = await dated(leg(MAX9, 30, "N27419", "EWR", "LAS", STALE));
    expect(text).toContain("has a Starlink plane planned (N27419, verified)");
    expect(text).toContain(SWAP_CAVEAT_ON_DAY);
    expect(text).not.toContain("left with it");
    expect(text).not.toContain("Checked against United's site");
  });

  test("the shared picture never prints a bare Yes over a planned plane", async () => {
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
            hasStarlink: true,
            confidence: "verified",
            flights: [
              { tail_number: "N27419", aircraft_type: type, departure_time: NOW + 30 * HOUR },
            ],
          },
        } as never
      ).answer;
    expect(picture(MAX9).figure).toBe("Planned");
    expect(picture(MAX9).sentence).toContain("has a Starlink plane planned");
    expect(picture("E175SC").figure).toBe("Yes");
  });

  test("another airline's yes takes none of United's figures", async () => {
    const as = SITES.alaska.canonicalHost;
    addPlane(db, "N979AK", "Starlink", { aircraft: MAX9, airline: "AS" });
    addFleet(db, "N979AK", "confirmed", {
      aircraftType: MAX9,
      verifiedWifi: "Starlink",
      airline: "AS",
    });
    const departs = NOW + 30 * HOUR;
    addFlight(db, "N979AK", "AS100", "SEA", departs, { arrivalAirport: "LAX", airline: "AS" });
    const { text } = await page(`/check-flight/AS100/${airportLocalDate("SEA", departs)}`, as);
    expect(text).toContain("Likely yes — AS100 on Dec 26 has Starlink");
    expect(text).toContain("Aircraft can be swapped before departure.");
    expect(text).not.toContain("left with it");
  });
});

describe("the undated page", () => {
  test("opens on a planned MAX without a yes, with its share and no 98.8%", async () => {
    score(NOW);
    // Today's departure has left, so tomorrow's leads the page.
    leg(MAX9, 24.5);
    addFlight(db, "N27419", FN, "EWR", NOW - HOUR / 2, { arrivalAirport: "LAS" });
    const { html, text } = await page(`/check-flight/${FN}`);
    expect(html).toMatch(/<strong[^>]*>Planned<\/strong>: as of /);
    expect(text).toContain(`${share("737 MAX 9", 2)} left with it.`);
    expect(text).not.toContain("Checked against United's site");
    expect(shared(html)).toMatch(/^Planned: as of /);
    expectLastingDescription(meta(html));
  });

  test("keeps the yes of a type that lasts, and the page close to departure", async () => {
    score(NOW);
    leg("E175SC", 24.5);
    addFlight(db, "N27419", FN, "EWR", NOW - HOUR / 2, { arrivalAirport: "LAS" });
    const far = await page(`/check-flight/${FN}`);
    expect(far.html).toMatch(/<strong[^>]*>Yes<\/strong>: as of /);
    expect(far.text).toContain(`${share("E175", 2)} left with it.`);
    expect(far.text).not.toContain("Checked against United's site");
    clock(NOW + 20 * HOUR);
    score(NOW + 20 * HOUR);
    // Read again since: one left at the first read is an old read's answer.
    db.query("UPDATE upcoming_flights SET last_updated = ?").run(NOW + 19 * HOUR);
    const near = await page(`/check-flight/${FN}`);
    expect(near.text).toContain("check your date again on the day you fly");
    expect(near.text).toContain("Checked against United's site");
  });

  test("sends no reader back the day before, which is too early for a MAX", async () => {
    leg(MAX9, 30);
    for (const path of [`/check-flight/${FN}`, "/check-flight", "/how-to-check"]) {
      const { text } = await page(path);
      expect(text).not.toContain("the day before you fly");
      expect(text).toMatch(/(?:check|Check) (?:again|your date again) on the day you fly/);
    }
  });
});

describe("the hub's answer", () => {
  const body = (type: string, airline = "United Airlines", hours = 30) => ({
    hasStarlink: true,
    airline,
    confidence: "verified",
    reason: `N27419 (${type}) — EWR → LAS`,
    flights: [{ tail_number: "N27419", aircraft_type: type, departure_time: NOW + hours * HOUR }],
  });

  test("a United yes a day ahead carries the same words", () => {
    const max = checkAnyHtml(body(MAX9), false);
    expect(max).toContain(">Starlink planned</span>");
    expect(max).toContain(`${share("737 MAX 9", 2)} left with it.`);
    expect(checkAnyLead(body(MAX9), false)?.label).toBe("Starlink planned");
    const jet = checkAnyHtml(body("E175SC"), false);
    expect(jet).toContain(">Starlink</span>");
    expect(jet).toContain(`${share("E175", 2)} left with it.`);
  });

  test("close to departure, or for another airline, it is what it was", () => {
    for (const b of [body(MAX9, "United Airlines", 5), body(MAX9, "Alaska Airlines")]) {
      const html = checkAnyHtml(b, false);
      expect(html).toContain(">Starlink</span>");
      expect(html).not.toContain("left with it");
    }
  });
});
