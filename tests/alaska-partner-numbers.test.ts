/**
 * Alaska sells partners' flights under numbers of its own: AS4618 is on
 * American's plane. The regional yes is only for the blocks its regional jets
 * fly (partner-numbers.ts, with the sources). Every surface says of the others
 * that a partner flies them, or may, and promises nothing, unless our records
 * hold one of Alaska's own planes on the number.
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
import { isPartnerNumber, partnerWifi, partnerWifiUnknown } from "../src/airlines/partner-numbers";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { logFlightAssignments } from "../src/database/assignment-log";
import { utcDay } from "../src/database/chart-bounds";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const DATE = utcDay((now + 13 * DAY) * 1000);
const E175 = "N651QX";
const B737 = "N801AK";
const PROMISE = /\d%|Yes\b|every aircraft|\d+ days? before departure|the share of the aircraft/;

const regional = AIRLINES.AS.subfleets.find((s) => s.key === "horizon");
if (!regional) throw new Error("Alaska's regional band is gone");

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => setSystemTime(new Date(now * 1000)));
afterAll(() => setSystemTime());
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  addFleet(db, E175, "confirmed", {
    airline: "AS",
    aircraftType: "E175",
    verifiedWifi: "Starlink",
  });
  addPlane(db, E175, "Starlink", { airline: "AS", aircraft: "E175" });
  addFleet(db, B737, "negative", { airline: "AS", aircraftType: "Boeing 737 MAX 8" });
  // The number Alaska's jets fly daily, so the store isn't empty.
  flown("AS2304", E175);
  app = createApp(db);
});
afterEach(() => db.close());

/** A departure two days ago, on the tail if any, and its line in the routes. */
function flown(fn: string, tail: string | null): void {
  const at = now - 2 * DAY;
  const leg = { departure_airport: "SEA", arrival_airport: "GEG" };
  const row = { flight_number: fn, ...leg, departure_time: at, arrival_time: at + 3600 };
  if (tail) logFlightAssignments(db, "AS", tail, [row], now, now, "lookup");
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, 'SEA', 'GEG', 3600, ?, ?, 3)`
  ).run(fn, at, at);
}

/** What each surface says of a flight number, by name. */
async function said(fn: string): Promise<Record<string, string>> {
  const query = `flight_number=${fn}&date=${DATE}`;
  const read = async (path: string, host = AS_HOST) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status).toBe(200);
    return text;
  };
  const words = async (path: string) => {
    const html = await read(path);
    return readableText(html.slice(html.indexOf("</h1>")))
      .replace(/<script.*?<\/script>|<[^>]*>/gs, " ")
      .replace(/\s+/g, " ");
  };
  const tool = async (host: string, name: string, args: object) =>
    (await mcpTool(app, host, name, { flight_number: fn, ...args })).text.split("\n")[0];
  return {
    page: await words(`/check-flight/${fn}`),
    dated: await words(`/check-flight/${fn}/${DATE}`),
    api: await read(`/api/check-flight?${query}`),
    any: await read(`/api/check-any-flight?${query}`, HUB_HOST),
    predict: await read(`/api/predict-flight?flight_number=${fn}`),
    calendar: (await read(`/cal/${fn}/${DATE}.ics`)).replace(/\r\n[ \t]/g, ""),
    checkTool: await tool(AS_HOST, "check_flight", { date: DATE }),
    predictTool: await tool(AS_HOST, "predict_flight_starlink", {}),
    hubTool: await tool(HUB_HOST, "check_flight", { date: DATE }),
  };
}

describe("the blocks", () => {
  test("Alaska's own regional numbers are the two its jets fly, and no other", () => {
    const own = (n: number) => (n >= 2000 && n <= 2599) || (n >= 3000 && n <= 3499);
    for (let n = 1; n <= 9999; n++) {
      const fn = `AS${n}`;
      expect([fn, regional.match(fn)]).toEqual([fn, own(n)]);
      expect([fn, isPartnerNumber(fn)]).toEqual([fn, n >= 2000 && n <= 8999 && !own(n)]);
    }
  });

  test("the hint printed beside the band names the blocks that it matches", () => {
    const blocks = [...regional.flightNumberHint.matchAll(/AS(\d+)-(\d+)/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    for (let n = 1; n <= 9999; n++) {
      const printed = blocks.some(([from, to]) => n >= from && n <= to);
      expect([n, printed]).toEqual([n, regional.match(`AS${n}`)]);
    }
  });
});

describe("a number none of our records show", () => {
  test.each([
    ["AS4618", "AS4000 to AS8999 are mostly flights that partner airlines fly"],
    ["AS6143", "AS4000 to AS8999 are mostly flights that partner airlines fly"],
    ["AS2700", "A partner airline may fly AS2700"],
    ["AS3700", "A partner airline may fly AS3700"],
  ])("%s: every surface says whose flight it is, and promises nothing", async (fn, whose) => {
    const why = `${whose}, and we can't tell which Wi-Fi a partner's plane has. Your booking names the airline that flies it.`;
    expect(partnerWifiUnknown(fn)).toBe(why);
    for (const [surface, text] of Object.entries(await said(fn))) {
      expect([surface, text.replaceAll("\\,", ",")]).toEqual([
        surface,
        expect.stringContaining(why),
      ]);
      expect([surface, text]).toEqual([surface, expect.not.stringMatching(PROMISE)]);
    }
  });

  test("the answers keep their shape, and carry no odds", async () => {
    const q = `flight_number=AS4618&date=${DATE}`;
    const api = await jsonOf(app, `/api/check-flight?${q}`, AS_HOST);
    expect(api).toEqual({
      hasStarlink: null,
      confidence: "type",
      message: partnerWifiUnknown("AS4618"),
      flights: [],
    });
    const any = await jsonOf(app, `/api/check-any-flight?${q}`, HUB_HOST);
    expect(any).toMatchObject({ hasStarlink: null, confidence: "type", flights: [] });
    expect(any).not.toHaveProperty("probability");
    const predict = await jsonOf(app, "/api/predict-flight?flight_number=AS4618", AS_HOST);
    expect(predict).not.toHaveProperty("probability");
  });

  test("its calendar entry and its card don't say that we'll know later", async () => {
    const { dated, calendar } = await said("AS4618");
    expect(calendar).toContain("SUMMARY:AS4618 · Starlink unknown");
    expect(dated).toContain("Not sure about AS4618 on");
    expect(dated).not.toContain("Not sure yet");
    expect(dated).not.toContain("Add this flight to your calendar");
  });
});

test.each(["AS2000", "AS2304", "AS2599", "AS3000", "AS3499"])(
  "%s, one of Alaska's own, keeps its yes everywhere",
  async (fn) => {
    flown(fn, E175);
    const { page, dated, calendar, ...rest } = await said(fn);
    expect(page).toContain(`Yes: ${fn}`);
    expect(dated).toContain(`Yes — every aircraft that flies ${fn} has Starlink`);
    expect(calendar).toContain("Starlink ✅ on every aircraft that flies it");
    for (const [surface, text] of Object.entries(rest)) {
      expect([surface, text]).toEqual([
        surface,
        expect.stringMatching(/Yes: every regional E175 aircraft \([^)]*\) has Starlink/),
      ]);
      expect([surface, text]).toEqual([surface, expect.not.stringContaining("%")]);
    }
  }
);

describe("a number of a partner's block that our records show", () => {
  test.each(["AS2650", "AS5000"])("%s on Alaska's own E175 keeps the yes", async (fn) => {
    flown(fn, E175);
    const { api, dated, checkTool } = await said(fn);
    expect(JSON.parse(api)).toMatchObject({ prediction: { probability: 1 } });
    expect(dated).toContain(`Yes — every aircraft that flies ${fn} has Starlink`);
    expect(checkTool).toContain("Yes: every regional E175 aircraft");
  });

  test("the page of one on Alaska's own E175 doesn't ask whose flight it is", async () => {
    flown("AS2650", E175);
    for (const path of ["/check-flight/AS2650", `/check-flight/AS2650/${DATE}`]) {
      const { text } = await bodyOf(app, path, AS_HOST);
      expect(readableText(text)).not.toContain("partner airline");
    }
  });

  test("on Hawaiian's A330 it gets no yes for other days", async () => {
    const at = now - 2 * DAY;
    addFleet(db, "N380HA", "confirmed", {
      airline: "HA",
      aircraftType: "Airbus A330-243",
      verifiedWifi: "Starlink",
    });
    logFlightAssignments(
      db,
      "HA",
      "N380HA",
      [
        {
          flight_number: "AS3992",
          departure_airport: "PPG",
          arrival_airport: "HNL",
          departure_time: at,
          arrival_time: at + 6 * 3600,
        },
      ],
      now,
      now,
      "poll"
    );
    const body = JSON.parse((await said("AS3992")).api);
    expect(body).not.toHaveProperty("prediction");
    expect(body.message).toBe(partnerWifiUnknown("AS3992"));
  });

  test("on Alaska's own 737 it gets no regional yes", async () => {
    flown("AS5000", B737);
    const body = JSON.parse((await said("AS5000")).api);
    expect(body.prediction?.probability ?? 0).toBeLessThan(1);
    expect(body.message).not.toContain("every regional E175 aircraft");
  });

  test.each(["N801AC", null])("on a partner's plane (%p) it promises nothing", async (tail) => {
    flown("AS4618", tail);
    for (const [surface, text] of Object.entries(await said("AS4618"))) {
      expect([surface, text]).toEqual([surface, expect.not.stringMatching(PROMISE)]);
    }
  });

  test("the undated page's search description says so too", async () => {
    flown("AS4618", null);
    const { text } = await bodyOf(app, "/check-flight/AS4618", AS_HOST);
    const says = `<meta name="description" content="${partnerWifi("AS4618")}"`;
    expect(readableText(text)).toContain(says);
  });
});
