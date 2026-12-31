/**
 * The rate United's methodology page and the README state for our check of
 * united.com, held to the code's own numbers. The page once said "one
 * aircraft a minute … re-checked about every three days": the minute is the
 * verifier's tick, not its rate, and the ceiling in united-check-budget.ts
 * is what bounds a day.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verificationWindowHours } from "../src/database/database";
import {
  UNITED_CHECKS_WHILE_REFUSED,
  UNITED_DAILY_CHECK_BUDGET,
} from "../src/scripts/united-check-budget";
import { createApp } from "../src/server/app";
import { openSnapshot, readableText, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven"];

/** The re-check window in whole days, soonest and latest, over many tails:
 * the window is spread by tail, so its bounds are read off the function. */
function recheckDays(): { soonest: number; latest: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (let i = 10000; i < 30000; i++) {
    const hours = verificationWindowHours(`N${i}`, "united");
    min = Math.min(min, hours);
    max = Math.max(max, hours);
  }
  return { soonest: Math.floor(min / 24), latest: Math.ceil(max / 24) };
}

let page: string;
const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");

beforeAll(async () => {
  const res = await createApp(openSnapshot()).dispatch(req("/methodology", UA_HOST));
  expect(res.status).toBe(200);
  page = readableText(await res.text());
});

describe("the stated rate of the united.com check", () => {
  test("the page gives the daily ceiling from the budget's constant", () => {
    expect(page).toContain(`at most ${UNITED_DAILY_CHECK_BUDGET} checks a day`);
    expect(page).toContain(`at most ${UNITED_DAILY_CHECK_BUDGET} in any 24 hours`);
  });

  test("both say how few checks run once the site has stopped answering", () => {
    expect(page).toContain(
      `and ${UNITED_CHECKS_WHILE_REFUSED} once the site has stopped answering us`
    );
    expect(readme).toContain(
      `and ${UNITED_CHECKS_WHILE_REFUSED} once the site has stopped answering`
    );
  });

  test("the page gives the re-check window the verifier uses", () => {
    const { soonest, latest } = recheckDays();
    expect(page).toContain(`${WORDS[soonest]} to ${WORDS[latest]} days after its last one`);
  });

  test("the README states the same two figures", () => {
    const { soonest, latest } = recheckDays();
    expect(readme).toContain(
      `at most ${UNITED_DAILY_CHECK_BUDGET} scheduled checks in any 24 hours`
    );
    expect(readme).toContain(`${WORDS[soonest]} to ${WORDS[latest]} days after its last one`);
  });

  test.each([
    ["the page", () => page],
    ["the README", () => readme],
  ])("%s no longer gives the verifier's tick as a rate", (_name, text) => {
    expect(text()).not.toMatch(/(one|an) aircraft (a|per|every) minute/i);
    expect(text()).not.toMatch(/about every three days/i);
  });
});
