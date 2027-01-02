/**
 * United's fleet-wide target names no aircraft type, and United plans to
 * retire the A319 and A320. Their pages say what United has said of them after
 * the target, never that the target covers them, and work out no monthly pace
 * as if every one of them were to be fitted.
 */

import { describe, expect, test } from "bun:test";
import { AIRCRAFT_PAGES, aircraftPagesFor, typeFactsFor } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { publishedTargets } from "../src/outlook/published";
import { createApp } from "../src/server/app";
import { addFleet, bodyOf, makeSyntheticDb } from "./helpers";

const retiring = Object.keys(AIRCRAFT_PAGES).flatMap((code) =>
  aircraftPagesFor(code).flatMap((def) => (def.retiring ? [{ code, def }] : []))
);

describe("types an airline plans to retire", () => {
  test("United's A319 and A320 are the ones", () => {
    expect(retiring.map(({ code, def }) => `${code} ${def.slug}`)).toEqual(["UA a319", "UA a320"]);
  });

  test("every date and source named rests on a fact of that type's own", () => {
    for (const { code, def } of retiring) {
      const own = typeFactsFor(code, def.slug).filter((f) => f.aircraftPages?.includes(def.slug));
      const held = own
        .map((f) => `${f.fact} ${f.source.label} ${f.asOf ? formatFactDate(f.asOf) : ""}`)
        .join(" ")
        .replace(/November (\d)/g, "Nov $1");
      const said = def.retiring as string;
      const claims = [...(said.match(/[A-Z][a-z]{2} \d{1,2}, \d{4}|by \d{4}/g) ?? [])];
      expect(claims.length, def.slug).toBeGreaterThan(0);
      for (const c of claims) expect(held, `${def.slug}: ${c}`).toContain(c);
      for (const f of own) expect(said, `${def.slug}: ${f.source.label}`).toContain(f.source.label);
    }
  });

  test("no pace is worked out for them; a type that stays keeps its own", () => {
    for (const { code, def } of retiring) {
      expect(publishedTargets(code, def.family), def.slug).toEqual([]);
    }
    expect(publishedTargets("UA", "B737-800")).not.toEqual([]);
  });

  test("served: after the target, in the answer and the FAQ, and never as covered by it", async () => {
    const db = makeSyntheticDb();
    const types = { a319: "Airbus A319-131", a320: "Airbus A320-232", "757": "Boeing 757-224" };
    for (const [slug, aircraftType] of Object.entries(types)) {
      for (let i = 0; i < 6; i++) {
        addFleet(db, `N${slug.replace("a", "")}${i}U`, "negative", {
          aircraftType,
          verifiedWifi: "Panasonic",
        });
      }
    }
    const app = createApp(db);
    const page = async (slug: string) => {
      const res = await bodyOf(app, `/fleet/${slug}`, SITES.united.canonicalHost);
      expect(res.status, slug).toBe(200);
      return res.text
        .replace(/<!-- -->/g, "")
        .replace(/&#x27;/g, "'")
        .replace(/&quot;|\\"/g, '"');
    };
    for (const { def } of retiring) {
      const html = await page(def.slug);
      // The answer card, the FAQ, and the FAQ's structured data.
      expect(html.split(def.retiring as string).length - 1, def.slug).toBeGreaterThanOrEqual(2);
      expect(html, def.slug).toContain("United's fleet-wide target (");
      expect(html, def.slug).not.toContain("fleet-wide target, which covers");
      expect(html, def.slug).not.toMatch(/that needs about \d+ a month/);
    }
    expect(await page("757")).toContain("fleet-wide target, which covers the 757");
    db.close();
  });
});
