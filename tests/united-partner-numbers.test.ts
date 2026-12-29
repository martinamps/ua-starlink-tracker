/**
 * United sells partners' flights under numbers of its own: UA8839 is on
 * Lufthansa's plane, UA6532 on flydubai's. United Express ends at UA6379
 * (partner-numbers.ts, with the sources). Every surface says of the numbers
 * above it that a partner flies them, or may. Odds stand only where they rest
 * on a flight of one of United's own planes on the number, and beside them
 * every surface says whose planes they are about.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  PARTNER_TOO,
  isPartnerNumber,
  partnerOddsNote,
  partnerWifi,
  partnerWifiUnknown,
} from "../src/airlines/partner-numbers";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { type CheckAnyBody, checkAnyHtml } from "../src/client/flight-search";
import { answersNothingOwn } from "../src/components/check-flight/evidence";
import type { FlightFacts } from "../src/components/check-flight/types";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { historyCorroborated } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { OWN_NUMBERS } from "../src/database/sql/sightings";
import { planItinerary, predictRoute } from "../src/scripts/starlink-predictor";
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
  utc,
} from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const LATER = utcDay((now + 13 * DAY) * 1000);
const SOON = utcDay((now + DAY) * 1000);
const E175 = "N536SY";
const B737 = "N37502";
const PARTNER_PLANE = "D-AIXA";
const PROMISE = /\d%|estimate|firm answer|days? before departure|the odds are/i;

const express = AIRLINES.UA.subfleets.find((s) => s.key === "express");
const mainline = AIRLINES.UA.subfleets.find((s) => s.key === "mainline");
if (!express || !mainline) throw new Error("United's bands are gone");

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => setSystemTime(new Date(now * 1000)));
afterAll(() => setSystemTime());
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  addFleet(db, E175, "confirmed", { aircraftType: "E175", verifiedWifi: "Starlink" });
  addPlane(db, E175, "Starlink", { aircraft: "E175" });
  addFleet(db, B737, "unknown", { aircraftType: "Boeing 737 MAX 9" });
  // A number United flies daily, so the store isn't empty.
  flown("UA5212", E175);
  app = createApp(db);
});
afterEach(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  db.close();
});

/** A departure two days ago, on the tail if any, and its line in the routes. */
function flown(
  fn: string,
  tail: string | null,
  daysAgo = 2,
  leg = { departure_airport: "DEN", arrival_airport: "GEG" }
): void {
  const at = now - daysAgo * DAY;
  const row = { flight_number: fn, ...leg, departure_time: at, arrival_time: at + 7200 };
  if (tail) logFlightAssignments(db, "UA", tail, [row], now, now, "lookup");
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 7200, ?, ?, 3)`
  ).run(fn, leg.departure_airport, leg.arrival_airport, at, at);
}

/** Checks of a flight on the Starlink E175, all before the log's last week. */
function checked(fn: string): void {
  for (let d = 10; d < 16; d++) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, 1, 'Starlink', 'E175', ?, 1, 'UA')`
    ).run(E175, now - d * DAY, fn);
  }
}

