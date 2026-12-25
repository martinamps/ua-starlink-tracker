/**
 * "Did it have Starlink?" on a flown flight: who can answer, what a row
 * keeps, what the page shows back, and that no answer of ours moves with it.
 * The flown flights are three days back (tests/fixtures/flown-flights.ts), so
 * every leg is past its arrival; a fresh Alaska flight sits on each side of
 * the two-hour mark. No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { flownReportCounts } from "../src/database/flown-reports";
import { COUNTERS, metrics } from "../src/observability/metrics";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import type { RequestContext } from "../src/server/context";
import {
  REPORTS_PER_ADDRESS_PER_DAY,
  REPORTS_PER_LEG,
  REPORTS_PER_SITE_PER_DAY,
  type ReportLeg,
  createFlownReportHandler,
  parseReportLine,
  reportLegs,
} from "../src/server/flown-report";
import { type FlownCases, isoDay, seedFlownFlights } from "./fixtures/flown-flights";
import { addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const now = Math.floor(Date.now() / 1000);
const BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

let db: Database;
let app: ReturnType<typeof createApp>;
let cases: FlownCases;
/** Alaska flights on the answer card's path (no flown answer there). */
let landed: string;
let justLanded: string;
/** Ten days past arrival: the log's week is over, the two weeks are not. */
let pruned: string;

