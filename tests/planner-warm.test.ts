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

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { type ScopedReader, createReaderFactory } from "../src/database/reader";
import {
  PLANNER_WARM_INTERVAL_SEC,
  leftSinceListed,
  numbersMoved,
  warmMoves,
  warmPlanner,
} from "../src/scripts/starlink-predictor";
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
    const united = async () => (await app.warmPlanner()).find((p) => p.airline === "UA");
    expect((await united())?.rebuilt).toEqual(["model", "fleet", "legs", "days"]);
    expect(await united()).toEqual({ airline: "UA", rebuilt: [], priced: 0 });
  });

  test("yields after each rebuild and between batches of priced legs", async () => {
    const db = openSnapshot();
    const reader = createReaderFactory(db)("UA");
    let pauses = 0;
    const pass = await warmPlanner(reader, async () => {
      pauses++;
    });
    // And twice for the last move: once its legs are read, once it is found.
    expect(pauses).toBe(pass.rebuilt.length + 2 + Math.floor(pass.priced / 200));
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
    expect(pauses).toBe(pass.rebuilt.length + 2 + batches);
  });

  test("the hub's all-airline reader has no planner and warms nothing", async () => {
    const reader = createReaderFactory(openSnapshot())("ALL");
    expect(await warmPlanner(reader, async () => {})).toEqual({ rebuilt: [], priced: 0 });
  });
});

/** A reader of the snapshot that counts its reads of the logged week and of the weeks before it. */
function countedReader(scope: "UA" | "AS") {
  const reader = createReaderFactory(openSnapshot())(scope);
  const reads = { week: 0, before: 0 };
  const counted: ScopedReader = {
    ...reader,
    getAllFlightLegs: () => {
      reads.week++;
      return reader.getAllFlightLegs();
    },
    getPastFlightLegs: (from) => {
      reads.before++;
      return reader.getPastFlightLegs(from);
    },
  };
  return { counted, reads };
}

describe("the last move, read ahead", () => {
  afterEach(() => {
    setSystemTime();
  });
  const passes = [
    { scope: "UA", warm: warmPlanner, number: "UA1", pair: "SFO-SIN" },
    { scope: "AS", warm: warmMoves, number: "AS1", pair: "SEA-ANC" },
  ] as const;

  for (const { scope, warm, number, pair } of passes) {
    // What a route's list asks of each flight, and a question to the index alone.
    const list = (reader: ScopedReader) => leftSinceListed(reader, number, pair, null);
    const indexOnly = (reader: ScopedReader) =>
      numbersMoved(reader, new Date().toISOString().slice(0, 10), Math.floor(Date.now() / 1000));

    test(`${scope}: a request finds both parts read, also between two steps of a pass`, async () => {
      const t0 = Date.now();
      setSystemTime(t0);
      const { counted, reads } = countedReader(scope);
      await warm(counted, async () => {});
      expect(reads).toEqual({ week: 1, before: 1 });
      let asked = 0;
      // An hour of the server's ticks, a request in every gap.
      for (let tick = 1; tick * PLANNER_WARM_INTERVAL_SEC < 3600; tick++) {
        setSystemTime(t0 + tick * PLANNER_WARM_INTERVAL_SEC * 1000);
        const ask = async () => {
          const before = { ...reads };
          list(counted);
          expect(reads).toEqual(before);
          asked++;
        };
        await ask();
        await warm(counted, ask);
        await ask();
      }
      expect(asked).toBeGreaterThan(26);
      // Once for each index, and never again beside it.
      expect(reads.before).toBe(reads.week);
      expect(reads.week).toBeLessThanOrEqual(1 + Math.ceil(3600 / (3 * PLANNER_WARM_INTERVAL_SEC)));
    });

    test(`${scope}: a pass reads the move of an index that a request built without it`, async () => {
      const { counted, reads } = countedReader(scope);
      indexOnly(counted);
      expect(reads).toEqual({ week: 1, before: 0 });
      const pass = await warm(counted, async () => {});
      expect(pass.rebuilt).not.toContain("legs");
      expect(reads).toEqual({ week: 1, before: 1 });
      list(counted);
      expect(reads).toEqual({ week: 1, before: 1 });
    });

    test(`${scope}: on a cold start, a request in the first pause finds the index there`, async () => {
      const { counted, reads } = countedReader(scope);
      let asked = false;
      await warm(counted, async () => {
        if (asked || reads.week === 0) return;
        asked = true;
        list(counted);
      });
      expect(asked).toBe(true);
      // The request reads the move, and the pass doesn't read it again.
      expect(reads).toEqual({ week: 1, before: 1 });
    });

    test(`${scope}: a pass pauses after each of its reads, and before another airline's`, async () => {
      const { counted } = countedReader(scope);
      const did: string[] = [];
      const logged: ScopedReader = {
        ...counted,
        getAllFlightLegs: () => {
          did.push("week");
          return counted.getAllFlightLegs();
        },
        getPastFlightLegs: (from) => {
          did.push("before");
          return counted.getPastFlightLegs(from);
        },
      };
      const pass = async () => {
        did.length = 0;
        await warm(logged, async () => {
          did.push("pause");
        });
        return did.slice(did.findIndex((d) => d !== "pause")).slice(0, 5);
      };
      expect(await pass()).toEqual(["week", "pause", "before", "pause", "pause"]);
      // With an index that a request built, the pass reads and pauses alike.
      setSystemTime(Date.now() + 900_000);
      indexOnly(logged);
      expect((await pass()).slice(0, 3)).toEqual(["before", "pause", "pause"]);
    });
  }

  test("an airline whose moves aren't read warms nothing", async () => {
    for (const scope of ["HA", "QR", "ALL"] as const) {
      const reader = createReaderFactory(openSnapshot())(scope);
      expect(await warmMoves(reader, async () => {})).toEqual({ rebuilt: [], priced: 0 });
    }
  });

  test("the server's pass covers Alaska before United, and its lists answer as on a cold app", async () => {
    const cold = createApp(openSnapshot());
    const warm = createApp(openSnapshot());
    const pass = await warm.warmPlanner();
    expect(pass.map((p) => p.airline)).toEqual(["AS", "UA"]);
    expect(pass[0].rebuilt).toEqual(["legs"]);
    const AS = "alaskastarlinktracker.com";
    for (const pair of ["SEA&destination=ANC", "SEA&destination=PDX", "PDX&destination=SEA"]) {
      const path = `/api/route-flights?origin=${pair}`;
      expect(await bodyOf(warm, path, AS)).toEqual(await bodyOf(cold, path, AS));
    }
  });
});
