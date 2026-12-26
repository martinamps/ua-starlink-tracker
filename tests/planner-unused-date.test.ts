/**
 * A date the planner leaves out of its answer is said, not dropped in silence:
 * one past its 330 days ahead, one that has passed, and text that is no date.
 * The page the server draws, the browser's own search and the route page read
 * one rule (src/utils/board-date.ts), and the date stays in the box.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { NOT_ON_SALE_NOTE } from "../src/client/flight-answer";
import { wireRoutePlanner } from "../src/client/route-planner";
import { isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { routeBoardDateOk, unusedDateNote } from "../src/utils/board-date";
import { addFlight, bodyOf, elementAttrs, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const day = (ahead: number) => isoDateDaysAgo(-ahead, now);

const FAR =
  "The date is too far ahead, so this answer is for flights around now. Check again nearer the day.";
const PASSED = "The date has passed, so this answer is for flights around now.";
const UNREAD = "We couldn't read the date, so this answer is for flights around now.";
const ANY_NOTE = /so this answer is for flights around now/;

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  db = makeFreshDb();
  const soon = now + 8 * 3600;
  addFlight(db, "N1UA", "UA100", "DEN", soon, { arrivalAirport: "ORD", lastUpdated: now });
  addFlight(db, "N2UA", "UA200", "SEA", soon, { arrivalAirport: "DEN", lastUpdated: now });
  addFlight(db, "N3UA", "UA300", "IAD", soon, { arrivalAirport: "DEN", lastUpdated: now });
  addFlight(db, "N5AS", "AS340", "SEA", soon, {
    arrivalAirport: "PDX",
    airline: "AS",
    lastUpdated: now,
  });
  addFlight(db, "N5AS", "AS341", "PDX", soon, {
    arrivalAirport: "SEA",
    airline: "AS",
    lastUpdated: now,
  });
  app = createApp(db);
});
afterAll(() => {
  setSystemTime();
  db.close();
});

const page = async (path: string, host = UA) => {
  const { status, text } = await bodyOf(app, path, host);
  expect(status, path).toBe(200);
  return text;
};
const hop = async (path: string, host = UA) =>
  (await app.dispatch(req(path, host))).headers.get("location");
const DEN_ORD = "/route-planner?origin=DEN&destination=ORD";

describe("the rule", () => {
  test("a note exactly where the date is left out", () => {
    for (const ahead of [-1, 0, 1, 329, 330]) {
      expect(unusedDateNote(day(ahead), now), `${ahead}`).toBeNull();
      expect(routeBoardDateOk(day(ahead), now), `${ahead}`).toBe(true);
    }
    for (const [date, note] of [
      [day(331), FAR],
      [day(366), FAR],
      [day(900), FAR],
      [day(-2), PASSED],
      ["0026-05-01", PASSED],
      ["2026-02-30", UNREAD],
      ["20270-05-01", UNREAD],
      ["12/25/2026", UNREAD],
    ]) {
      expect(unusedDateNote(date as string, now), date as string).toBe(note as string);
      expect(routeBoardDateOk(date as string, now), date as string).toBe(false);
    }
    expect(unusedDateNote("", now)).toBeNull();
    expect(routeBoardDateOk("", now)).toBe(false);
  });

  test("it never says a date isn't on sale: some that it leaves out are", () => {
    expect(FAR).not.toMatch(/on sale|book/);
    // Past a year the flight page does, and goes on in the same words.
    const rest = "so this answer is for flights around now. Check again nearer the day.";
    expect(NOT_ON_SALE_NOTE.endsWith(rest)).toBe(true);
    expect(FAR.endsWith(rest)).toBe(true);
  });
});

describe("the planner page the server draws", () => {
  test("says it once, above the nonstops, and keeps the date in the box", async () => {
    for (const [ahead, note] of [
      [331, FAR],
      [900, FAR],
      [-30, PASSED],
    ] as const) {
      const html = await page(`${DEN_ORD}&date=${day(ahead)}`);
      const text = readableText(html);
      expect(text.split(note)).toHaveLength(2);
      expect(text.indexOf(note)).toBeLessThan(text.indexOf("Nonstop flights"));
      expect(elementAttrs(html, "travel-date").value).toBe(day(ahead));
      expect(elementAttrs(html, "route-form")["data-drawn"]).toBe("");
      expect(elementAttrs(html, "route-form")["data-plan"]).toBe("found");
    }
  });

  test("beside that line the answer is the undated one, its links included", async () => {
    const answer = (html: string) =>
      html.slice(html.indexOf("Nonstop flights</h2>"), html.indexOf("How it works"));
    const far = answer(await page(`${DEN_ORD}&date=${day(900)}`));
    expect(far).toContain("UA100");
    expect(far).toBe(answer(await page(DEN_ORD)));
  });

  test("it stands above an answer with no nonstop, and for a planner by type", async () => {
    const html = await page(`/route-planner?origin=SEA&destination=IAD&date=${day(900)}`);
    expect(readableText(html)).toContain(FAR);
    expect(elementAttrs(html, "route-form")["data-drawn"]).toBe("");
    expect(
      readableText(await page(`/route-planner?origin=SEA&destination=PDX&date=${day(900)}`, AS))
    ).toContain(FAR);
  });

  test("no line where the date is used, none was sent, or nothing was answered", async () => {
    for (const path of [
      DEN_ORD,
      `${DEN_ORD}&date=${day(3)}`,
      `${DEN_ORD}&date=${day(330)}`,
      `/route-planner?origin=DEN&date=${day(900)}`,
      // No airport on record: the sentence there answers nothing about flights.
      `/route-planner?origin=DEN&destination=QQQ&date=${day(900)}`,
      `/route-planner?origin=DEN&destination=DEN&date=${day(900)}`,
    ]) {
      expect(readableText(await page(path)), path).not.toMatch(ANY_NOTE);
    }
  });

  test("text that is no date is said to be unread, and never written back", async () => {
    const html = await page(`${DEN_ORD}&date=%22%3E%3Cb%3Esoon`);
    expect(readableText(html)).toContain(UNREAD);
    expect(html).not.toContain("soon");
    expect(elementAttrs(html, "travel-date").value).toBeUndefined();
  });
});

describe("the route page's own date box", () => {
  test("says it above the table, and keeps the date with a way to clear it", async () => {
    const html = await page(`/route-planner/DEN/ORD?date=${day(900)}`);
    const text = readableText(html);
    expect(text.split(FAR)).toHaveLength(2);
    expect(text.indexOf(FAR)).toBeLessThan(text.indexOf("UA100</a>"));
    expect(elementAttrs(html, "board-date").value).toBe(day(900));
    expect(text).toContain("Clear");
    expect(readableText(await page(`/route-planner/DEN/ORD?date=${day(-9)}`))).toContain(PASSED);
  });

  test("with a date it uses, or none, the page has no such line", async () => {
    for (const query of ["", `?date=${day(3)}`]) {
      expect(readableText(await page(`/route-planner/DEN/ORD${query}`))).not.toMatch(ANY_NOTE);
    }
  });
});

describe("a date in a planner address goes along to the page that explains it", () => {
  test("typed after the route, or beside a pair with no page", async () => {
    const far = day(900);
    expect(await hop(`/route-planner/DEN/ORD/${far}`)).toBe(
      `https://${UA}/route-planner/DEN/ORD?date=${far}`
    );
    const search = `https://${UA}/route-planner?origin=SEA&destination=IAD&date=${far}`;
    expect(await hop(`/route-planner/SEA/IAD/${far}`)).toBe(search);
    expect(await hop(`/route-planner/SEA/IAD?date=${far}`)).toBe(search);
    // Nothing that is no day reaches the address.
    expect(await hop("/route-planner/SEA/IAD?date=soon")).toBe(
      `https://${UA}/route-planner?origin=SEA&destination=IAD`
    );
  });

  test("an airport with a far date still goes where the airport goes", async () => {
    expect(await hop(`/route-planner/DEN/${day(900)}`)).toBe(await hop("/route-planner/DEN"));
  });
});

/** The browser's own search, against a stand-in for the few DOM calls it makes. */
describe("the search sent from the form", () => {
  async function send(
    date: string,
    plan: { status: number; body: unknown } = {
      status: 200,
      body: { itineraries: [], baseline: null, page: null },
    }
  ) {
    const fetched: string[] = [];
    const addresses: string[] = [];
    let submit: ((e: { preventDefault(): void }) => void) | undefined;
    const el = (id: string, value = "") => ({
      id,
      dataset: {} as Record<string, string>,
      value,
      defaultValue: value,
      innerHTML: "",
      textContent: "",
      childElementCount: 0,
      addEventListener(kind: string, fn: typeof submit) {
        if (kind === "submit") submit = fn;
      },
      focus() {},
      getBoundingClientRect: () => ({ top: 0 }),
      scrollIntoView() {},
    });
    // Drawn by the server, so the script asks for nothing until the form is sent.
    const form = { ...el("route-form"), dataset: { drawn: "" } as Record<string, string> };
    const els: Record<string, ReturnType<typeof el>> = {
      "route-form": form,
      "route-results": el("route-results"),
      "route-flights": el("route-flights"),
      "airport-status": el("airport-status"),
      origin: el("origin", "DEN"),
      destination: el("destination", "ORD"),
      "travel-date": el("travel-date", date),
    };
    // The board's own answer, as this host gives it.
    const board = await (
      await app.dispatch(req("/api/route-flights?origin=DEN&destination=ORD&history=1", UA))
    ).json();
    const g = globalThis as Record<string, unknown>;
    const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
    g.document = { getElementById: (id: string) => els[id] ?? null };
    g.window = {
      location: { search: "" },
      innerHeight: 844,
      matchMedia: () => ({ matches: false }),
    };
    g.history = {
      replaceState: (_state: unknown, _title: string, to: string) => addresses.push(to),
    };
    g.fetch = async (url: string) => {
      fetched.push(url);
      return url.startsWith("/api/route-flights")
        ? Response.json(board)
        : Response.json(plan.body, { status: plan.status });
    };
    try {
      wireRoutePlanner();
      submit?.({ preventDefault() {} });
      await Bun.sleep(20);
    } finally {
      Object.assign(g, before);
    }
    return { fetched, addresses, els };
  }

  test("a far date is asked of neither API, so the nonstops stay, under the line", async () => {
    const { fetched, addresses, els } = await send(day(900));
    expect(fetched).toHaveLength(2);
    for (const url of fetched) expect(url).not.toContain("date=");
    expect(addresses).toEqual([`/route-planner?origin=DEN&destination=ORD&date=${day(900)}`]);
    const shown = readableText(els["route-flights"].innerHTML);
    expect(shown.split(FAR)).toHaveLength(2);
    expect(shown.indexOf(FAR)).toBeLessThan(shown.indexOf("Nonstop flights"));
    expect(shown).toContain("UA100");
    expect(els["airport-status"].textContent).toStartWith(FAR);
    expect(els["travel-date"].value).toBe(day(900));
  });

  test("a date in reach is asked of both, with no line", async () => {
    const { fetched, els } = await send(day(3));
    expect(fetched).toHaveLength(2);
    for (const url of fetched) expect(url).toContain(`date=${day(3)}`);
    expect(els["route-flights"].innerHTML).not.toMatch(ANY_NOTE);
    expect(els["airport-status"].textContent).not.toMatch(ANY_NOTE);
  });

  test("where nothing was answered, the line would be about nothing", async () => {
    const refused = await send(day(900), { status: 429, body: {} });
    expect(refused.els["route-flights"].innerHTML).not.toMatch(ANY_NOTE);
    const unsettled = await send(day(900), {
      status: 200,
      body: { itineraries: [], baseline: null, message: "No airport on record" },
    });
    expect(unsettled.els["route-flights"].innerHTML).not.toMatch(ANY_NOTE);
  });
});
