/**
 * Addresses people half-type or guess, which answered a bare 404 (search-box
 * reports of 12 Dec 2026): the hub's route search for a pair nobody here
 * flies nonstop, hub /routes/ and airline /route-planner/ addresses in other
 * spellings, and SkyWest's own numbers on Alaska's site. Each now reaches its
 * page, the search that answers it, or a 404 that says how to go on.
 *
 * Seeded on a fresh database, so every row is one the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { addFlight, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string, host: string) =>
  app.dispatch(
    req(path, host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
  );

async function hop(path: string, host: string): Promise<{ status: number; to: string | null }> {
  const r = await get(path, host);
  return { status: r.status, to: r.headers.get("location") };
}

beforeAll(() => {
  db = makeFreshDb();
  const soon = Math.floor(Date.now() / 1000) + 8 * 3600;
  // United flies DEN-ORD nonstop, and departs SEA and IAD, but not SEA-IAD.
  addFlight(db, "N1UA", "UA100", "DEN", soon, { arrivalAirport: "ORD" });
  addFlight(db, "N2UA", "UA200", "SEA", soon, { arrivalAirport: "DEN" });
  addFlight(db, "N3UA", "UA300", "IAD", soon, { arrivalAirport: "DEN" });
  addFlight(db, "N4UA", "SKW5366", "DEN", soon, { arrivalAirport: "MOT" });
  // SkyWest flying for Alaska, stored under its own code on an Alaska row.
  addFlight(db, "N5AS", "SKW3448", "SEA", soon, { arrivalAirport: "PDX", airline: "AS" });
  // Alaska departs SEA, IAD and ANC: its planner lists nonstops, and connects nothing.
  addFlight(db, "N8AS", "AS308", "IAD", soon, { arrivalAirport: "SAN", airline: "AS" });
  addFlight(db, "N9AS", "AS120", "ANC", soon, { arrivalAirport: "SEA", airline: "AS" });
  // Hawaiian, which has no route planner of its own, departs both LIH and OGG.
  addFlight(db, "N6HA", "HA101", "LIH", soon, { arrivalAirport: "HNL", airline: "HA" });
  addFlight(db, "N7HA", "HA102", "OGG", soon, { arrivalAirport: "HNL", airline: "HA" });
  app = createApp(db);
});

describe("SkyWest's own number on Alaska's site", () => {
  test("goes to Alaska's flight where an Alaska row holds it", async () => {
    for (const typed of ["SKW3448", "OO3448", "oo3448"]) {
      const r = await hop(`/check-flight/${typed}`, AS);
      expect(r.status, typed).toBe(302);
      expect(r.to, typed).toBe(`https://${AS}/check-flight/AS3448`);
    }
  });

  test("held nowhere for Alaska, it is offered as Alaska's number, not sent there", async () => {
    for (const typed of ["SKW3999", "SKW5366"]) {
      const r = await get(`/check-flight/${typed}`, AS);
      expect(r.status, typed).toBe(404);
      const html = await r.text();
      expect(readableText(html), typed).toContain("flies for Alaska and for other airlines");
      expect(html, typed).toContain(`href="/check-flight/AS${typed.slice(3)}"`);
    }
  });

  test("an Alaska-held SkyWest number is not United's", async () => {
    const r = await get("/check-flight/SKW3448", UA);
    expect(r.status).toBe(404);
    expect(readableText(await r.text())).toContain("flies for United and for other airlines");
  });
});

describe("half-typed route planner addresses on an airline's site", () => {
  test("a flown pair in another spelling goes to its page, keeping a typed day", async () => {
    for (const path of [
      "/route-planner/DEN-ORD",
      "/route-planner/den_ord",
      "/route-planner/DEN%20ORD",
      "/route-planner/KDEN/KORD",
    ]) {
      const r = await hop(path, UA);
      expect(r.status, path).toBe(301);
      expect(r.to, path).toBe(`https://${UA}/route-planner/DEN/ORD`);
    }
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const dated = await hop(`/route-planner/DEN/ORD/${day}`, UA);
    expect(dated.status).toBe(301);
    expect(dated.to).toBe(`https://${UA}/route-planner/DEN/ORD?date=${day}`);
  });

  test("a pair with no page goes to the planner's search", async () => {
    const r = await hop("/route-planner/SEA_IAD", UA);
    expect(r.status).toBe(302);
    expect(r.to).toBe(`https://${UA}/route-planner?origin=SEA&destination=IAD`);
  });

  test("one airport beside a half-typed one opens the planner from it", async () => {
    const back = await hop("/route-planner/OR/DEN", UA);
    expect(back.to).toBe(`https://${UA}/route-planner?destination=DEN`);
    // A whole code on no airport was meant as one: no guess.
    expect((await get("/route-planner/DEN/QQQ", UA)).status).toBe(404);
    const r = await hop("/route-planner/DEN/OR", UA);
    expect(r.status).toBe(302);
    expect(r.to).toBe(`https://${UA}/route-planner?origin=DEN`);
    const to = new URL(r.to ?? "");
    expect((await get(`${to.pathname}${to.search}`, UA)).status).toBe(200);
  });

  test("a lone airport goes where the flight box sends one", async () => {
    const r = await hop("/route-planner/den", UA);
    expect(r.status).toBe(302);
    expect(r.to).toBe(`https://${UA}/routes/DEN`);
  });

  test("anything else is a 404 that says what a route's address is", async () => {
    for (const path of [
      "/route-planner/P",
      "/route-planner/PD",
      "/route-planner/DEN/DEN",
      "/route-planner/a/b/c",
      "/route-planner/wp-login.php",
    ]) {
      const r = await get(path, UA);
      expect(r.status, path).toBe(404);
      const html = await r.text();
      expect(readableText(html), path).toContain("No route at that address");
      expect(html, path).toContain('href="/route-planner"');
    }
  });
});

describe("the hub's route search and addresses", () => {
  test("a pair nobody here flies nonstop answers in place, not with a 404", async () => {
    const r = await get("/routes/?from=SEA&to=IAD", HUB);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("noindex");
    const text = readableText(html);
    expect(text).toContain("no nonstop on record from");
    expect(text).toContain("United's route planner looks for connections");
    expect(html).toContain(`https://${UA}/route-planner?origin=SEA&amp;destination=IAD`);
    expect(text).not.toContain("Alaska connections");
  });

  test("with no planner to offer, it claims only what the planners hold", async () => {
    // MOT is only ever arrived at here; LIH and OGG are departed only by an
    // airline with no planner, which may well fly between them; ANC only by
    // Alaska, whose planner plans no connection.
    for (const [from, to] of [
      ["SEA", "MOT"],
      ["LIH", "OGG"],
      ["ANC", "IAD"],
    ]) {
      const r = await get(`/routes/?from=${from}&to=${to}`, HUB);
      expect(r.status, from + to).toBe(200);
      const html = await r.text();
      const text = readableText(html);
      expect(text, from + to).toContain("no nonstop on record from");
      expect(text, from + to).toContain(
        "No route planner of ours that looks for connections has departures on record from both airports"
      );
      expect(text, from + to).not.toMatch(/fl(y|ies) from both airports/);
      // A planner may still find a connection; the note says only what it holds.
      const note = html.match(/We have no nonstop on record[\s\S]*?<\/p>/)?.[0] ?? "";
      expect(note, from + to).toContain("both airports");
      expect(note, from + to).not.toMatch(/can(no|')t|none can/);
      expect(html, from + to).not.toContain("/route-planner?origin=");
    }
  });

  test("a flown pair still goes to its page", async () => {
    const r = await hop("/routes/?from=DEN&to=ORD", HUB);
    expect(r.status).toBe(302);
    expect(r.to).toBe("/routes/DEN-ORD");
  });

  test("the pair's address with no flights is a 404 holding the search", async () => {
    const r = await get("/routes/SEA-IAD", HUB);
    expect(r.status).toBe(404);
    const html = await r.text();
    expect(readableText(html)).toContain("no nonstop on record from");
    expect(html).toContain('action="/routes/"');
  });

  test("another spelling of a flown pair goes to its page", async () => {
    for (const path of ["/routes/DEN/ORD", "/routes/den_ord", "/routes/KDEN-KORD"]) {
      const r = await hop(path, HUB);
      expect(r.status, path).toBe(301);
      expect(r.to, path).toBe(`https://${HUB}/routes/DEN-ORD`);
    }
  });

  test("one airport, or none read, is a 404 holding the search", async () => {
    const one = await get("/routes/DEN", HUB);
    expect(one.status).toBe(404);
    expect(readableText(await one.text())).toContain("names one airport, DEN");
    const none = await get("/routes/P", HUB);
    expect(none.status).toBe(404);
    expect(readableText(await none.text())).toContain("names no two airports");
    // Not shaped like typing: the plain 404.
    const probe = await get("/routes/wp-login.php", HUB);
    expect(probe.status).toBe(404);
    expect(await probe.text()).not.toContain('action="/routes/"');
  });
});