/** What each surface says of a flight number, by name. */
async function said(fn: string, date = LATER): Promise<Record<string, string>> {
  const query = `flight_number=${fn}&date=${date}`;
  const read = async (path: string, host = UA_HOST) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status).toBe(200);
    return text;
  };
  const words = async (path: string) => {
    const html = await read(path);
    return (
      readableText(html.slice(html.indexOf("</h1>")))
        .replace(/<script.*?<\/script>|<[^>]*>/gs, " ")
        .replace(/\s+/g, " ")
        // The Chrome extension's own pitch, the same on every page.
        .replace(
          /United assigns aircraft about 2 days before departure, so flights further out/,
          ""
        )
    );
  };
  const tool = async (host: string, name: string, args: object) =>
    (await mcpTool(app, host, name, { flight_number: fn, ...args })).text.split("\n")[0];
  return {
    page: await words(`/check-flight/${fn}`),
    dated: await words(`/check-flight/${fn}/${date}`),
    api: await read(`/api/check-flight?${query}`),
    any: await read(`/api/check-any-flight?${query}`, HUB_HOST),
    predict: await read(`/api/predict-flight?flight_number=${fn}`),
    calendar: (await read(`/cal/${fn}/${date}.ics`)).replace(/\r\n[ \t]/g, ""),
    checkTool: await tool(UA_HOST, "check_flight", { date }),
    predictTool: await tool(UA_HOST, "predict_flight_starlink", {}),
    datedPredictTool: await tool(UA_HOST, "predict_flight_starlink", { date }),
    hubTool: await tool(HUB_HOST, "check_flight", { date }),
  };
}

const descriptions = async (path: string, host = UA_HOST) => {
  const { text } = await bodyOf(app, path, host);
  return [...text.matchAll(/<meta (?:name|property)="(?:og:)?description" content="([^"]*)"/g)].map(
    (m) => readableText(m[1])
  );
};

describe("the blocks", () => {
  test("Express ends where the partners start, and the sightings' rule with it", () => {
    for (let n = 1; n <= 9999; n++) {
      const fn = `UA${n}`;
      expect([fn, express.match(fn)]).toEqual([fn, n >= 3000 && n <= 6379]);
      expect([fn, mainline.match(fn)]).toEqual([fn, n < 3000 || n > 6379]);
      expect([fn, isPartnerNumber(fn)]).toEqual([fn, n > 6379]);
    }
    expect(OWN_NUMBERS.UA.last).toBe(6379);
    expect(express.flightNumberHint).toBe("UA3000-6379");
  });

  test("one sighting in the route cache still vouches for no partner's number", () => {
    const once = { times: 1, durationSec: 7200 };
    expect(historyCorroborated(AIRLINES.UA, "UA1", once)).toBe(true);
    for (const fn of ["UA6379", "UA6380", "UA6999", "UA7000", "UA8143"]) {
      expect([fn, historyCorroborated(AIRLINES.UA, fn, once)]).toEqual([fn, false]);
    }
  });
});

