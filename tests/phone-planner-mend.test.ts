/**
 * The planner's boxes on a phone, and a plan call the server refused.
 *
 * On a phone-width screen the list of matching airports lay over the form: it
 * covered the next box, the date and the search button, and a tap aimed at any
 * of them chose an airport instead ("sea", then a tap on the To box, set From
 * to Boeing Field). Under sm the list now takes its own room in the form.
 *
 * Past the per-minute cap the plan address answers 429, and the page drew that
 * answer as a plan: "No same-day connection adds meaningful Starlink time
 * without a long detour.", a sentence about the route where nothing had been
 * looked up.
 *
 * Where the list sits and where a finger lands need a browser; what is held
 * here is what the page serves, what the script wires and what it draws.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import * as planner from "../src/client/route-planner";
import { API_RATE_LIMIT, createApp } from "../src/server/app";
import { bodyOf, elementAttrs, openSnapshot, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const HA = SITES.hawaiian.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
});
afterAll(() => db.close());

/** Every page with From/To boxes, and the ids of its two lists. */
const FORMS: Array<[string, string, string, string[]]> = [
  ["United's planner", UA, "/route-planner", ["origin-list", "destination-list"]],
  ["Alaska's planner", AS_HOST, "/route-planner", ["origin-list", "destination-list"]],
  ["Hawaiian's planner", HA, "/route-planner", ["origin-list", "destination-list"]],
  ["United's home", UA, "/", ["home-route-origin-list", "home-route-destination-list"]],
];

describe("the airport list on a phone", () => {
  for (const [name, host, path, lists] of FORMS) {
    test(`${name}: the list is laid over the form only from sm up`, async () => {
      const { status, text } = await bodyOf(app, path, host);
      expect(status).toBe(200);
      for (const id of lists) {
        const classes = (elementAttrs(text, id).class ?? "").split(/\s+/);
        expect(classes.length, id).toBeGreaterThan(1);
        // Unprefixed, either of these takes the list out of the form's flow at
        // every width, and it covers whatever the form holds below the box.
        expect(classes, id).not.toContain("absolute");
        expect(classes, id).not.toContain("fixed");
        expect(classes, id).toContain("sm:absolute");
        // Its own scroll box only where it floats: in the form's flow every
        // row shows, and the page scrolls.
        expect(classes, id).not.toContain("max-h-72");
        expect(classes, id).not.toContain("overflow-y-auto");
      }
    });

    test(`${name}: the form has one search button for the script to find`, async () => {
      const { text } = await bodyOf(app, path, host);
      const form = text.match(/<form id="(?:route-form|home-route-search)"[\s\S]*?<\/form>/)?.[0];
      expect(form).toBeTruthy();
      expect((form as string).match(/type="submit"/g)?.length).toBe(1);
    });
  }

  test("a press on the search button leaves the focus in the box", () => {
    // In the form's flow the open list holds the button down the page. If the
    // press blurred the box the list would close, and the button would move
    // from under the finger before the tap landed.
    const onButton = new Map<string, (e: { preventDefault(): void }) => void>();
    const button = {
      addEventListener: (type: string, fn: (e: { preventDefault(): void }) => void) => {
        onButton.set(type, fn);
      },
    };
    const asked: string[] = [];
    const form = {
      dataset: { pickerSrc: "/static/app/airport-picker.js" },
      addEventListener() {},
      querySelector: (selector: string) => {
        asked.push(selector);
        return selector === '[type="submit"]' ? button : null;
      },
    };
    const g = globalThis as Record<string, unknown>;
    const before = g.document;
    g.document = { getElementById: () => null };
    try {
      planner.wireAirportNames(form as unknown as HTMLFormElement, []);
    } finally {
      g.document = before;
    }
    expect(asked).toContain('[type="submit"]');
    const press = onButton.get("mousedown");
    expect(press).toBeDefined();
    let kept = false;
    press?.({
      preventDefault() {
        kept = true;
      },
    });
    expect(kept).toBe(true);
    // The click itself is untouched: the form is still sent by it.
    expect(onButton.has("click")).toBe(false);
  });
});

describe("a plan call the server refused", () => {
  const FALSE_ANSWER =
    "No same-day connection adds meaningful Starlink time without a long detour.";
  // An outside address: in-process, the caller is whoever the header says.
  const from = (address: string) => ({ headers: { "x-forwarded-for": address } });
  const plan = (host: string, address: string, pair = "origin=SEA&destination=SFO") =>
    app.dispatch(req(`/api/plan-route?${pair}`, host, from(address)));

  for (const [name, host, address] of [
    ["United's", UA, "203.0.113.7"],
    ["Alaska's", AS_HOST, "203.0.113.8"],
  ] as const) {
    test(`${name} planner: past the cap the call reads as a refusal, not as an answer`, async () => {
      for (let i = 0; i < API_RATE_LIMIT; i++) {
        const ok = await plan(host, address);
        if (i === 0 || i === API_RATE_LIMIT - 1) expect(ok.status).toBe(200);
        await ok.arrayBuffer();
      }
      const refused = await plan(host, address, "origin=ORD&destination=LAX");
      expect(refused.status).toBe(429);

      // Drawn as a plan, the refusal's body is the false sentence.
      const asPlan = { innerHTML: "" };
      planner.renderResults(asPlan, (await refused.clone().json()) as never, false);
      expect(asPlan.innerHTML).toContain(FALSE_ANSWER);

      expect(await planner.readPlan(refused)).toBe("refused");
      const out = { innerHTML: "" };
      planner.renderRefused(out);
      expect(out.innerHTML).not.toContain("No same-day connection");
      expect(out.innerHTML).not.toContain("No connection");
      expect(out.innerHTML).toMatch(/too many searches/i);
      expect(out.innerHTML).toMatch(/try again in a minute/i);
      // Said aloud to a screen reader, as an answer is.
      expect(out.innerHTML).toContain('role="alert"');

      // Another visitor's search is still answered.
      const other = await plan(host, "203.0.113.200", "origin=ORD&destination=LAX");
      expect(other.status).toBe(200);
      const body = await planner.readPlan(other);
      expect(body).not.toBe("refused");
      expect(Array.isArray((body as { itineraries?: unknown[] }).itineraries)).toBe(true);
    });
  }

  test("the planner's script reads every plan call through readPlan", async () => {
    const source = await Bun.file(
      new URL("../src/client/route-planner.ts", import.meta.url).pathname
    ).text();
    const calls = source.match(/\(`\/api\/plan-route[^\n]*/g) ?? [];
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/, readPlan\)\.catch\(lost\);$/);
  });

  test("a server that fails gives no plan, and so no word about the route", async () => {
    const failed = Response.json({ error: "internal" }, { status: 500 });
    await expect(planner.readPlan(failed)).rejects.toThrow();
  });
});
