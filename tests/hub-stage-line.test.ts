// The all-airlines home says where the airlines most people ask about stand,
// in one line: a fresh reader's first screen named neither Delta nor Air
// France. It is built from the stages in rollout-facts.ts, so an edit there
// moves a name from one part to another and keeps the counts right.

import { describe, expect, test } from "bun:test";
import { stageLine } from "../src/airlines/content/hub";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS, type AirlineFactsEntry } from "../src/airlines/rollout-facts";
import { completeScope, factsCompleteScope, factsStage } from "../src/components/atoms";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;

const at = (stage: string, entries: readonly AirlineFactsEntry[] = AIRLINE_FACTS) =>
  entries.filter((e) => factsStage(e).stage === stage);

const part = (line: string, label: string) =>
  line.match(new RegExp(`(?:^|\\. )${label}: ([^.]+)\\.`))?.[1] ?? "";
/** Airlines a part speaks for: the ones it names, and "and 14 more". */
const spokenFor = (words: string) => {
  const more = Number(words.match(/ and (\d+) (?:more|others)/)?.[1] ?? 0);
  const names = words
    .replace(/ and \d+ (?:more|others).*$/, "")
    .split(/, | and /)
    .filter(Boolean);
  return { names, count: names.length + more };
};
const others = (line: string) => line.match(/([^. ][^.]*) chose other Wi-Fi\.$/)?.[1] ?? "";

/** The roster with one airline's entry changed. */
const moved = (slug: string, change: Partial<AirlineFactsEntry>) =>
  AIRLINE_FACTS.map((e) => (e.slug === slug ? { ...e, ...change } : e));

describe("the all-airlines home's stage line", () => {
  test("the header states it, and names Delta and Air France", async () => {
    const { status, text } = await bodyOf(createApp(openSnapshot()), "/", HUB);
    expect(status).toBe(200);
    const header = text.replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");
    expect(header).toContain(stageLine());
    expect(stageLine()).toContain("Air France");
    expect(stageLine()).toContain("Delta");
  });

  test("each part counts every airline at its stage", () => {
    const line = stageLine();
    expect(spokenFor(part(line, "Installing")).count).toBe(at("Installing").length);
    expect(spokenFor(part(line, "Mostly done")).count).toBe(at("Mostly done").length);
    expect(spokenFor(others(line)).count).toBe(at("Not Starlink").length);
  });

  test("every name in a part is an airline at that stage", () => {
    const line = stageLine();
    for (const [words, stage] of [
      [part(line, "Installing"), "Installing"],
      [part(line, "Mostly done"), "Mostly done"],
      [others(line), "Not Starlink"],
    ]) {
      const names = at(stage).map((e) => e.shortName);
      expect(spokenFor(words).names.length).toBeGreaterThan(0);
      for (const n of spokenFor(words).names) expect(names).toContain(n);
    }
  });

  // "Done" bare would say the whole fleet has it.
  test("a finished airline is named with its scope, or left out where the scope is a dated set", () => {
    const done = part(stageLine(), "Planes done");
    for (const e of at("Complete")) {
      const scope = completeScope(e.trackedCode);
      if (scope) expect(done).toContain(`${e.shortName}'s ${scope}`);
      else if (factsCompleteScope(e.statusLabel)) expect(done).not.toContain(e.shortName);
      else expect(spokenFor(done).names).toContain(e.shortName);
    }
  });

  test("an airline that finishes, or changes its mind, moves with its stage", () => {
    const before = spokenFor(part(stageLine(), "Installing"));
    const [first] = at("Installing");
    const finished = stageLine(
      moved(first.slug, { status: "complete", statusLabel: "Complete", trackedCode: undefined })
    );
    expect(spokenFor(part(finished, "Planes done")).names).toContain(first.shortName);
    const after = spokenFor(part(finished, "Installing"));
    expect(after.names).not.toContain(first.shortName);
    expect(after.count).toBe(before.count - 1);

    const [other] = at("Not Starlink");
    const joined = stageLine(
      moved(other.slug, { status: "installing", statusLabel: "Installing", negative: undefined })
    );
    expect(spokenFor(part(joined, "Installing")).count).toBe(before.count + 1);
    expect(spokenFor(others(joined)).count).toBe(at("Not Starlink").length - 1);
    expect(spokenFor(others(joined)).names).not.toContain(other.shortName);
  });

  test("a fleet we count stands at the stage the list below works out", () => {
    const row = (starlink: number) => [{ code: "UA", name: "United", starlink, total: 1000 }];
    const named = (n: number, label: string) =>
      spokenFor(part(stageLine(AIRLINE_FACTS, row(n)), label)).names;
    expect(named(599, "Mostly done")).not.toContain("United");
    expect(named(600, "Mostly done")).toContain("United");
    expect(named(600, "Installing")).not.toContain("United");
  });

  test("a stage nobody is at is left out, and never reads 'and 1 more'", () => {
    const [a, b] = at("Not Starlink");
    expect(stageLine([a])).toBe(`${a.shortName} chose other Wi-Fi.`);
    expect(stageLine([a, b])).toBe(`${a.shortName} and ${b.shortName} chose other Wi-Fi.`);
    expect(stageLine([])).toBe("");
    const four = at("Installing").slice(0, 4);
    expect(stageLine(four)).toBe(
      `Installing: ${four
        .map((e) => e.shortName)
        .join(", ")
        .replace(/, ([^,]+)$/, " and $1")}.`
    );
  });
});
