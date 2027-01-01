/**
 * The hub's flight-by-flight route page: /routes/{origin}-{destination} on the
 * multi-airline host, each airline's nonstops on the pair in one list, every
 * row with the answer its airline's own route board gives.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { clockMinutes, hubRouteAirlines } from "../src/api/hub-route-board";
import { oddsCell, rowAircraft } from "../src/components/route-flights-copy";
import { noStarlinkPlaneSeen } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { DAY_SEC, isoDateDaysAgo, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { unusedDateNote } from "../src/utils/board-date";
import {
  addFleet,
  addFlight,
  addPlane,
  elementAttrs,
  makeFreshDb,
  readableText,
  req,
} from "./helpers";

const HUB = SITES.airline.canonicalHost;
const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;

const now = unixNow();
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

let db: Database;
let app: ReturnType<typeof createApp>;

function log(airline: string, fn: string, tail: string, dep: number, pair = ["SFO", "ORD"]) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  ).run(
    airline,
    fn,
    departureLocalDate(pair[0], dep),
    pair[0],
    pair[1],
    tail,
    dep,
    dep + 4 * 3600,
    now,
    now
  );
}

function route(fn: string, o: string, d: string) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 15000, ?, ?, 5)`
  ).run(fn, o, d, now - 9 * DAY_SEC, now - 3600);
}

const page = (path: string, host = HUB) =>
  app.dispatch(
    req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
  );

async function routeBoard(host: string, o: string, d: string) {
  const r = await app.dispatch(req(`/api/route-flights?origin=${o}&destination=${d}`, host));
  return r.json();
}

beforeAll(() => {
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Airbus A321-271NX" });
  addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
  addPlane(db, "N644AS", "Starlink", { airline: "AS", aircraft: "737-700" });
  addFleet(db, "N644AS", "confirmed", { airline: "AS", aircraftType: "737-700" });
  addFleet(db, "N655AS", "negative", { airline: "AS", aircraftType: "737-800" });
  // UA100 on the Starlink A321neo five days running, assigned again tomorrow.
  for (const d of [-7, -6, -5, -4, -3]) log("UA", "UA100", "N111UA", at(d));
  log("UA", "UA100", "N111UA", at(1));
  addFlight(db, "N111UA", "UA100", "SFO", at(1), { arrivalAirport: "ORD", lastUpdated: now });
  // UA200 later in the day on the 757.
  for (const d of [-6, -5, -4, -3]) log("UA", "UA200", "N222UA", at(d, 20));
  // Alaska's own flight on the pair.
  log("AS", "AS999", "N644AS", at(-3, 16));
  log("AS", "AS999", "N644AS", at(-2, 16));
  addFlight(db, "N644AS", "AS999", "SFO", at(1, 16), {
    arrivalAirport: "ORD",
    airline: "AS",
    lastUpdated: now,
  });
  route("UA100", "SFO", "ORD");
  route("UA200", "SFO", "ORD");
  route("AS999", "SFO", "ORD");
  // A pair that only the route cache remembers: served, but nothing this week.
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('UA900', 'SFO', 'BOS', 20000, ?, ?, 3)`
  ).run(now - 80 * DAY_SEC, now - 70 * DAY_SEC);
  app = createApp(db);
});

describe("hub /routes/{origin}-{destination}", () => {
  test("lists each airline's nonstops in one table", async () => {
    const res = await page("/routes/SFO-ORD");
    expect(res.status).toBe(200);
    const html = await res.text();
    const text = readableText(html);
    for (const fn of ["UA100", "UA200", "AS999"]) expect(text).toContain(fn);
    expect(text).toContain("United");
    expect(text).toContain("Alaska");
    expect(html).toContain(
      '<link rel="canonical" href="https://airlinestarlinktracker.com/routes/SFO-ORD"'
    );
  });

  test("each row's answer is its airline's own route board's", async () => {
    const html = await (await page("/routes/SFO-ORD")).text();
    for (const [host, airline] of [
      [UA, "UA"],
      [AS_HOST, "AS"],
    ] as const) {
      const board = await routeBoard(host, "SFO", "ORD");
      expect(board.flights.length).toBeGreaterThan(0);
      for (const f of board.flights) {
        expect(f.flight_number.startsWith(airline)).toBe(true);
        const row = html.slice(html.indexOf(`>${f.flight_number}<`));
        const cell = row.slice(0, row.indexOf("</tr>"));
        expect(readableText(cell)).toContain(oddsCell(f));
        if (f.departure_label) expect(readableText(cell)).toContain(f.departure_label);
        expect(readableText(cell)).toContain(rowAircraft(f).join(", ") || "—");
      }
    }
  });

  test("each airline's source is named, the swap caveat said once", async () => {
    const text = readableText(await (await page("/routes/SFO-ORD")).text())
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ");
    expect(text).toMatch(/United: Odds come from [^.]+\./);
    expect(text).toMatch(/Alaska: Odds come from [^.]+\./);
    expect(text.split("Planes can be swapped before departure.").length).toBe(2);
  });

  test("the clock line names the origin's city beside its code", async () => {
    const text = readableText(await (await page("/routes/SFO-ORD")).text()).replace(
      /<!-- -->/g,
      ""
    );
    expect(text).toContain("Times local to San Francisco (SFO).");
    expect(text).not.toContain("Times local to SFO.");
  });

  test("the route-flights answer adds origin_city and keeps every earlier key", async () => {
    const board = (await routeBoard(UA, "SFO", "ORD")) as Record<string, unknown>;
    expect(board.origin_city).toBe("San Francisco");
    for (const key of [
      "origin",
      "destination",
      "airline",
      "date",
      "weekday",
      "nonstop",
      "min_observations",
      "flights",
      "note",
    ]) {
      expect(board, key).toHaveProperty(key);
    }
  });

  test("a row links its flight's page on its airline's own site", async () => {
    const html = await (await page("/routes/SFO-ORD")).text();
    expect(html).toContain(`href="https://${UA}/check-flight/UA100"`);
    expect(html).toContain(`href="https://${AS_HOST}/check-flight/AS999"`);
  });

  test("only an airline whose planner plans connections offers them", async () => {
    const html = await (await page("/routes/SFO-ORD")).text();
    const text = readableText(html).replace(/<!-- -->/g, "");
    // Alaska flies the pair too, but its planner only lists nonstops.
    expect(text).toContain("AS999");
    // United's planner with both airports filled in; its route page plans nothing.
    const search = `https://${UA}/route-planner?origin=SFO&amp;destination=ORD`;
    expect(html).toContain(`href="${search}"`);
    expect(html).not.toContain(`https://${UA}/route-planner/`);
    const date = isoDateDaysAgo(-1);
    const dated = await (await page(`/routes/SFO-ORD?date=${date}`)).text();
    expect(dated).toContain(`href="${search}&amp;date=${date}"`);
    expect(text).toContain("United connections");
    expect(text).not.toContain("Alaska connections");
    expect(html).not.toContain(`https://${AS_HOST}/route-planner`);
  });

  test("the assigned Starlink plane ranks first, as on the airline's board", async () => {
    const html = await (await page("/routes/SFO-ORD")).text();
    expect(html.indexOf(">UA100<")).toBeLessThan(html.indexOf(">UA200<"));
  });

  test("a date reaches every airline's board", async () => {
    const date = isoDateDaysAgo(-1);
    const html = await (await page(`/routes/SFO-ORD?date=${date}`)).text();
    expect(html).toContain(`value="${date}"`);
    expect(html).toMatch(
      /href="https:\/\/unitedstarlinktracker\.com\/check-flight\/UA100\/\d{4}-\d{2}-\d{2}"/
    );
  });

  test("a date it can't use is said once, above the answer without one, and stays in the box", async () => {
    const plain = await (await page("/routes/SFO-ORD")).text();
    const answer = (html: string) => html.slice(html.indexOf("<thead"), html.indexOf("<footer"));
    for (const [ahead, words] of [
      [331, "The date is too far ahead, so this answer is for flights around now."],
      [900, "The date is too far ahead, so this answer is for flights around now."],
      [-30, "The date has passed, so this answer is for flights around now."],
    ] as const) {
      const date = isoDateDaysAgo(-ahead);
      const html = await (await page(`/routes/SFO-ORD?date=${date}`)).text();
      const text = readableText(html);
      // The planner's own line, word for word (board-date.ts).
      const note = unusedDateNote(date) as string;
      expect(note).toStartWith(words);
      expect(text.split(note)).toHaveLength(2);
      expect(text.indexOf(note)).toBeLessThan(text.indexOf("UA100"));
      expect(elementAttrs(html, "hub-route-board-date").value).toBe(date);
      expect(answer(html)).toContain("UA100");
      expect(answer(html)).toBe(answer(plain));
    }
    // A pair with nothing this week answers in one sentence, under the line.
    const quiet = readableText(await (await page("/routes/SFO-BOS?date=2001-01-01")).text());
    expect(quiet).toContain("The date has passed");
  });

  test("no such line for a date in reach or none; text that is no date is said to be unread", async () => {
    const anyNote = "so this answer is for flights around now";
    for (const query of ["", `?date=${isoDateDaysAgo(-3)}`, `?date=${isoDateDaysAgo(-330)}`]) {
      const text = readableText(await (await page(`/routes/SFO-ORD${query}`)).text());
      expect(text, query).not.toContain(anyNote);
    }
    const html = await (await page("/routes/SFO-ORD?date=%22%3E%3Cb%3Esoon")).text();
    expect(readableText(html)).toContain("We couldn't read the date, so this answer");
    expect(html).not.toContain("soon");
    expect(elementAttrs(html, "hub-route-board-date").value).toBeUndefined();
  });

  test("a day in another spelling's address goes along to the page that explains it", async () => {
    const far = isoDateDaysAgo(-900);
    for (const path of ["/routes/SFO/ORD", "/routes/sfo_ord", "/routes/sfo-ord"]) {
      const res = await page(`${path}?date=${far}`);
      expect(res.status, path).toBe(301);
      expect(res.headers.get("location"), path).toBe(`https://${HUB}/routes/SFO-ORD?date=${far}`);
    }
  });

  test("one spelling per pair; unknown, same-airport and unflown pairs are no page", async () => {
    const lower = await page("/routes/sfo-ord");
    expect(lower.status).toBe(301);
    expect(lower.headers.get("location")).toBe(`https://${HUB}/routes/SFO-ORD`);
    const slash = await page("/routes/SFO-ORD/");
    expect(slash.status).toBe(301);
    for (const p of [
      "/routes/SFO-SFO",
      "/routes/ZZZ-QQQ",
      "/routes/SFO-ORD-DEN",
      "/routes/SFO",
      "/routes/DEN-LAX",
    ]) {
      expect((await page(p)).status).toBe(404);
    }
  });

  test("an airline whose planes fly the pair under another's numbers isn't called unseen", async () => {
    // Hawaiian's A330 on Honolulu-Los Angeles is sold, and stored, as AS810.
    log("HA", "AS810", "N380HA", at(-2, 18), ["HNL", "LAX"]);
    addFlight(db, "N380HA", "AS810", "HNL", at(1, 18), {
      arrivalAirport: "LAX",
      airline: "HA",
      lastUpdated: now,
    });
    log("AS", "AS432", "N655AS", at(-2, 23), ["KOA", "SEA"]);
    // Its 717s between the islands are planes we don't poll.
    log("AS", "AS1416", "N655AS", at(-2, 19), ["HNL", "OGG"]);
    const notSeen = async (path: string) =>
      readableText(await (await page(path)).text())
        .replace(/<!-- -->/g, "")
        .match(/No ([^.]*) nonstop seen on this route this\s+week\./)?.[1];
    expect(readableText(await (await page("/routes/HNL-LAX")).text())).toContain("AS810");
    expect(await notSeen("/routes/HNL-LAX")).toBe("United");
    expect(await notSeen("/routes/KOA-SEA")).toBe("United or Hawaiian");
    expect(await notSeen("/routes/HNL-OGG")).toBe("United");
    expect(await notSeen("/routes/SFO-ORD")).toBe("Hawaiian");
  });

  test("a pair with nothing this week serves, but does not index", async () => {
    const res = await page("/routes/SFO-BOS");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("noindex");
    // United holds the pair, and none of its Starlink planes was on it.
    expect(readableText(html)).toContain(noStarlinkPlaneSeen("United"));
    expect(await (await page("/routes/SFO-ORD")).text()).not.toContain("noindex");
  });

  test("the way back is linked only where it serves", async () => {
    const html = await (await page("/routes/SFO-ORD")).text();
    expect(html).not.toContain('href="/routes/ORD-SFO"');
  });

  test("only airlines answered flight by flight take part", () => {
    for (const a of hubRouteAirlines()) {
      expect(a.publicInHub).toBe(true);
      expect(a.communitySource).toBeUndefined();
    }
  });

  test("airline sites keep their airport pages and get no pair page", async () => {
    // The hub's pair address on an airline's site: no page of its own there,
    // one hop to the airline's route page for the pair.
    const pair = await page("/routes/SFO-ORD", UA);
    expect(pair.status).toBe(301);
    expect(pair.headers.get("location")).toBe(`https://${UA}/route-planner/SFO/ORD`);
    expect((await page("/route-planner/SFO/ORD", UA)).status).toBe(200);
    expect((await page("/routes/SFO", UA)).status).not.toBe(500);
  });
});

describe("hub route search", () => {
  test("two codes or names go to the pair's page", async () => {
    const r = await page("/routes/?from=sfo&to=ORD");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/routes/SFO-ORD");
    const date = isoDateDaysAgo(-2);
    const d = await page(`/routes/?from=SFO&to=ORD&date=${date}`);
    expect(d.headers.get("location")).toBe(`/routes/SFO-ORD?date=${date}`);
  });

  test("a typed ICAO spelling goes to the IATA pair's page", async () => {
    const k = await page("/routes/?from=ksfo&to=KORD");
    expect(k.status).toBe(302);
    expect(k.headers.get("location")).toBe("/routes/SFO-ORD");
    // Read as SFO and HNL, a pair nobody here flies: answered in place.
    const p = await page("/routes/?from=KSFO&to=phnl");
    expect(p.status).toBe(200);
    expect(readableText(await p.text())).toContain("(SFO) to Honolulu (HNL)");
  });

  test("an airport offered for a place's name is the one its link opens", async () => {
    const asked = await (await page("/routes/?from=Dominica&to=SFO")).text();
    const link = /href="([^"]*from=DOM&amp;[^"]*)"/.exec(asked)?.[1].replaceAll("&amp;", "&");
    expect(link).toBeDefined();
    const opened = readableText(await (await page(link as string)).text());
    expect(opened).toContain("from Dominica (DOM) to San Francisco (SFO)");
    // A word's first letters are still read as the word.
    const typed = readableText(await (await page("/routes/?from=yak&to=SFO")).text());
    expect(typed).toContain("from Yakima (YKM) to San Francisco (SFO)");
  });

  test("the same airport in both boxes says why", async () => {
    const r = await page(`/routes/?from=${encodeURIComponent("San Francisco")}&to=sfo`);
    expect(r.status).toBe(200);
    const text = readableText(await r.text());
    expect(text).toContain("Both boxes name the same airport (SFO)");
    const k = readableText(await (await page("/routes/?from=KSFO&to=SFO")).text());
    expect(k).toContain("same airport (SFO)");
  });

  test("a day the board can't use goes along, so the page can say so; text that is no day doesn't", async () => {
    for (const date of ["2001-01-01", isoDateDaysAgo(-900)]) {
      const d = await page(`/routes/?from=SFO&to=ORD&date=${date}`);
      expect(d.headers.get("location")).toBe(`/routes/SFO-ORD?date=${date}`);
    }
    for (const date of ["soon", "2026-02-30", "%22%3E%3Cb%3E"]) {
      const d = await page(`/routes/?from=SFO&to=ORD&date=${date}`);
      expect(d.headers.get("location")).toBe("/routes/SFO-ORD");
    }
  });

  test("a search answered in place keeps its day in the box and in every link on", async () => {
    const far = isoDateDaysAgo(-900);
    const choose = await (await page(`/routes/?from=london&to=SFO&date=${far}`)).text();
    expect(choose).toContain(`from=LHR&amp;to=SFO&amp;date=${far}"`);
    expect(elementAttrs(choose, "hub-route-board-date").value).toBe(far);
    // Nobody here flies ORD to SFO, but United leaves from both: its planner
    // is asked for the day, and says so itself.
    addFlight(db, "N222UA", "UA300", "ORD", at(1, 20), { arrivalAirport: "DEN", lastUpdated: now });
    for (const path of ["/routes/?from=ORD&to=SFO", "/routes/ORD-SFO?"]) {
      const res = await page(`${path}&date=${far}`);
      const html = await res.text();
      expect(elementAttrs(html, "hub-route-board-date").value, path).toBe(far);
      expect(html, path).toContain(`origin=ORD&amp;destination=SFO&amp;date=${far}"`);
      // It says nothing about flights, so there is nothing for the line to be about.
      expect(readableText(html), path).not.toContain("so this answer is for flights around now");
    }
  });

  test("a city typed with its state goes to the pair's page, and a wrong state to none", async () => {
    const r = await page(
      `/routes/?${new URLSearchParams({ from: "San Francisco, CA", to: "Chicago O'Hare, IL" })}`
    );
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/routes/SFO-ORD");
    const wrong = await page(
      `/routes/?${new URLSearchParams({ from: "Columbus, GA", to: "SFO" })}`
    );
    expect(wrong.status).toBe(200);
    expect(readableText(await wrong.text())).toContain("No airport matches");
  });

  test("a name that fits several airports offers them, unindexed", async () => {
    const r = await page("/routes/?from=london&to=SFO");
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("noindex");
    expect(readableText(html)).toContain("Several airports match");
    expect(html).toContain("from=LHR");
  });

  test("text that names no airport says so, and markup stays text", async () => {
    const r = await page(`/routes/?from=${encodeURIComponent("<b>zz</b>")}&to=SFO`);
    const html = await r.text();
    expect(html).not.toContain("<b>zz</b>");
    expect(readableText(html)).toContain("No airport matches");
  });

  test("an empty search goes home", async () => {
    const r = await page("/routes/");
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`https://${HUB}/`);
  });
});

describe("hub compare-route", () => {
  test("names the pair's flight page only where it serves", async () => {
    const yes = await (
      await app.dispatch(req("/api/compare-route?origin=SFO&destination=ORD", HUB))
    ).json();
    expect(yes.flights_page).toBe("/routes/SFO-ORD");
    const no = await (
      await app.dispatch(req("/api/compare-route?origin=DEN&destination=LAX", HUB))
    ).json();
    expect(no.flights_page).toBeNull();
  });
});

describe("clockMinutes", () => {
  test("orders clock labels across noon and midnight", () => {
    expect(clockMinutes("12:05 AM")).toBe(5);
    expect(clockMinutes("8:15 AM")).toBe(495);
    expect(clockMinutes("12:30 PM")).toBe(750);
    expect(clockMinutes("11:59 PM")).toBe(1439);
    expect(clockMinutes(null)).toBe(1440);
  });
});
