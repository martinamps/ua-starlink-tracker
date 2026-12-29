// The hub's flight form, on its home page and on the airline pages that carry
// it: what it shows a traveller it asks for an aircraft type, and where it
// leads in a browser that runs none of its script.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hubLookupAirlines, siteForAirline } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { createApp } from "../src/server/app";
import { bodyOf, elementAttrs, openSnapshot, readableText, req } from "./helpers";

const HUB = "airlinestarlinktracker.com";

let db: Database;
let app: ReturnType<typeof createApp>;
beforeAll(() => {
  db = openSnapshot();
  app = createApp(db);
});
afterAll(() => db.close());

const page = async (path: string, host = HUB) => {
  const r = await bodyOf(app, path, host);
  expect(r.status, path).toBe(200);
  return r.text;
};

// The form asked SAS's traveller for an aircraft type with "Airbus A350-1000"
// as its example, a type SAS's answer never mentions; and with its script off
// or not yet arrived it reloaded the page and said nothing.
describe("the hub's flight form", () => {
  const typeRuled = hubLookupAirlines().flatMap((a) =>
    a.statementRule?.by === "type" ? [{ cfg: a, rule: a.statementRule }] : []
  );
  const formPaths = async () => {
    const paths = ["/"];
    for (const cfg of hubLookupAirlines()) {
      if (siteForAirline(cfg.code, true)?.features.checkFlightPage) continue;
      const entry = AIRLINE_FACTS.find((e) => e.iata === cfg.iata);
      if (entry) paths.push(`/airlines/${entry.slug}`);
    }
    return paths;
  };
  const formId = (path: string) => (path === "/" ? "hub-check-flight" : "airline-check-flight");
  const decode = (attr: string) => attr.replace(/&quot;/g, '"').replace(/&#x27;/g, "'");

  test("some airline is answered by type, and one names a type of its own for the example", () => {
    expect(typeRuled.length).toBeGreaterThan(0);
    expect(typeRuled.some(({ rule }) => rule.typeExample)).toBe(true);
  });

  test("shows each such airline an example its own rule covers", async () => {
    for (const path of await formPaths()) {
      const html = await page(path);
      const examples = JSON.parse(decode(elementAttrs(html, formId(path))["data-type-examples"]));
      const served = elementAttrs(html, `${formId(path)}-aircraft-type`).placeholder;
      expect(served.length, path).toBeGreaterThan(0);
      // Only airlines answered by type, and only where they name their own.
      expect(Object.keys(examples).sort(), path).toEqual(
        typeRuled
          .filter(({ rule }) => rule.typeExample)
          .map(({ cfg }) => cfg.iata)
          .sort()
      );
      for (const { cfg, rule } of typeRuled) {
        const shown = examples[cfg.iata] ?? served;
        expect(rule.matchType(shown), `${path} ${cfg.code}: ${shown}`).toBe("covered");
        if (rule.typeExample) expect(shown, cfg.code).toBe(rule.typeExample);
      }
    }
  });

  test("answers with no script too: the form's own address leads to the answer's page", async () => {
    const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const sent = async (q: Record<string, string>) => {
      const r = await app.dispatch(req(`/check-flight?${new URLSearchParams(q)}`, HUB));
      expect(r.status, JSON.stringify(q)).toBe(302);
      return r.headers.get("location") ?? "";
    };
    for (const path of await formPaths()) {
      const form = elementAttrs(await page(path), formId(path));
      expect([form.action, form.method], path).toEqual(["/check-flight", "GET"]);
    }
    for (const typed of ["qr 9999", "SK909", "EI105"]) {
      const to = await sent({ flight_number: typed, date: day });
      expect(to).toBe(`/check-flight/${typed.replace(" ", "").toUpperCase()}/${day}`);
      const said = readableText(
        (await page(to)).match(/data-served-answer=""[^>]*>([\s\S]*?)<p |$/)?.[1] ?? ""
      );
      expect(said.length, typed).toBeGreaterThan(20);
      expect(said, typed).not.toContain("JavaScript");
    }
    // What the airline asked for comes along, and two airports go to their page.
    expect(await sent({ flight_number: "SK909", date: day, aircraft_type: "A320neo" })).toBe(
      `/check-flight/SK909/${day}?aircraft_type=A320neo`
    );
    expect(await sent({ flight_number: "sfo to hnl", date: day })).toMatch(/\/routes\/SFO-HNL$/);
    // Words with no flight in them are told so, on a page of their own.
    const none = await bodyOf(app, await sent({ flight_number: "hello", date: day }), HUB);
    expect(none.status).toBe(404);
    expect(readableText(none.text)).toMatch(/holds no flight number/);
  });
});
