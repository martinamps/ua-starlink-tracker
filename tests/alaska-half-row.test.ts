// Alaska's "half the fleet by the end of 2026", once that day is over. Alaska's
// chart counts 379 aircraft and its statement of July 2026 implies 402, so
// from 190 aircraft on, its own chart says half while our row still counted
// down to 201. And once Alaska itself has said how it came out, the row gives
// its words. The charts of 2027 and Alaska's words here are made up.

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type OwnResult, type RolloutTargetDef, rolloutTargets } from "../src/airlines/targets";
import { targetStatus } from "../src/components/install-rate-page";
import { OwnResultSource } from "../src/components/own-result-source";
import { computeInstallRate } from "../src/utils/install-rate";
import { plain } from "./target-fixture";

const JAN_22 = Date.parse("2027-01-22T12:00:00Z");
/** The real target without Alaska's own later word, so that entering it leaves
 * these tests alone. */
const HALF: RolloutTargetDef = {
  ...(rolloutTargets("AS").find((t) => t.fractionOfTracked === 0.5) as RolloutTargetDef),
  saidSince: undefined,
};

/** The half-fleet row's line, with `connected` of 379 on a chart of Jan 4, 2027. */
function row(connected: number, opts: { target?: RolloutTargetDef; nowMs?: number } = {}): string {
  const stats = computeInstallRate({
    daily: [
      { day: "2026-05-18", installs: 7 },
      { day: "2026-09-20", installs: 5 },
    ],
    equipped: 147,
    total: 390,
    targets: [{ ...(opts.target ?? HALF) }],
    ownChart: {
      per: "Alaska",
      connected,
      total: 379,
      asOf: "2027-01-04",
      pace: { monthly: 20, from: "2026-12-01", to: "2027-01-04" },
    },
    nowMs: opts.nowMs ?? JAN_22,
  });
  return targetStatus(stats.projections[0], stats, "Alaska");
}

test("short of half on Alaska's chart, the row counts down as before", () => {
  expect(row(189)).toMatch(/^Was due Dec 31, 2026 · 12 to go now · reached /);
});

test("past half on Alaska's chart and short of half of 402, the row gives both", () => {
  expect(row(190)).toBe(
    "Was due Dec 31, 2026 · 50% of the 379 aircraft on Alaska's own chart of Jan 4, 2027 · 11 short of 50% if the fleet is 402, as Alaska's figures of Jul 21, 2026 imply"
  );
  expect(row(200)).toContain(
    "52% of the 379 aircraft on Alaska's own chart of Jan 4, 2027 · 1 short of 50%"
  );
  expect(row(201)).toBe("Was due Dec 31, 2026 · reached (we hold no count for that day)");
});

test("before the day, and for a share of the chart's own fleet, nothing changes", () => {
  expect(row(195, { nowMs: Date.parse("2026-12-31T12:00:00Z") })).not.toContain(
    "aircraft on Alaska's own chart"
  );
  const { statedFleet: _, ...ofChart } = HALF;
  expect(row(190, { target: ofChart })).toContain("reached");
});

test("Alaska's own later word takes the place of our countdown, with its day and source", () => {
  const saidSince: OwnResult = {
    words: "51% of its fleet, 195 aircraft, had Starlink",
    statedOn: "2027-01-21",
    source: { title: "Alaska's test release", url: "https://example.com/test" },
  };
  for (const connected of [171, 195]) {
    const line = row(connected, { target: { ...HALF, saidSince } });
    expect(line).toBe(
      "Was due Dec 31, 2026 · Alaska said on Jan 21, 2027 that 51% of its fleet, 195 aircraft, had Starlink"
    );
  }
  // A later chart past the goal is not left denied by that older word.
  expect(row(205, { target: { ...HALF, saidSince } })).toBe(
    "Was due Dec 31, 2026 · Alaska said on Jan 21, 2027 that 51% of its fleet, 195 aircraft, had Starlink · 201 reached on Alaska's own chart of Jan 4, 2027"
  );
  const source = plain(
    renderToStaticMarkup(OwnResultSource({ airline: "Alaska", own: saidSince, since: true }))
  );
  expect(source).toBe("· Alaska since: Jan 21, 2027 · Alaska's test release");
});

test("what an airline has said since a target's day is dated after that day", () => {
  for (const code of ["UA", "AS", "HA"]) {
    for (const t of rolloutTargets(code)) {
      if (t.saidSince) expect(t.saidSince.statedOn > t.deadline, `${code} ${t.label}`).toBe(true);
    }
  }
});
