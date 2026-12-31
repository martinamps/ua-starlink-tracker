/**
 * The planner's tables are rebuilt off the request.
 *
 * A plan reads four in-memory tables that each expire: the hourly model and
 * fleet, the leg index (15 minutes) and the logged days (10 minutes). People
 * plan about 1.5 times an hour, so most of their calls found one expired and
 * rebuilt it inline, scanning the log and pricing every graph edge before
 * planning anything: about 0.3 s on top of the plan, in over half of the
 * browser calls of 28 Nov 2026. A timer now rebuilds each before it expires.
 *
 * The line: a warmed app answers exactly what a cold one does; the warm-up
 * rebuilds each table once and then leaves it alone until it is due; it
 * yields while it prices; and a plan answers the same a second time, when its
 * clock math comes from memory.
 */

import { describe, expect, test } from "bun:test";
import { createReaderFactory } from "../src/database/reader";
import { warmPlanner } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFlight, bodyOf, openSnapshot, snapshotInMemory } from "./helpers";

const UA = "unitedstarlinktracker.com";

function plans(): string[] {
  const db = openSnapshot();
  const edges = createReaderFactory(db)("UA").getRouteGraphEdges();
  db.close();
  const airports = [...new Set(edges.flatMap((e) => [e.departure_airport, e.arrival_airport]))]
    .filter(Boolean)
    .sort();
  const today = new Date().toISOString().slice(0, 10);
  const paths: string[] = [];
  for (let i = 0; i < Math.min(airports.length, 12); i++) {
    const from = airports[i];
    const to = airports[(i * 7 + 3) % airports.length];
    if (from === to) continue;
    paths.push(`/api/plan-route?origin=${from}&destination=${to}`);
    paths.push(`/api/plan-route?origin=${from}&destination=${to}&date=${today}`);
  }
  return paths;
}

describe("planner warm-up", () => {
  test("a warmed app answers what a cold one does, and the same again", async () => {
    const paths = plans();
    expect(paths.length).toBeGreaterThan(0);
    const cold = createApp(openSnapshot());
    const warm = createApp(openSnapshot());
    await warm.warmPlanner();
    for (const path of paths) {
      const first = await bodyOf(cold, path, UA);
      expect(await bodyOf(warm, path, UA)).toEqual(first);
      expect(await bodyOf(cold, path, UA)).toEqual(first);
    }
  });

  test("rebuilds each table once, then nothing until one is due", async () => {
    const app = createApp(openSnapshot());
    const [first] = await app.warmPlanner();
    expect(first.airline).toBe("UA");
    expect(first.rebuilt).toEqual(["model", "fleet", "legs", "days"]);
    const [again] = await app.warmPlanner();
    expect(again.rebuilt).toEqual([]);
    expect(again.priced).toBe(0);
  });

  test("yields after each rebuild and between batches of priced legs", async () => {
    const db = openSnapshot();
    const reader = createReaderFactory(db)("UA");
    let pauses = 0;
    const pass = await warmPlanner(reader, async () => {
      pauses++;
    });
    // And once after the index's read of the last move.
    expect(pauses).toBe(pass.rebuilt.length + 1 + Math.floor(pass.priced / 200));
    expect(pauses).toBeGreaterThanOrEqual(4);
  });

  test("prices every edge of the route graph when it rebuilds the leg index", async () => {
    const db = openSnapshot();
    const reader = createReaderFactory(db)("UA");
    const edges = reader
      .getRouteGraphEdges()
      .filter((e) => e.departure_airport && e.arrival_airport);
    expect(edges.length).toBeGreaterThan(0);
    const pass = await warmPlanner(reader, async () => {});
    expect(pass.rebuilt).toContain("legs");
    expect(pass.priced).toBe(edges.length);
  });

  test("yields between batches of priced legs on a graph of several batches", async () => {
    // The snapshot's graph is under one batch: seed three batches' worth.
    const db = snapshotInMemory();
    const depart = Math.floor(Date.now() / 1000) + 6 * 3600;
    for (let i = 0; i < 650; i++) {
      addFlight(db, "N1WARM", `UA${7000 + i}`, "ORD", depart + i * 60, { arrivalAirport: "DEN" });
    }
    const reader = createReaderFactory(db)("UA");
    const edges = reader
      .getRouteGraphEdges()
      .filter((e) => e.departure_airport && e.arrival_airport);
    expect(edges.length).toBeGreaterThanOrEqual(650);
    let pauses = 0;
    const pass = await warmPlanner(reader, async () => {
      pauses++;
    });
    expect(pass.priced).toBe(edges.length);
    const batches = Math.floor(pass.priced / 200);
    expect(batches).toBeGreaterThanOrEqual(3);
    expect(pauses).toBe(pass.rebuilt.length + 1 + batches);
  });

  test("the hub's all-airline reader has no planner and warms nothing", async () => {
    const reader = createReaderFactory(openSnapshot())("ALL");
    expect(await warmPlanner(reader, async () => {})).toEqual({ rebuilt: [], priced: 0 });
  });
});
