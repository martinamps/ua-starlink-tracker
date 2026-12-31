/**
 * A Hawaiian flight answer names every type's phase, and said the 787s were
 * "mid-installation" while our Alaska answers said none is connected, both from
 * the same week. The 787s fly for Alaska, so the answer now gives the count on
 * Alaska's stored chart with its date. Without one it keeps the shared word,
 * which is what the goldens' database has.
 */

import { describe, expect, test } from "bun:test";
import { AIRLINES, SITES, rollingLabelOverride } from "../src/airlines/registry";
import { type MainlineEvidence, withMainlineEvidence } from "../src/airlines/rollout-evidence";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { addFleet, jsonOf, makeSyntheticDb, mcpTool } from "./helpers";

const evidence = (connected: number | null, named = 0): MainlineEvidence => {
  const types =
    connected === null ? [] : [{ family: "B787", segment: "mainline", connected, total: 6 }];
  return {
    chart: new Map(types.map((t) => [t.family, t.connected])),
    named: new Map([["B787", named]]),
    charted: { asOf: "2026-12-01", types },
  };
};
const label = (e: MainlineEvidence, code = "HA") =>
  withMainlineEvidence(
    () => e,
    () => rollingLabelOverride(code)
  );

describe("what a Hawaiian answer says of the 787s", () => {
  test("the stored chart's count, dated, whatever it is", () => {
    expect(label(evidence(0))).toBe("none of 6 connected (Alaska's chart, December 1, 2026)");
    expect(label(evidence(2))).toBe("2 of 6 connected (Alaska's chart, December 1, 2026)");
  });

  test("no count we can stand behind keeps the shared word", () => {
    expect(rollingLabelOverride("HA")).toBeNull();
    expect(label(evidence(null))).toBeNull();
    expect(label({ chart: "refused", named: new Map() })).toBeNull();
    // A 787 we name is one the chart doesn't know of yet.
    expect(label(evidence(0, 1))).toBeNull();
  });

  test("no other airline takes Alaska's count", () => {
    for (const code of Object.keys(AIRLINES).filter((c) => c !== "HA")) {
      // Qatar has words of its own for its 787-9; nobody else has any.
      if (code === "QR") expect(label(evidence(0), code)).not.toContain("Alaska");
      else expect(label(evidence(0), code), code).toBeNull();
    }
  });

  test("the flight answers and the Alaska answers agree, from one stored chart", async () => {
    const month = new Date(Date.now() - 10 * 86400_000);
    const on = month.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
    const rows = [
      ["Embraer 175", "93", "Update complete"],
      ["Boeing 737-8 MAX", "12", "8"],
      ["Boeing 787 Dreamliner", "-", "6"],
    ];
    const html = `<p>This chart was last updated on ${on}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    const db = makeSyntheticDb();
    // The chart is held against our own roster before it is read.
    const roster = [
      ["Embraer E175LR", 93],
      ["Boeing 737 MAX 8", 20],
      ["Boeing 787-9 Dreamliner", 6],
    ] as const;
    let n = 100;
    for (const [aircraftType, count] of roster)
      for (let i = 0; i < count; i++)
        addFleet(db, `N${n++}AS`, "unknown", { aircraftType, airline: "AS" });
    try {
      await runAlaskaTrackerSync(db, async () => html);
      const app = createApp(db);
      const ha = SITES.hawaiian.canonicalHost;
      const hub = SITES.airline.canonicalHost;
      const ask = { flight_number: "HA50", date: "2099-01-20" };
      const any = await jsonOf(
        app,
        "/api/check-any-flight?flight_number=HA50&date=2099-01-20",
        hub
      );
      const answers = [
        (await mcpTool(app, hub, "check_flight", ask)).text,
        (await mcpTool(app, ha, "check_flight", ask)).text,
        any.reason as string,
      ];
      for (const text of answers) {
        expect(text).toContain(`B787: none of 6 connected (Alaska's chart, ${on}); B717`);
        expect(text).not.toContain("mid-installation");
      }
      const alaska = await mcpTool(app, SITES.alaska.canonicalHost, "get_fleet_stats");
      expect(alaska.text).toContain("787 is connected yet");
    } finally {
      db.close();
    }
  });
});
