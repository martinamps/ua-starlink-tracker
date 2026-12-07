/**
 * Each site's home form names its number field out loud and gives an
 * example the site itself accepts: a phone reader once saw only a grey
 * "UA881" that could pass for a filled-in value, and nothing saying the
 * digits alone do. The example replaces the placeholder there, and the name
 * and example share one phone row. Shapes, not counts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { canonicalFlightFor } from "../src/airlines/flight-input";
import { detectMarketingCarrier, flightInputRules } from "../src/airlines/flight-number";
import { SITES, siteAirline } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, elementAttrs, openSnapshot } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

// United, Alaska, Qatar and the hub; Hawaiian's own site is not live (its flights
// carry AS numbers now, and Alaska's home says so).
const homes = Object.values(SITES)
  .filter((s) => s.key !== "hawaiian")
  .map((s) => [s.key, s.scope === "ALL" ? "hub-check-flight" : "home-flight-search"] as const);
// What one row of the form's small text holds in a 360px phone's panel
// (tests/home-form-reach.test.ts measures the same row).
const ONE_PHONE_ROW = 51;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .trim();

describe("the home form's number field", () => {
  test("the four sites are all here", () => {
    expect(homes.map(([key]) => key).sort()).toEqual(["airline", "alaska", "qatar", "united"]);
  });

  test.each(homes)("%s: a visible name and an example the site accepts", async (key, formId) => {
    const site = SITES[key];
    const { status, text: html } = await bodyOf(app, "/", site.canonicalHost);
    expect(status).toBe(200);

    const label = html.match(
      new RegExp(`<label for="${formId}-number"([^>]*)>([\\s\\S]*?)</label>`)
    );
    expect(label).not.toBeNull();
    expect(label?.[1]).not.toContain("sr-only");
    const name = text(label?.[2] ?? "");

    const input = elementAttrs(html, `${formId}-number`);
    expect(input["aria-describedby"]).toBe(`${formId}-number-hint`);
    expect(input.placeholder).toBeUndefined();

    const hint = html.match(
      new RegExp(`<span id="${formId}-number-hint"[^>]*>([\\s\\S]*?)</span>`)
    );
    const example = text(hint?.[1] ?? "");
    expect(example).toContain(input["data-example"]);
    expect(`${name} ${example}`.length).toBeLessThanOrEqual(ONE_PHONE_ROW);

    if (site.scope === "ALL") {
      expect(detectMarketingCarrier(input["data-example"])).not.toBeNull();
      return;
    }
    const cfg = siteAirline(site);
    expect(name).toContain(cfg.shortName);
    const rules = flightInputRules(cfg);
    const digits = example.match(/\b\d+\b/)?.[0] ?? "";
    expect(digits).not.toBe("");
    expect(canonicalFlightFor(rules, digits)).toBe(
      canonicalFlightFor(rules, input["data-example"])
    );
    expect(canonicalFlightFor(rules, input["data-example"])).not.toBeNull();
  });
});
