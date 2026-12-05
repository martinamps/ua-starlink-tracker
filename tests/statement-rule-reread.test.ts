/**
 * An airline's own statement answers flights only through its `validThrough`
 * day; the day after, every such answer falls back to "no yes or no". That is
 * meant: the statement has to be read again. Nothing rang before it lapsed,
 * though, so this alarm fails six weeks ahead of the first such day, while
 * there is still time to re-read the airline's page and re-date the rule, or
 * to let it lapse on purpose and say so here.
 */

import { describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";

const WARN_DAYS = 42;
const DAY_MS = 86_400_000;

/** Days from `nowMs` to the end of a rule's last day, UTC. */
const daysLeft = (validThrough: string, nowMs: number) =>
  (Date.parse(`${validThrough}T23:59:59.999Z`) - nowMs) / DAY_MS;

const rules = Object.entries(AIRLINES).flatMap(([code, cfg]) =>
  cfg.statementRule ? [{ code, rule: cfg.statementRule }] : []
);

/** The rules within `WARN_DAYS` of their last day, as a line each. */
function dueForReread(nowMs: number): string[] {
  return rules
    .filter(({ rule }) => daysLeft(rule.validThrough, nowMs) <= WARN_DAYS)
    .map(
      ({ code, rule }) =>
        `${code}: answers stop after ${rule.validThrough}; read ${rule.source.url} again and re-date validThrough, or let it lapse on purpose`
    );
}

describe("airline statement rules", () => {
  test("there are rules to watch", () => {
    expect(rules.length).toBeGreaterThan(0);
  });

  test("the alarm rings six weeks before a rule's last day, and not the day before that", () => {
    const first = rules.map(({ rule }) => rule.validThrough).sort()[0] as string;
    const end = Date.parse(`${first}T23:59:59.999Z`);
    expect(dueForReread(end - WARN_DAYS * DAY_MS - DAY_MS)).toEqual([]);
    expect(dueForReread(end - WARN_DAYS * DAY_MS).length).toBeGreaterThan(0);
  });

  test("no statement rule is within six weeks of its last day", () => {
    expect(dueForReread(Date.now())).toEqual([]);
  });
});
