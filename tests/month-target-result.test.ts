/**
 * A month's account when a stated target fell due inside it. December 2026's
 * read "that took about 136 a month for 1 month … 73 to go from the 807
 * listed by December 31": a rate that sounds done and a count "to go" on a
 * date already over. The row for such a target now ends in a result, by the
 * install pace page's own rule and with its own count.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import TimelineMonthPage from "../src/components/timeline-month-page";
import type { RecentInstall } from "../src/types";
import { computeMonthAccount } from "../src/utils/month-account";
import {
  CLOCKS,
  beforeUnitedAnswers,
  listings,
  plain,
  storedDays,
  unitedAt,
} from "./target-fixture";

beforeUnitedAnswers();

const END_2026 = "2026-12-31";

/** The fixture's list as planes: 192 dated before its first listing day, then
 * one plane for each listing of `listings`. */
function planesAt(nowMs: number, after = 2) {
  const seed = Array.from({ length: 192 }, (_, i) => ({
    TailNumber: `N${1000 + i}`,
    Aircraft: "Boeing 737-824",
    DateFound: "2026-01-15",
  }));
  const listed = listings(nowMs, 2, after).flatMap((d) =>
    Array.from({ length: d.installs }, (_, i) => ({
      TailNumber: `N${d.day.replace(/-/g, "")}${i}`,
      Aircraft: "Boeing 737-824",
      DateFound: d.day,
    }))
  );
  return [...seed, ...listed];
}

function accountOf(month: string, nowMs: number, after = 2, datedRoster = true, stored = true) {
  const planes = planesAt(nowMs, after);
  return computeMonthAccount({
    month,
    listings: planes
      .filter((p) => p.DateFound.startsWith(month))
      .map(
        (p) =>
          ({
            ...p,
            airline: "UA",
            OperatedBy: "United Airlines",
            tier: "verified",
          }) as RecentInstall
      ),
    planes,
    daily: listings(nowMs, 2, after),
    targets: rolloutTargets("UA"),
    rosterTotal: 1639,
    datedRoster,
    dayCounts: stored ? storedDays(nowMs, listings(nowMs, 2, after)) : [],
    firstFlights: [],
    milestones: [],
  });
}

const page = (account: ReturnType<typeof accountOf>) =>
  plain(
    renderToStaticMarkup(
      React.createElement(TimelineMonthPage, {
        site: SITES.united,
        account,
        months: ["2026-11", "2026-12"],
        asOf: "a set day",
      })
    )
  );

const row2026 = (account: ReturnType<typeof accountOf>) => {
  const p = account.pace.find((x) => x.target.deadline === END_2026);
  if (!p) throw new Error("the account has no row for the 2026 target: nothing is tested");
  return p;
};

describe("the month a target fell due in gives its result", () => {
  test("December 2026: the count stored on 31 Dec, the same figure the pace page gives", () => {
    const account = accountOf("2026-12", CLOCKS.feb1);
    const p = row2026(account);
    expect(p.over).toBe(true);
    expect(p.atDeadline).toEqual({ basis: "stored", count: 802, short: 78, reachedOn: null });
    const pace = unitedAt(CLOCKS.feb1).projections.find((x) => x.target.deadline === END_2026);
    expect(p.atDeadline).toEqual(pace?.atDeadline as NonNullable<typeof p.atDeadline>);
    // Not the list's count by listing date, which holds two aircraft counted later.
    expect(account.onListAtEnd).toBe(804);

    const text = page(account);
    expect(text).toContain(
      "The target was 138 away from the 742 listed before December 1. Of the aircraft listed in December 2026, 62 are in our count. Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880. The 802 is the count this site stored at the end of December 31, UTC."
    );
    expect(text).not.toMatch(/that took about [\d,]+ a month for 1 month/);
    expect(text).not.toMatch(/\b7[68] to go\b/);
    expect(text).not.toMatch(/missed|behind|failed/i);
  });

  test("with no count stored for 31 Dec: the read-back with its basis, never 'stood at'", () => {
    const account = accountOf("2026-12", CLOCKS.feb1, 2, true, false);
    const p = row2026(account);
    expect(p.atDeadline).toEqual({ basis: "read_back", count: 804, short: 76, reachedOn: null });
    const pace = unitedAt(CLOCKS.feb1, 2, { stored: false }).projections.find(
      (x) => x.target.deadline === END_2026
    );
    expect(p.atDeadline).toEqual(pace?.atDeadline as NonNullable<typeof p.atDeadline>);
    const text = page(account);
    expect(text).toContain(
      "Of the aircraft listed in December 2026, 62 are in our count. We stored no count for Dec 31, 2026; read back from today's list by listing date, it comes to 804, 76 short of United's more than 880."
    );
    expect(text).not.toMatch(/stood at|this site stored at the end of/);
    // Met since: by today's count, with no day given.
    expect(page(accountOf("2026-12", CLOCKS.feb1, 5, true, false))).toContain(
      "it comes to 804, 76 short of United's more than 880; today's count has reached it."
    );
  });

  test("the target still ahead keeps its rate and its count to go, in the same account", () => {
    const account = accountOf("2026-12", CLOCKS.feb1);
    const fleet = account.pace.find((x) => x.target.deadline === "2027-12-31");
    expect(fleet?.over).toBe(false);
    expect(fleet?.atDeadline).toBeNull();
    expect(page(account)).toMatch(
      /that took about [\d,]+ a month for 13 months\. .* [\d,]+ to go from the 804 listed by December 31\./
    );
  });

  test("the month before keeps both rows as rates", () => {
    const account = accountOf("2026-11", CLOCKS.feb1);
    expect(account.pace.every((p) => !p.over && p.atDeadline === null)).toBe(true);
    const text = page(account);
    expect(text).toMatch(/that took about [\d,]+ a month for 2 months\./);
    expect(text).not.toContain("Our count stood at");
  });

  test("met after its day: the account says when", () => {
    const account = accountOf("2026-12", CLOCKS.feb1, 5);
    expect(row2026(account).atDeadline).toEqual({
      basis: "stored",
      count: 802,
      short: 78,
      reachedOn: "2027-01-16",
    });
    expect(page(account)).toContain(
      "Our count stood at 802 on Dec 31, 2026, 78 short of United's more than 880; our count reached 880 on Jan 16, 2027. The 802 is the count this site stored at the end of December 31, UTC."
    );
  });

  test("the month after a deadline no longer carries that target", () => {
    const account = accountOf("2027-01", CLOCKS.y2028);
    expect(account.pace.map((p) => p.target.deadline)).toEqual(["2027-12-31"]);
  });

  test("a count the listings do not cover gets what was left, in the past tense, and no figure", () => {
    const account = accountOf("2026-12", CLOCKS.feb1, 2, false);
    expect(row2026(account).atDeadline).toBeNull();
    const text = page(account);
    expect(text).toContain("76 were still to go from the 804 listed by December 31.");
    expect(text).not.toMatch(/Our count stood at|read back/);
  });
});