describe("a number none of our records show", () => {
  test.each([
    ["UA6380", "UA6380 to UA8099 are mostly flights that partner airlines fly"],
    ["UA6532", "UA6380 to UA8099 are mostly flights that partner airlines fly"],
    ["UA7470", "UA6380 to UA8099 are mostly flights that partner airlines fly"],
    ["UA8099", "UA6380 to UA8099 are mostly flights that partner airlines fly"],
    ["UA8100", "A partner airline may fly UA8100"],
    ["UA8299", "A partner airline may fly UA8299"],
    ["UA8300", "UA8300 to UA9999 are mostly flights that partner airlines fly"],
    ["UA8839", "UA8300 to UA9999 are mostly flights that partner airlines fly"],
  ])("%s: every surface says whose flight it is, and gives no odds", async (fn, whose) => {
    const why = `${whose}, and we can't tell which Wi-Fi a partner's plane has. Your booking names the airline that flies it.`;
    expect(partnerWifiUnknown(fn)).toBe(why);
    for (const date of [LATER, SOON]) {
      for (const [surface, text] of Object.entries(await said(fn, date))) {
        expect([surface, text.replaceAll("\\,", ",")]).toEqual([
          surface,
          expect.stringContaining(why),
        ]);
        expect([surface, text]).toEqual([surface, expect.not.stringMatching(PROMISE)]);
      }
    }
  });

  test("the page of one we never saw opens with it", async () => {
    const { page } = await said("UA8211");
    const opening = page.slice(0, page.indexOf("Flight number"));
    expect(opening).toContain(`We haven't seen UA8211 yet. ${partnerWifiUnknown("UA8211")}`);
  });

  test("the search description says it too, and asks for no date", async () => {
    for (const path of ["/check-flight/UA8839", `/check-flight/UA8839/${LATER}`]) {
      const texts = await descriptions(path);
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) {
        expect(text).toContain("are mostly flights that partner airlines fly");
        expect(text).not.toMatch(/enter a date|\d%|…/i);
      }
    }
    expect(await descriptions("/check-flight/UA8839")).toContain(partnerWifi("UA8839"));
    // A day that is over is answered from our records, on Alaska's site too.
    flown("AS3600", null);
    const over = `/check-flight/AS3600/${utcDay((now - 9 * DAY) * 1000)}`;
    for (const text of await descriptions(over, "alaskastarlinktracker.com")) {
      expect(text).toContain("before our aircraft records begin");
    }
  });

  test("the answers keep their shape, and carry no odds", async () => {
    const q = `flight_number=UA8839&date=${LATER}`;
    expect(await jsonOf(app, `/api/check-flight?${q}`, UA_HOST)).toEqual({
      hasStarlink: null,
      confidence: "type",
      message: partnerWifiUnknown("UA8839"),
      flights: [],
    });
    const any = await jsonOf(app, `/api/check-any-flight?${q}`, HUB_HOST);
    expect(any).toMatchObject({ hasStarlink: null, confidence: "type", flights: [] });
    expect(any).not.toHaveProperty("probability");
    const predict = await jsonOf(app, "/api/predict-flight?flight_number=UA8839", UA_HOST);
    expect(predict).toMatchObject({ flight_number: "UA8839", confidence: "type" });
    expect(predict).not.toHaveProperty("probability");
  });

  test("its calendar entry and its card don't say that we'll know later", async () => {
    const { dated, calendar } = await said("UA8839");
    expect(calendar).toContain("SUMMARY:UA8839 · Starlink unknown");
    expect(calendar).not.toContain("usually assigned");
    expect((await said("UA2988")).calendar).toContain("Aircraft usually assigned ~2 days out");
    expect(dated).toContain("Not sure about UA8839 on");
    expect(dated).not.toContain("Not sure yet");
    expect(dated).not.toContain("Add this flight to your calendar");
  });
});

