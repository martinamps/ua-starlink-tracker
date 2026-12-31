import { describe, expect, test } from "bun:test";
import { ALASKA_FLEET_TARGET } from "../src/airlines/alaska-fleet-target";
import { SITES } from "../src/airlines/registry";
import { factsForCode } from "../src/airlines/rollout-facts";
import { rolloutTargets } from "../src/airlines/targets";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, readableText } from "./helpers";

// Alaska's finish date is typed once, in Alaska's own words; every place that
// states it reads them from there, and no other finish date stands beside it.
describe("Alaska's finish date reads one stored fact", () => {
  const { statedOn, words, url } = ALASKA_FLEET_TARGET;

  test("the whole-fleet target is Alaska's words, day and announcement", () => {
    const target = rolloutTargets("AS").find((t) => t.fractionOfTracked === 1);
    expect(target?.statedWords).toBe(words);
    expect(target?.statedOn).toBe(statedOn);
    expect(target?.source.url).toBe(url);
  });

  test("the summary and the dated fact quote the same words", () => {
    const entry = factsForCode("AS");
    expect(entry?.summary).toContain(`"${words}"`);
    const said = entry?.facts.filter((f) => f.fact.includes(words)) ?? [];
    expect(said.map((f) => [f.asOf, f.source.url])).toEqual([[statedOn, url]]);
    // The announcement it replaced stays as the record, marked replaced.
    const first = entry?.facts.find((f) => f.fact.includes("connected by 2027"));
    expect([first?.superseded, first?.replacedBy?.asOf]).toEqual([true, statedOn]);
  });

  test("no current Alaska or Hawaiian fact names another finish date", () => {
    for (const code of ["AS", "HA"]) {
      const entry = factsForCode(code);
      const texts = [
        entry?.summary ?? "",
        ...(entry?.facts ?? []).filter((f) => !f.superseded).map((f) => f.fact),
      ];
      for (const t of texts) {
        expect(t, code).not.toContain("early 2027");
        expect(t.replaceAll(words, ""), code).not.toContain("end of 2027");
      }
    }
  });

  for (const host of [SITES.alaska.canonicalHost, SITES.airline.canonicalHost]) {
    test(`${host}/install-rate gives Alaska's words and the day they name`, async () => {
      const { status, text } = await bodyOf(createApp(openSnapshot()), "/install-rate", host);
      expect(status).toBe(200);
      const page = readableText(text);
      expect(page).toContain(`"${words}"`);
      expect(page).toContain("Due Dec 31, 2027");
      expect(page).not.toContain("read as");
    });
  }
});