function alaskaLeg(
  fn: string,
  tail: string,
  arrivedAgo: number,
  table: "flight_assignment_log" | "flown_assignments" = "flight_assignment_log"
): string {
  const arrival = now - arrivedAgo;
  const dep = arrival - 2.5 * HOUR;
  const date = isoDay(dep - 8 * HOUR);
  db.query(
    `INSERT INTO ${table}
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('AS', ?, ?, 'SEA', 'SAN', ?, 1, ?, ?, ?, ?)`
  ).run(fn, date, tail, dep, arrival, dep - 86400, dep - 600);
  db.query("UPDATE flight_assignment_log SET departed_at = ? WHERE flight_number = ?").run(
    dep + 600,
    fn
  );
  // The week-old log moves to flown_assignments; upcoming_flights is long gone.
  if (table === "flown_assignments") return date;
  db.query(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
        arrival_time, last_updated, airline)
     VALUES (?, ?, 'SEA', 'SAN', ?, ?, ?, 'AS')`
  ).run(tail, fn, dep, arrival, now - 600);
  return date;
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const code of ["UA", "AS"]) {
    db.query("INSERT INTO meta (key, value) VALUES (?, ?)").run(
      `${code}:lastUpdated`,
      new Date((now - HOUR) * 1000).toISOString()
    );
  }
  cases = seedFlownFlights(db, now);
  addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-900" });
  addPlane(db, "N645AS", "Starlink", { airline: "AS", aircraft: "737-900" });
  landed = alaskaLeg("AS118", "N644AS", 3 * HOUR);
  justLanded = alaskaLeg("AS120", "N645AS", 1 * HOUR);
  pruned = alaskaLeg("AS122", "N644AS", 10 * 86400, "flown_assignments");
  app = createApp(db);
});
afterAll(() => setAssignmentFetcher(null));

let restore: Array<() => void> = [];
afterEach(() => {
  for (const r of restore) r();
  restore = [];
});

async function page(path: string, host = UA): Promise<string> {
  const res = await app.dispatch(req(path, host));
  expect(res.status).toBe(200);
  return res.text();
}

const block = (html: string) =>
  html.match(/<section id="flown-reports"[\s\S]*?<\/section>/)?.[0] ?? "";
const keys = (html: string) =>
  [...block(html).matchAll(/data-flown-report="([^"]+)"/g)].map((m) => m[1]);

/** A tap as our page's script sends it, from `ip`. */
function tap(line: string, ip: string, host = UA, headers: Record<string, string> = {}) {
  return app.dispatch(
    req("/static/flown/report", host, {
      method: "POST",
      body: line,
      headers: {
        "content-type": "text/plain",
        "user-agent": BROWSER,
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
        ...headers,
      },
    })
  );
}

const rows = () =>
  db.query("SELECT * FROM flown_reports ORDER BY id").all() as Record<string, unknown>[];

describe("the buttons on a dated page", () => {
  test("a flown United flight asks about the plane the page named", async () => {
    const html = await page(`/check-flight/UA4775/${cases.date}`);
    expect(keys(html)).toEqual([`UA4775 ${cases.date} CPR - -`]);
    const text = readableText(block(html));
    expect(text).toContain("It had Starlink");
    expect(text).toContain("It didn't");
    // Beside the answer, never inside it.
    const flownAt = html.indexOf('id="flown-answer"');
    expect(flownAt).toBeGreaterThan(-1);
    expect(html.indexOf('id="flown-reports"')).toBeGreaterThan(flownAt);
    expect(block(html)).not.toContain('id="flight-answer"');
  });

  test("each leg of a multi-leg day gets its own question, and a scoped page only its leg", async () => {
    const all = await page(`/check-flight/UA1234/${cases.date}`);
    expect(keys(all)).toEqual([`UA1234 ${cases.date} ORD - -`, `UA1234 ${cases.date} DEN - -`]);
    const one = await page(`/check-flight/UA1234/${cases.date}?origin=DEN&destination=SFO`);
    expect(keys(one)).toEqual([`UA1234 ${cases.date} DEN DEN SFO`]);
  });

  test("Alaska's answer card gets them two hours after arrival, not before", async () => {
    expect(keys(await page(`/check-flight/AS118/${landed}`, AS))).toEqual([
      `AS118 ${landed} SEA - -`,
    ]);
    expect(block(await page(`/check-flight/AS120/${justLanded}`, AS))).toBe("");
  });

  test("Alaska's go after the assignment log's week, with the answer card's legs", async () => {
    // The card names no plane once the log has moved on, so there is no leg to ask about.
    expect(block(await page(`/check-flight/AS122/${pruned}`, AS))).toBe("");
  });

  test("an undated page and a flight with no logged plane carry no block", async () => {
    expect(block(await page("/check-flight/UA4775"))).toBe("");
    expect(block(await page(`/check-flight/UA9876/${cases.date}`))).toBe("");
  });

  test("the hub has no flight pages and takes no answer", async () => {
    const res = await tap(`had UA4775 ${cases.date} CPR - -`, "203.0.113.200", HUB);
    expect(res.status).toBe(204);
    expect(rows()).toHaveLength(0);
  });
});

describe("a tap", () => {
  test("keeps the flight, the leg, the plane we named and the answer, and nothing about who sent it", async () => {
    const res = await tap(`had UA4775 ${cases.date} CPR - -`, "203.0.113.1");
    expect(res.status).toBe(202);
    const [row] = rows();
    expect(row).toEqual({
      id: expect.any(Number),
      airline: "UA",
      flight_number: "UA4775",
      dep_date: cases.date,
      origin: "CPR",
      destination: expect.any(String),
      tail_number: "N301ZZ",
      our_answer: "yes",
      said: "had",
      reported_hour: expect.any(Number),
    });
    expect((row.reported_hour as number) % 3600).toBe(0);
    expect(JSON.stringify(rows())).not.toContain("203.0.113");
    expect(JSON.stringify(rows())).not.toContain("Mozilla");
  });

  test("shows back as a count marked as travellers' word", async () => {
    const text = readableText(block(await page(`/check-flight/UA4775/${cases.date}`)));
    expect(text).toContain("1 traveller said it had Starlink.");
    expect(text).toContain("not checked by us");
  });

  test("one answer per leg from one address; another address is heard", async () => {
    // A 202 says the address's answer is held, so the page thanks it.
    expect((await tap(`didnt UA4775 ${cases.date} CPR - -`, "203.0.113.1")).status).toBe(202);
    expect(rows()).toHaveLength(1);
    expect((await tap(`didnt UA4775 ${cases.date} CPR - -`, "203.0.113.2")).status).toBe(202);
    expect(rows()).toHaveLength(2);
    const text = readableText(block(await page(`/check-flight/UA4775/${cases.date}`)));
    expect(text).toContain("1 traveller said it had Starlink; 1 said it didn't.");
  });

  test("is refused unless our page's script sent it from a browser", async () => {
    const before = rows().length;
    const line = `had UA1234 ${cases.date} ORD - -`;
    await tap(line, "203.0.113.3", UA, { "sec-fetch-site": "cross-site" });
    await tap(line, "203.0.113.4", UA, { "sec-fetch-site": "" });
    await tap(line, "203.0.113.5", UA, { "user-agent": "curl/8.0" });
    await tap(line, "203.0.113.6", UA, { "user-agent": `${BROWSER} ua-starlink-live-check` });
    expect(rows()).toHaveLength(before);
    const get = await app.dispatch(req("/static/flown/report", UA));
    expect(get.status).toBe(405);
  });

  test("takes nothing the page doesn't name: other text, another airport, a leg not yet open", async () => {
    const before = rows().length;
    for (const line of [
      `maybe UA1234 ${cases.date} ORD - -`,
      `had UA1234 ${cases.date} ORD - - extra`,
      `had UA1234 ${cases.date} ORD`,
      `had ua1234 ${cases.date} ORD - -`,
      `had UA1234 ${cases.date} LAX - -`,
      `had UA9876 ${cases.date} ORD - -`,
      `had AS120 ${justLanded} SEA - -`,
      `had UA1234 ${cases.date} ORD${" ".repeat(60)} - -`,
    ]) {
      const res = await tap(line, "203.0.113.7", line.startsWith("had AS") ? AS : UA);
      expect(res.status).toBe(204);
    }
    expect(rows()).toHaveLength(before);
  });

  test("never moves the flight's answer, its API body or its assistant answer", async () => {
    const api = `/api/check-flight?flight_number=UA1234&date=${cases.date}`;
    const mcp = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_flight", arguments: { flight_number: "UA1234", date: cases.date } },
    };
    const ask = async () => {
      const a = await (await app.dispatch(req(api, UA))).text();
      const m = await (
        await app.dispatch(
          req("/mcp", UA, {
            method: "POST",
            body: JSON.stringify(mcp),
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
          })
        )
      ).text();
      const html = await page(`/check-flight/UA1234/${cases.date}`);
      const answer = html.match(/<section id="flown-answer"[\s\S]*?<\/section>/)?.[0];
      return { a, m, answer };
    };
    const before = await ask();
    for (let i = 0; i < 6; i++) {
      await tap(`didnt UA1234 ${cases.date} ORD - -`, `198.51.100.${i + 1}`);
    }
    expect(flownReportCounts(db, "UA", "UA1234", cases.date).get("ORD")?.didnt).toBe(6);
    expect(await ask()).toEqual(before);
  });

  test("is counted with the site and fixed words only", async () => {
    const spy = spyOn(metrics, "increment");
    restore.push(() => spy.mockRestore());
    // Bun hands back a spy another file left on increment, with every call
    // since its last clear: this file's earlier taps among them.
    spy.mockClear();
    await tap(`had UA1234 ${cases.date} DEN - -`, "198.51.100.50");
    await tap(`had UA1234 ${cases.date} DEN - -`, "198.51.100.50");
    await tap("had nonsense", "198.51.100.51");
    const calls = spy.mock.calls.filter(([name]) => name === COUNTERS.FLOWN_REPORT);
    expect(calls.map(([, tags]) => tags)).toEqual([
      { airline: "united", action: "had", outcome: "stored", answer: "no" },
      { airline: "united", action: "had", outcome: "duplicate", answer: "none" },
      { airline: "united", action: "other", outcome: "invalid", answer: "none" },
    ]);
  });
});

describe("what a tap can cost", () => {
  test("taps on a leg that isn't open stop at the page meter, like the page itself", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < API_RATE_LIMIT + 1; i++) {
      statuses.push((await tap(`had UA1234 ${cases.date} LAX - -`, "198.51.100.200")).status);
    }
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.filter((s) => s !== 429).length).toBeLessThanOrEqual(API_RATE_LIMIT);
    expect(rows().filter((r) => r.origin === "LAX")).toHaveLength(0);
  });

  test("a full leg shows no buttons and says its count stops there", async () => {
    const insert = db.query(
      `INSERT INTO flown_reports
         (airline, flight_number, dep_date, origin, destination, tail_number, our_answer, said, reported_hour)
       VALUES ('AS', 'AS118', ?, 'SEA', 'SAN', 'N644AS', 'yes', 'had', ?)`
    );
    for (let i = 0; i < REPORTS_PER_LEG; i++) insert.run(landed, Math.floor(now / 3600) * 3600);
    const html = await page(`/check-flight/AS118/${landed}`, AS);
    expect(keys(html)).toEqual([]);
    expect(readableText(block(html))).toContain(`We keep the first ${REPORTS_PER_LEG}.`);
  });
});

describe("the limits, on a stand-in page", () => {
  const leg = (origin: string, counts = { had: 0, didnt: 0 }): ReportLeg => ({
    origin,
    destination: "SFO",
    tail: "N1ZZ",
    answer: "yes",
    arrival: now - 3 * HOUR,
    open: true,
    counts,
  });

  const flown = isoDay(now - 3 * 86400);
  let pagesWorkedOut = 0;

  function standIn(store: Database, legCounts = { had: 0, didnt: 0 }) {
    const handler = createFlownReportHandler(store, async (_ctx, fn) => {
      pagesWorkedOut++;
      return { airline: "UA", legs: [leg(fn.endsWith("9") ? "XXX" : "ORD", legCounts)] };
    });
    return (fn: string, ip: string, date = flown) =>
      handler({
        req: new Request("http://x/static/flown/report", {
          method: "POST",
          body: `had ${fn} ${date} ORD - -`,
          headers: { "user-agent": BROWSER, "sec-fetch-site": "same-origin" },
        }),
        url: new URL(`https://${UA}/static/flown/report`),
        ip,
        site: SITES.united,
        tenant: { code: "UA" },
      } as unknown as RequestContext);
  }
  const count = (store: Database) =>
    (store.query("SELECT COUNT(*) AS n FROM flown_reports").get() as { n: number }).n;

  test(`one address is heard ${REPORTS_PER_ADDRESS_PER_DAY} times a day`, async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    for (let i = 0; i < REPORTS_PER_ADDRESS_PER_DAY + 5; i++)
      await send(`UA${100 + i * 10}`, "192.0.2.1");
    expect(count(store)).toBe(REPORTS_PER_ADDRESS_PER_DAY);
  });

  test("an IPv6 /64 is one address", async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    await send("UA100", "2001:db8:1:2::1");
    await send("UA100", "2001:db8:1:2::ffff");
    expect(count(store)).toBe(1);
  });

  test(`a leg keeps ${REPORTS_PER_LEG} answers, so its shown count stops there`, async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    for (let i = 0; i < REPORTS_PER_LEG + 5; i++) await send("UA100", `192.0.2.${i + 10}`);
    expect(count(store)).toBe(REPORTS_PER_LEG);
  });

  test("taps sent together are held to the same limits", async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    await Promise.all([send("UA100", "192.0.2.2"), send("UA100", "192.0.2.2")]);
    expect(count(store)).toBe(1);
    await Promise.all(
      Array.from({ length: REPORTS_PER_LEG + 5 }, (_, i) => send("UA101", `198.18.0.${i + 1}`))
    );
    expect(
      (
        store
          .query("SELECT COUNT(*) AS n FROM flown_reports WHERE flight_number = 'UA101'")
          .get() as {
          n: number;
        }
      ).n
    ).toBe(REPORTS_PER_LEG);
  });

  test("a tap that reached the page keeps its place in the day, stored or not", async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    pagesWorkedOut = 0;
    for (let i = 0; i < 200; i++) await send(`UA${200 + i}9`, "192.0.2.3");
    expect(pagesWorkedOut).toBe(REPORTS_PER_ADDRESS_PER_DAY);
    await send("UA300", "192.0.2.3");
    expect(count(store)).toBe(0);
  });

  test("a date no leg could be open on never reaches the page", async () => {
    const store = makeFreshDb();
    const send = standIn(store);
    pagesWorkedOut = 0;
    for (const date of [
      isoDay(now - 20 * 86400),
      isoDay(now + 3 * 86400),
      "2026-02-31",
      "2025-06-01",
    ]) {
      expect((await send("UA100", "192.0.2.6", date)).status).toBe(204);
    }
    expect(pagesWorkedOut).toBe(0);
    expect((await send("UA100", "192.0.2.6")).status).toBe(202);
  });

  test("a store that can't be read answers 204, not 500", async () => {
    const store = makeFreshDb();
    store.run("DROP TABLE flown_reports");
    const res = await standIn(store)("UA100", "192.0.2.7");
    expect(res.status).toBe(204);
  });

  test(`a site keeps ${REPORTS_PER_SITE_PER_DAY} answers a day`, async () => {
    const store = makeFreshDb();
    const insert = store.query(
      `INSERT INTO flown_reports
         (airline, flight_number, dep_date, origin, destination, tail_number, our_answer, said, reported_hour)
       VALUES ('UA', 'UA1', '2026-11-30', 'ORD', 'SFO', 'N1ZZ', 'yes', 'had', ?)`
    );
    for (let i = 0; i < REPORTS_PER_SITE_PER_DAY; i++) insert.run(Math.floor(now / 3600) * 3600);
    await standIn(store)("UA100", "192.0.2.4");
    expect(count(store)).toBe(REPORTS_PER_SITE_PER_DAY);
  });

  test("a leg the page doesn't name is closed", async () => {
    const store = makeFreshDb();
    await standIn(store)("UA109", "192.0.2.5");
    expect(count(store)).toBe(0);
  });
});

