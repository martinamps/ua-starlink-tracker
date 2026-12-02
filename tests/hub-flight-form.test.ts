// The hub's flight form, on its home page and on the airline pages that carry
// it: what it shows a traveller it asks for an aircraft type, and what it says
// to a browser that runs no scripts.

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hubLookupAirlines, siteForAirline } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { createApp } from "../src/server/app";
import { bodyOf, elementAttrs, openSnapshot, readableText } from "./helpers";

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
// as its example, a type SAS's answer never mentions; and with scripts off it
// reloaded the page and said nothing.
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

  test("says, with scripts off, that it needs them, right under the form", async () => {
    for (const path of await formPaths()) {
      const html = await page(path);
      const after = html.slice(html.indexOf("</form>", html.indexOf(`id="${formId(path)}"`)));
      const note = after.match(/^<\/form>\s*(?:<!-- -->)?\s*<noscript>([\s\S]*?)<\/noscript>/)?.[1];
      expect(note, path).toBeDefined();
      expect(note, path).toContain('data-flight-search-noscript=""');
      expect(readableText(note ?? ""), path).toMatch(/needs JavaScript.*shows no answer/);
    }
    // An airline's own site's form is a plain GET that answers without scripts.
    for (const host of ["unitedstarlinktracker.com", "alaskastarlinktracker.com"]) {
      for (const path of ["/", "/check-flight"]) {
        const r = await bodyOf(app, path, host);
        if (r.status === 200)
          expect(r.text, host + path).not.toContain("data-flight-search-noscript");
      }
    }
  });
});