test.each(["UA2999", "UA3000", "UA6379"])("%s, one of United's own, keeps its odds", async (fn) => {
  for (const [surface, text] of Object.entries(await said(fn))) {
    expect([surface, text]).toEqual([surface, expect.not.stringContaining("partner airline")]);
  }
  const body = await jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${LATER}`, UA_HOST);
  expect(body).toMatchObject({ confidence: "predicted", prediction: { n_observations: 0 } });
});

describe("a partner's number that one of United's own planes flew", () => {
  test.each([
    ["UA6491", E175],
    ["UA9911", E175],
    ["UA7001", B737],
    ["UA8143", B737],
  ])("%s on %s: odds, and on every surface whose planes they are about", async (fn, tail) => {
    flown(fn, tail);
    const note = partnerOddsNote(fn) ?? "";
    expect(note).toStartWith("These odds are only for United's own planes. A partner airline may");
    for (const date of [LATER, SOON]) {
      for (const [surface, raw] of Object.entries(await said(fn, date))) {
        const text = raw.replaceAll("\\,", ",");
        expect([surface, text]).toEqual([surface, expect.stringContaining(note)]);
        // The estimate for "new flight numbers" is for neither of the two.
        expect([surface, text]).toEqual([
          surface,
          expect.not.stringMatching(/new (mainline )?flight numbers|No history/),
        ]);
      }
    }
  });

  test("the answers gain one key, and change no other", async () => {
    flown("UA8143", E175);
    flown("UA2143", E175);
    const q = `date=${LATER}&flight_number=`;
    for (const [path, host] of [
      [`/api/check-flight?${q}`, UA_HOST],
      [`/api/check-any-flight?${q}`, HUB_HOST],
      ["/api/predict-flight?flight_number=", UA_HOST],
    ]) {
      const { partner_note, ...shared } = await jsonOf(app, `${path}UA8143`, host);
      const own = await jsonOf(app, `${path}UA2143`, host);
      expect(partner_note).toBe(partnerOddsNote("UA8143"));
      expect(own).not.toHaveProperty("partner_note");
      expect(JSON.stringify(shared)).toBe(JSON.stringify(own).replaceAll("UA2143", "UA8143"));
    }
  });

  test("the search and share descriptions say it in a few words, whole", async () => {
    flown("UA8143", B737);
    for (const path of ["/check-flight/UA8143", `/check-flight/UA8143/${LATER}`]) {
      const texts = await descriptions(path);
      expect(texts.length).toBeGreaterThan(1);
      for (const text of texts) {
        expect(text).toMatch(/\d%/);
        expect(text).toContain(PARTNER_TOO);
      }
    }
  });

  test("the hub's form says it beside the figure", async () => {
    flown("UA8143", B737);
    const body = await jsonOf(
      app,
      `/api/check-any-flight?flight_number=UA8143&date=${LATER}`,
      HUB_HOST
    );
    const shown = readableText(checkAnyHtml(body as CheckAnyBody, false));
    expect(shown).toMatch(/\d%/);
    expect(shown).toEndWith(partnerOddsNote("UA8143") ?? "-");
  });

  test("its page's question on other dates has both answers", async () => {
    flown("UA8143", B737);
    const { page } = await said("UA8143");
    const { page: own } = await said("UA2143");
    const answered = "If we see one of United's own planes on the flight, the answer comes from";
    expect(page).toContain(`${answered} that plane. ${partnerWifiUnknown("UA8143")}`);
    expect(own).not.toContain(answered);
  });

  test("a leg we hold nothing for has the word in the assistants' answer", async () => {
    flown("UA6491", null);
    checked("UA6491");
    // Afternoon in Denver, so the day is the same there.
    addFlight(db, E175, "UA6491", "DEN", utc(`${SOON}T20:00:00Z`), {
      arrivalAirport: "GEG",
      lastUpdated: now,
    });
    const { text } = await mcpTool(app, UA_HOST, "check_flight", {
      flight_number: "UA6491",
      date: SOON,
      origin: "SEA",
      destination: "DEN",
    });
    expect(text).toContain("leg unmatched");
    expect(text).toMatch(/\d% Starlink probability/);
    expect(text).toContain(partnerOddsNote("UA6491") ?? "-");
  });

  test("its page says so once, in place of when the plane is assigned", async () => {
    flown("UA8143", B737);
    const { page } = await said("UA8143");
    const opening = page.slice(0, page.indexOf("Flight number"));
    expect(opening).toMatch(/\d% Starlink odds/);
    expect(opening).toContain(partnerOddsNote("UA8143") ?? "-");
    expect(opening).not.toMatch(/firm answer/i);
    expect(page.split("These odds are only for")).toHaveLength(2);
  });

  test("a charter that flew two routes once each is priced from both", async () => {
    flown("UA8100", E175);
    flown("UA8100", E175, 5, { departure_airport: "ORD", arrival_airport: "PDX" });
    const { api, page } = await said("UA8100");
    expect(JSON.parse(api)).toMatchObject({
      prediction: { n_observations: 2 },
      partner_note: partnerOddsNote("UA8100"),
    });
    expect(page).toMatch(
      /The last departures we saw of UA8100 (ORD → PDX and DEN → GEG|DEN → GEG and ORD → PDX) were on planes/
    );
    expect(page).not.toMatch(/No history|new mainline/);
  });

  test("one of United's own that flew two routes once each is not", async () => {
    flown("UA5301", E175);
    flown("UA5301", E175, 5, { departure_airport: "ORD", arrival_airport: "PDX" });
    expect(JSON.parse((await said("UA5301")).api).prediction.n_observations).toBe(0);
  });

  test("the assistants' table gives no figure for a leg a partner flies", async () => {
    for (const day of [2, 3, 4]) flown("UA8144", B737, day);
    flown("UA8144", null, 1, { departure_airport: "YYZ", arrival_airport: "ATH" });
    const { text } = await mcpTool(app, UA_HOST, "check_flight", {
      flight_number: "UA8144",
      date: LATER,
    });
    const row = (segment: string) =>
      text.split("\n").find((l) => l.includes(segment) && l.includes("your flight")) ?? "";
    expect(row("DEN→GEG")).toMatch(/\d%/);
    expect(row("YYZ→ATH")).toContain("not known");
    expect(row("YYZ→ATH")).not.toMatch(/\d%/);
  });

  test("its own departure names its route, where the number's is a partner's", async () => {
    const toAthens = { departure_airport: "YYZ", arrival_airport: "ATH" };
    flown("UA8101", E175);
    flown("UA8101", PARTNER_PLANE, 1, toAthens);
    db.query("UPDATE flight_routes SET seen_count = 1 WHERE origin = 'DEN'").run();
    const { page } = await said("UA8101");
    const list = page.slice(page.indexOf("Latest UA8101 flights"), page.indexOf("Routes UA8101"));
    expect(list).toContain("The last UA8101 DEN → GEG departure we saw");
    expect(list).toContain("This list has no YYZ → ATH departures.");
    expect(page).not.toContain(PARTNER_PLANE);
  });

  test("a leg it wasn't seen on is no flight for odds to rest on", async () => {
    flown("UA8143", B737);
    const leg = "origin=YYZ&destination=ATH";
    const api = await jsonOf(
      app,
      `/api/check-flight?flight_number=UA8143&date=${LATER}&${leg}`,
      UA_HOST
    );
    expect(api).not.toHaveProperty("prediction");
    expect(api.message).toContain(partnerWifiUnknown("UA8143"));
    for (const path of ["/check-flight/UA8143", `/check-flight/UA8143/${LATER}`]) {
      const { text } = await bodyOf(app, `${path}?${leg}`, UA_HOST);
      expect(readableText(text)).toContain(partnerWifiUnknown("UA8143"));
      expect(readableText(text)).not.toMatch(/about \d+% (Starlink|chance)/i);
    }
    const seen = `/api/check-flight?flight_number=UA8143&date=${LATER}&origin=DEN&destination=GEG`;
    expect(await jsonOf(app, seen, UA_HOST)).toHaveProperty("prediction");
    flown("UA8143", PARTNER_PLANE, 1, { departure_airport: "YYZ", arrival_airport: "ATH" });
    const reader = createReaderFactory(db)("UA");
    const onBoard = (from: string, to: string) =>
      buildRouteFlightBoard(AIRLINES.UA, reader, from, to).flights.find(
        (f) => f.flight_number === "UA8143"
      )?.odds_label;
    expect(onBoard("YYZ", "ATH")).toBe("Depends on aircraft");
    expect(onBoard("DEN", "GEG")).not.toBe("Depends on aircraft");
  });

  test("odds rest on its checks too, once its flights are past the log's week", async () => {
    flown("UA6491", null);
    checked("UA6491");
    const { api, page } = await said("UA6491");
    expect(JSON.parse(api).prediction.n_observations).toBeGreaterThan(0);
    expect(JSON.parse(api).partner_note).toBe(partnerOddsNote("UA6491"));
    expect(page).toContain(partnerOddsNote("UA6491") ?? "-");
  });

  test("with checks and no route, its page gives no odds and says who may fly it", async () => {
    checked("UA8276");
    const { page, api } = await said("UA8276");
    expect(JSON.parse(api).partner_note).toBe(partnerOddsNote("UA8276"));
    expect(page.slice(0, page.indexOf("Flight number"))).toContain(partnerWifiUnknown("UA8276"));
    for (const text of await descriptions("/check-flight/UA8276")) {
      expect(text).toBe(partnerWifi("UA8276"));
    }
  });

  test("a partner's plane on it is no part of the odds", async () => {
    flown("UA8143", E175, 2);
    const alone = JSON.parse((await said("UA8143")).api).prediction;
    db.close();
    db = makeFreshDb();
    addFleet(db, E175, "confirmed", { aircraftType: "E175", verifiedWifi: "Starlink" });
    addPlane(db, E175, "Starlink", { aircraft: "E175" });
    app = createApp(db);
    flown("UA8143", E175, 2);
    for (const day of [3, 4, 5]) flown("UA8143", PARTNER_PLANE, day);
    const beside = JSON.parse((await said("UA8143")).api).prediction;
    expect(beside.n_observations).toBe(alone.n_observations);
    expect(beside.n_observations).toBe(1);
  });
});

describe("a partner's number that our records show", () => {
  test("a route with no plane is no flight of United's, on any of the numbers", async () => {
    for (const fn of ["UA8143", "UA6532"]) {
      flown(fn, null);
      for (const [surface, text] of Object.entries(await said(fn))) {
        expect([surface, text]).toEqual([surface, expect.not.stringMatching(PROMISE)]);
        expect([surface, text.replaceAll("\\,", ",")]).toEqual([
          surface,
          expect.stringContaining(partnerWifiUnknown(fn)),
        ]);
      }
      for (const text of await descriptions(`/check-flight/${fn}`)) {
        expect(text).toContain("partner airline");
        expect(text).not.toMatch(/enter (a|your) date|\d%/i);
      }
    }
  });

  test("beside a plane of United's own for one day, it speaks of no odds for others", async () => {
    flown("UA8143", null);
    addFlight(db, E175, "UA8143", "DEN", now + DAY, { arrivalAirport: "GEG", lastUpdated: now });
    const { page } = await said("UA8143");
    expect(page).toContain("On other dates: a partner airline may fly UA8143");
    expect(page).not.toContain("These odds");
  });

  test("on a partner's own plane it is a partner's, the charters' numbers too", async () => {
    for (const fn of ["UA8839", "UA8211"]) {
      flown(fn, PARTNER_PLANE);
      const { api, page, dated, predictTool } = await said(fn);
      for (const text of [page, dated]) expect(text).not.toMatch(/No Starlink|departures? we saw/);
      expect(JSON.parse(api)).not.toHaveProperty("prediction");
      expect(page).toContain(partnerWifiUnknown(fn));
      expect(predictTool).toContain(partnerWifiUnknown(fn));
    }
  });

  test("its page is one of many that say the same, so search needn't list it", () => {
    const facts = {
      observedTotal: 0,
      prediction: null,
      typeRule: { probability: null, label: "", aircraft: "whose", partner: true },
    } as unknown as FlightFacts;
    expect(answersNothingOwn(facts)).toBe(true);
  });
});

describe("a plane that a look-up finds for the day", () => {
  const found = (tail: string, model: string) =>
    setAssignmentFetcher(async () => [
      {
        tail_number: tail,
        aircraft_model: model,
        // Noon UTC, so it leaves Frankfurt on the day asked at any hour of the run.
        departure_time: utc(`${SOON}T12:00:00Z`),
        arrival_time: utc(`${SOON}T20:00:00Z`),
        origin: "FRA",
        destination: "IAD",
      },
    ]);
  const ask = (fn: string) =>
    jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${SOON}`, UA_HOST);

  test("a partner's is named, with whose flight it is", async () => {
    found(PARTNER_PLANE, "Airbus A350-941");
    const body = await ask("UA8839");
    expect(body).toMatchObject({ hasStarlink: null, confidence: "type" });
    expect(body).not.toHaveProperty("prediction");
    expect(body.message).toContain(
      `UA8839 is scheduled on ${PARTNER_PLANE}, an aircraft we don't hold as having Starlink.`
    );
    expect(body.message).toContain(partnerWifiUnknown("UA8839"));
  });

  test("one of United's own answers for itself", async () => {
    found(E175, "Embraer E175LR");
    expect(await ask("UA8839")).toMatchObject({ hasStarlink: true });
    found(B737, "Boeing 737 MAX 9");
    const body = await ask("UA8840");
    expect(body).toHaveProperty("prediction");
    expect(JSON.stringify(body)).not.toContain("partner airline");
  });

  test("one of United's own whose Wi-Fi we haven't read gets the page's odds on the hub", async () => {
    const at = utc(`${SOON}T20:00:00Z`);
    const row = {
      flight_number: "UA8145",
      departure_airport: "DEN",
      arrival_airport: "GEG",
      departure_time: at,
      arrival_time: at + 7200,
    };
    addFleet(db, "N37599", "unknown", { aircraftType: "Boeing 737 MAX 9" });
    logFlightAssignments(db, "UA", "N37599", [row], now, now, "lookup");
    const query = `flight_number=UA8145&date=${SOON}`;
    const hub = await jsonOf(app, `/api/check-any-flight?${query}`, HUB_HOST);
    const own = await jsonOf(app, `/api/check-flight?${query}`, UA_HOST);
    expect(own.prediction.probability).toBeGreaterThan(0);
    expect(hub.probability).toBe(own.prediction.probability);
    expect(hub.reason).not.toContain("partner");
  });

  test("a busy look-up promises no estimate where there is none", async () => {
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("shed: budget");
    });
    const { text } = await mcpTool(app, UA_HOST, "check_flight", {
      flight_number: "UA6533",
      date: SOON,
    });
    const api = await jsonOf(app, `/api/check-flight?flight_number=UA6533&date=${SOON}`, UA_HOST);
    for (const words of [text, api.message]) {
      expect(words).toContain("Live assignment lookup is busy. ");
      expect(words).not.toContain("our estimate");
    }
    const priced = await jsonOf(
      app,
      `/api/check-flight?flight_number=UA5212&date=${SOON}`,
      UA_HOST
    );
    expect(priced.message).toContain("busy; showing our estimate.");
  });

  test("a partner's outweighs a charter that United flew before", async () => {
    flown("UA8143", E175);
    expect(await ask("UA8143")).toHaveProperty("prediction");
    app = createApp(db);
    found(PARTNER_PLANE, "Airbus A330-343");
    const body = await ask("UA8143");
    expect(body).not.toHaveProperty("prediction");
    expect(body.message).toContain(`UA8143 is scheduled on ${PARTNER_PLANE}`);
    expect(body.message).toContain(partnerWifiUnknown("UA8143"));
  });
});

describe("a partner's flight that a look-up logged", () => {
  const reader = () => createReaderFactory(db)("UA");
  // On two days, as a regular nonstop is: the planner times those.
  beforeEach(() => {
    for (const day of [2, 3]) flown("UA8839", PARTNER_PLANE, day);
  });

  test("the route's board gives it no odds", () => {
    const board = buildRouteFlightBoard(AIRLINES.UA, reader(), "DEN", "GEG");
    const row = board.flights.find((f) => f.flight_number === "UA8839");
    expect(row).toMatchObject({ probability: null, odds_label: "Depends on aircraft" });
    expect(board.flights.find((f) => f.flight_number === "UA5212")?.probability).toBeNumber();
  });

  test("the assistants' route list and the planner leave it out", () => {
    const numbers = predictRoute(reader(), "DEN", "GEG").flights.map((f) => f.flight_number);
    expect(numbers).toContain("UA5212");
    expect(numbers).not.toContain("UA8839");
    expect(JSON.stringify(planItinerary(reader(), "DEN", "GEG"))).not.toContain("UA8839");
  });
});