describe("the pieces", () => {
  test("a line is six words of fixed shape", () => {
    expect(parseReportLine("had UA1 2026-11-30 SFO - -")).toEqual({
      said: "had",
      flightNumber: "UA1",
      date: "2026-11-30",
      origin: "SFO",
      scope: { origin: null, destination: null },
    });
    expect(parseReportLine("didnt AS118 2026-11-30 SEA SEA SAN")?.scope).toEqual({
      origin: "SEA",
      destination: "SAN",
    });
    for (const bad of [
      null,
      "",
      "had UA1 2026-11-30 SFO -",
      "had UA1 30-11-2026 SFO - -",
      "had UA1 2026-11-30 sfo - -",
      "had UA1 2026-11-30 SFO KSFO -",
      "yes UA1 2026-11-30 SFO - -",
    ]) {
      expect(parseReportLine(bad)).toBeNull();
    }
  });

  test("a leg opens two hours after its arrival, once it has left, and closes after two weeks; its count stays", () => {
    const named = [{ origin: "SFO", destination: "EWR", tail: "N1ZZ", answer: "yes" as const }];
    const row = (arrival: number, departed_at: number | null = arrival - 5 * HOUR) => ({
      airline: "UA",
      flight_number: "UA1",
      dep_date: "2026-11-30",
      departure_airport: "KSFO",
      arrival_airport: "KEWR",
      tail_number: "N1ZZ",
      starlink: 1,
      departure_time: arrival - 5 * HOUR,
      arrival_time: arrival,
      first_seen: arrival - 30 * HOUR,
      last_seen: arrival - 6 * HOUR,
      departed_at,
    });
    const none = new Map();
    expect(reportLegs(named, [row(now - 1.9 * HOUR)], none, now)).toEqual([]);
    expect(reportLegs(named, [row(now - 2 * HOUR)], none, now)[0]?.open).toBe(true);
    // Not known to have left: a late flight may still be at the gate, for a day.
    expect(reportLegs(named, [row(now - 2 * HOUR, null)], none, now)).toEqual([]);
    expect(reportLegs(named, [row(now - 23 * HOUR, null)], none, now)).toEqual([]);
    expect(reportLegs(named, [row(now - 24 * HOUR, null)], none, now)[0]?.open).toBe(true);
    expect(reportLegs(named, [row(now - 15 * 86400)], none, now)).toEqual([]);
    const counted = new Map([["SFO", { had: 2, didnt: 0 }]]);
    expect(reportLegs(named, [row(now - 15 * 86400)], counted, now)[0]).toMatchObject({
      open: false,
      counts: { had: 2, didnt: 0 },
    });
    expect(reportLegs(named, [], none, now)).toEqual([]);
  });
});
