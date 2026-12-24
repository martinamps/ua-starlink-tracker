// Pins the callsign↔assignment matching rules and the shadow sweep's write path.
// Shadow only: nothing here may touch the serving tables.

import { describe, expect, test } from "bun:test";
import { metrics } from "../src/observability/metrics";
import {
  ADSB_PROVIDER_NAMES,
  AdsbSweepSkipped,
  activeSweepTails,
  callsignMatchesAssignment,
  classifyObservation,
  deriveCallsignFlight,
  memoryLedger,
  metaLedger,
  parseRetryAfter,
  runAdsbSweepShadow,
  sweepAdsbProviders,
} from "../src/scripts/adsb-sweep";
import { BROWSER_USER_AGENT } from "../src/utils/constants";
import { addFleet, addFlight, makeSyntheticDb } from "./helpers";

describe("callsign matching", () => {
  test.each([
    ["UAL1710", "UA1710", true],
    ["UAL1710", "UAL1710", true],
    ["SKW5753", "SKW5753", true],
    ["SKW5753", "OO5753", true],
    ["GJS4520", "G74520", true],
    ["RPA3640", "YX3640", true],
    ["UAL1710", "UA1711", false],
    ["SKW5753", "UA5753", false],
    ["DAL123", "UA123", false],
  ])("%s vs assigned %s -> %p", (callsign, assigned, expected) => {
    expect(callsignMatchesAssignment(callsign, assigned)).toBe(expected);
  });

  test("deriveCallsignFlight ignores non-UA-network callsigns", () => {
    expect(deriveCallsignFlight("DAL123")).toBeNull();
    expect(deriveCallsignFlight(null)).toBeNull();
    expect(deriveCallsignFlight("UAL204")).toEqual({ prefix: "UAL", num: 204 });
  });
});

describe("classifyObservation", () => {
  const aircraft = (callsign: string | null) => ({
    tail: "N73275",
    hex: "a98d0c",
    callsign,
    airborne: true,
    gs: 450,
    lat: 40,
    lon: -100,
    aircraftType: "B738",
  });

  test("classifies match, mismatch, no_assignment, no_callsign, non_revenue, low_speed", () => {
    expect(classifyObservation(aircraft("UAL1326"), ["UAL1326"]).result).toBe("match");
    expect(classifyObservation(aircraft("UAL1326"), ["UAL2436"]).result).toBe("mismatch");
    expect(classifyObservation(aircraft("UAL1326"), []).result).toBe("no_assignment");
    expect(classifyObservation(aircraft(null), ["UAL1326"]).result).toBe("no_callsign");
    expect(classifyObservation(aircraft("UAL8114"), ["UAL2436"]).result).toBe("non_revenue");
    expect(classifyObservation(aircraft("SKW9001"), []).result).toBe("non_revenue");
    expect(classifyObservation({ ...aircraft("UAL1326"), gs: 80 }, ["UAL1326"]).result).toBe(
      "low_speed"
    );
  });
});

describe("runAdsbSweepShadow", () => {
  function seedDb() {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    // Sweep reads united_fleet (full fleet, not just Starlink tails).
    addFleet(db, "N73275", "confirmed", { aircraftType: "Boeing 737-824" });
    addFleet(db, "N106SY", "confirmed", { aircraftType: "E175" });
    // One in-progress sector and one about to depart.
    addFlight(db, "N73275", "UAL1326", "AUS", now - 5 * 3600, { arrivalAirport: "IAH" });
    db.query("UPDATE upcoming_flights SET arrival_time = ? WHERE tail_number = 'N73275'").run(
      now + 3600
    );
    addFlight(db, "N106SY", "SKW6027", "SFO", now + 900, { arrivalAirport: "SLC" });
    return db;
  }

  const providerResponse = JSON.stringify({
    ac: [
      {
        r: "N73275",
        hex: "a98d0c",
        flight: "UAL1326 ",
        alt_baro: 35000,
        gs: 450,
        lat: 30,
        lon: -97,
        t: "B738",
      },
      {
        r: "N106SY",
        hex: "abc123",
        flight: "SKW5425",
        alt_baro: 20000,
        gs: 380,
        lat: 37,
        lon: -121,
        t: "E75L",
      },
    ],
  });

  test("records observations, classifies against assignments, and prunes nothing fresh", async () => {
    const db = seedDb();
    const fetcher = (async () => new Response(providerResponse, { status: 200 })) as typeof fetch;
    const result = await runAdsbSweepShadow(db, fetcher);
    expect(result.outcome).toBe("success");
    expect(result.airborne).toBe(2);
    expect(result.counts.match).toBe(1);
    expect(result.counts.mismatch).toBe(1);

    const sweeps = db.query("SELECT * FROM adsb_sweeps").all() as Array<Record<string, unknown>>;
    expect(sweeps.length).toBe(1);
    expect(sweeps[0].matched).toBe(1);
    expect(sweeps[0].mismatched).toBe(1);

    const obs = db
      .query(
        "SELECT tail_number, shadow_result, assigned_flight FROM adsb_observations ORDER BY tail_number"
      )
      .all() as Array<{ tail_number: string; shadow_result: string; assigned_flight: string }>;
    expect(obs.length).toBe(2);
    expect(obs.find((o) => o.tail_number === "N73275")?.shadow_result).toBe("match");
    expect(obs.find((o) => o.tail_number === "N106SY")?.shadow_result).toBe("mismatch");
    expect(obs.find((o) => o.tail_number === "N106SY")?.assigned_flight).toBe("SKW6027");
  });

  test("stamps airborne sightings for discovery scheduling, and nothing about wifi", async () => {
    const db = seedDb();
    addFleet(db, "N12345", "negative", { aircraftType: "Boeing 737-824", verifiedWifi: "Viasat" });
    const before = db
      .query("SELECT tail_number, starlink_status, verified_wifi FROM united_fleet ORDER BY 1")
      .all();
    const fetcher = (async () => new Response(providerResponse, { status: 200 })) as typeof fetch;
    await runAdsbSweepShadow(db, fetcher);

    const stamp = (tail: string) =>
      (
        db
          .query("SELECT adsb_last_airborne AS at FROM united_fleet WHERE tail_number = ?")
          .get(tail) as {
          at: number | null;
        }
      ).at;
    expect(stamp("N73275")).toBeGreaterThan(0);
    expect(stamp("N106SY")).toBeGreaterThan(0);
    expect(stamp("N12345")).toBeNull(); // not in the provider's answer
    expect(
      db
        .query("SELECT tail_number, starlink_status, verified_wifi FROM united_fleet ORDER BY 1")
        .all()
    ).toEqual(before);
  });

  test("reports error without writing when every provider fails", async () => {
    const db = seedDb();
    const fetcher = (async () => new Response("nope", { status: 500 })) as typeof fetch;
    const result = await runAdsbSweepShadow(db, fetcher);
    expect(result.outcome).toBe("error");
    expect(db.query("SELECT COUNT(*) AS n FROM adsb_sweeps").get()).toEqual({ n: 0 });
  });
});

describe("provider failover", () => {
  // Fetcher that fails for the named providers (matched on host) and serves an
  // empty-but-valid payload otherwise, recording the order it was called in.
  function fetcherFailing(failHosts: string[], order: string[]): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = String(input);
      const host = new URL(url).host;
      order.push(host);
      if (failHosts.some((h) => host.includes(h))) {
        return new Response("nope", { status: 503 });
      }
      return new Response(JSON.stringify({ ac: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  }

  test("adsb.fi is tried first, adsb.lol is the backup", async () => {
    const order: string[] = [];
    const res = await sweepAdsbProviders(["N12345"], fetcherFailing([], order));
    expect(order[0]).toContain("adsb.fi");
    expect(res.stats.provider).toBe("adsb.fi");
  });

  test("falls over to the next provider and reports the one that answered", async () => {
    const order: string[] = [];
    const res = await sweepAdsbProviders(["N12345"], fetcherFailing(["adsb.fi"], order));
    expect(res.stats.provider).toBe("adsb.lol");
    expect(order).toEqual(["opendata.adsb.fi", "api.adsb.lol"]);
  });

  test("emits a per-provider error metric, not just a warn", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === "vendor.request") calls.push((tags ?? {}) as Record<string, unknown>);
      original(name, tags);
    };
    try {
      await sweepAdsbProviders(["N12345"], fetcherFailing(["adsb.fi", "adsb.lol"], [])).catch(
        () => undefined
      );
    } finally {
      metrics.increment = original;
    }
    // The monitor watches vendor:adsb + status:error. Before this, only a total
    // blackout emitted it, so ~1,470 real failures/day read as zero.
    const failures = calls.filter((t) => t.vendor === "adsb" && t.status === "error");
    expect(failures.length).toBe(2);
    expect(failures.map((t) => t.provider).sort()).toEqual(["adsb.fi", "adsb.lol"]);
    expect(failures.every((t) => t.type === "provider")).toBe(true);
  });

  test("latencyMs spans the whole failover, not just the winning provider", async () => {
    const slow = (async (input: RequestInfo | URL) => {
      const host = new URL(String(input)).host;
      if (host.includes("adsb.fi")) {
        await new Promise((r) => setTimeout(r, 60));
        return new Response("nope", { status: 503 });
      }
      return new Response(JSON.stringify({ ac: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const res = await sweepAdsbProviders(["N12345"], slow);
    expect(res.stats.provider).toBe("adsb.lol");
    // Must include the 60ms burned on the failed first provider.
    expect(res.stats.latencyMs).toBeGreaterThanOrEqual(55);
  });

  test("throws only when every provider fails", async () => {
    const order: string[] = [];
    await expect(
      sweepAdsbProviders(["N12345"], fetcherFailing(["adsb.fi", "adsb.lol"], order))
    ).rejects.toThrow(/all ADS-B providers failed/);
    expect(order.length).toBe(2);
  });
});

describe("the sweep names itself", () => {
  // adsb.fi and adsb.lol are free community feeds. The sweep
  // reads them as this tracker, never under a browser's name.
  test("every provider is asked under the tracker's own client name", async () => {
    const seen: Array<{ host: string; ua: string | null }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const host = new URL(String(input)).host;
      seen.push({ host, ua: new Headers(init?.headers).get("User-Agent") });
      return new Response("nope", { status: 503 });
    }) as unknown as typeof fetch;
    await sweepAdsbProviders(["N12345"], fetcher).catch(() => undefined);

    expect(seen.map((s) => s.host).sort()).toEqual(["api.adsb.lol", "opendata.adsb.fi"]);
    for (const { ua } of seen) {
      expect(ua).not.toBeNull();
      expect(ua).not.toBe(BROWSER_USER_AGENT);
      expect(ua).not.toMatch(/Mozilla|Chrome|Safari|AppleWebKit/);
      expect(ua).toContain("ua-starlink-tracker");
      expect(ua).toContain("https://unitedstarlinktracker.com");
    }
  });
});

describe("good citizen of the free feeds", () => {
  const ok = () =>
    new Response(JSON.stringify({ ac: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const fleet = Array.from({ length: 250 }, (_, i) => `N${10000 + i}`);
  const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);

  function stub(answer: (host: string) => Response | Promise<Response>, hosts: string[]) {
    return (async (input: RequestInfo | URL) => {
      const host = new URL(String(input)).host;
      hosts.push(host);
      return answer(host);
    }) as unknown as typeof fetch;
  }
  const noPause = async () => {};

  test("airplanes.live is never asked: it refused every try for two weeks", () => {
    expect(ADSB_PROVIDER_NAMES).toEqual(["adsb.fi", "adsb.lol"]);
  });

  test("adsb.lol is asked only for the tails in or near the air, five seconds a page", async () => {
    const hosts: string[] = [];
    const pauses: number[] = [];
    const urls: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      hosts.push(new URL(url).host);
      if (url.includes("adsb.fi")) return new Response("down", { status: 522 });
      urls.push(url);
      return ok();
    }) as unknown as typeof fetch;
    const active = fleet.slice(0, 150);
    const res = await sweepAdsbProviders(fleet, fetcher, "ua", {
      activeTails: () => active,
      pause: async (ms) => void pauses.push(ms),
      nowMs: () => T0,
    });
    expect(res.stats.provider).toBe("adsb.lol");
    expect(res.stats.requests).toBe(2);
    expect(urls.join(",")).toContain(active[149]);
    expect(urls.join(",")).not.toContain(fleet[150]);
    expect(pauses).toEqual([5000]);
  });

  test("adsb.fi still pages the whole fleet at its 1-a-second rule", async () => {
    const pauses: number[] = [];
    const res = await sweepAdsbProviders(fleet, stub(ok, []), "ua", {
      activeTails: () => fleet.slice(0, 10),
      pause: async (ms) => void pauses.push(ms),
    });
    expect(res.stats.provider).toBe("adsb.fi");
    expect(res.stats.requests).toBe(3);
    expect(pauses.every((ms) => ms >= 1000)).toBe(true);
  });

  test("a 429 with Retry-After rests adsb.lol for exactly that long, across sweeps", async () => {
    const ledger = memoryLedger();
    let now = T0;
    const hosts: string[] = [];
    const fetcher = stub(
      (host) =>
        host.includes("adsb.fi")
          ? new Response("down", { status: 522 })
          : new Response("slow down", { status: 429, headers: { "Retry-After": "600" } }),
      hosts
    );
    const opts = { ledger, nowMs: () => now, pause: noPause };
    await expect(sweepAdsbProviders(["N1"], fetcher, "ua", opts)).rejects.toThrow(/all ADS-B/);
    expect(hosts.filter((h) => h.includes("adsb.lol")).length).toBe(1);

    now += 599_000;
    await expect(sweepAdsbProviders(["N1"], fetcher, "ua", opts)).rejects.toThrow(/all ADS-B/);
    expect(hosts.filter((h) => h.includes("adsb.lol")).length).toBe(1);

    now += 2_000;
    await expect(sweepAdsbProviders(["N1"], fetcher, "ua", opts)).rejects.toThrow(/all ADS-B/);
    expect(hosts.filter((h) => h.includes("adsb.lol")).length).toBe(2);
  });

  test("a 429 without Retry-After still rests the feed rather than asking again next sweep", async () => {
    const ledger = memoryLedger();
    const fetcher = stub(
      (host) =>
        host.includes("adsb.fi")
          ? new Response("down", { status: 522 })
          : new Response("slow down", { status: 429 }),
      []
    );
    await sweepAdsbProviders(["N1"], fetcher, "ua", { ledger, nowMs: () => T0 }).catch(() => {});
    expect(ledger.read("adsb.lol").restUntil).toBeGreaterThan(T0 / 1000 + 60);
  });

  test("adsb.lol's day is capped under its stated 500, counted in its epoch-aligned bucket", async () => {
    const ledger = memoryLedger();
    const hosts: string[] = [];
    const fetcher = stub(
      (host) => (host.includes("adsb.fi") ? new Response("down", { status: 522 }) : ok()),
      hosts
    );
    const day = Math.floor(T0 / 1000 / 86400);
    ledger.write("adsb.lol", { restUntil: 0, failures: 0, day, used: 299 });
    // Two pages needed, one left: the backup isn't started on a sweep it can't finish.
    await expect(
      sweepAdsbProviders(fleet.slice(0, 150), fetcher, "ua", { ledger, nowMs: () => T0 })
    ).rejects.toThrow(/all ADS-B/);
    expect(hosts.some((h) => h.includes("adsb.lol"))).toBe(false);

    // The next bucket starts at the next multiple of 86,400 s, not at a local midnight.
    const nextDay = (day + 1) * 86400 * 1000;
    const res = await sweepAdsbProviders(fleet.slice(0, 150), fetcher, "ua", {
      ledger,
      nowMs: () => nextDay,
      pause: noPause,
    });
    expect(res.stats.provider).toBe("adsb.lol");
    expect(ledger.read("adsb.lol")).toMatchObject({ day: day + 1, used: 2 });
  });

  test("a request that times out still counts against the day", async () => {
    const ledger = memoryLedger();
    const fetcher = (async (input: RequestInfo | URL) => {
      if (String(input).includes("adsb.fi")) return new Response("down", { status: 522 });
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    await sweepAdsbProviders(["N1"], fetcher, "ua", { ledger, nowMs: () => T0 }).catch(() => {});
    expect(ledger.read("adsb.lol").used).toBe(1);
  });

  test("adsb.fi rests 30 minutes after three failed sweeps, and the backup carries on", async () => {
    const ledger = memoryLedger();
    let now = T0;
    const hosts: string[] = [];
    const fetcher = stub(
      (host) => (host.includes("adsb.fi") ? new Response("down", { status: 522 }) : ok()),
      hosts
    );
    const opts = { ledger, nowMs: () => now, pause: noPause };
    for (let i = 0; i < 3; i++) {
      const res = await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
      expect(res.stats.provider).toBe("adsb.lol");
      now += 300_000;
    }
    hosts.length = 0;
    for (let i = 0; i < 5; i++) {
      const res = await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
      expect(res.stats.provider).toBe("adsb.lol");
      now += 300_000;
    }
    // While it rests, nothing goes to adsb.fi and every sweep still lands.
    expect(hosts).toEqual(Array(5).fill("api.adsb.lol"));
    now = T0 + 2 * 300_000 + 30 * 60_000 + 1_000;
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
    expect(hosts.at(-2)).toBe("opendata.adsb.fi");
  });

  test("a success clears adsb.fi's run of failures", async () => {
    const ledger = memoryLedger();
    let fiDown = true;
    const fetcher = stub(
      (host) => (host.includes("adsb.fi") && fiDown ? new Response("x", { status: 522 }) : ok()),
      []
    );
    const opts = { ledger, nowMs: () => T0, pause: noPause };
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
    fiDown = false;
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts);
    expect(ledger.read("adsb.fi")).toMatchObject({ failures: 0, restUntil: 0 });
  });

  test("with every feed resting, nothing is asked and the sweep is skipped, not failed", async () => {
    const ledger = memoryLedger();
    const until = T0 / 1000 + 600;
    for (const name of ADSB_PROVIDER_NAMES) {
      ledger.write(name, { restUntil: until, failures: 0, day: 0, used: 0 });
    }
    const hosts: string[] = [];
    await expect(
      sweepAdsbProviders(["N1"], stub(ok, hosts), "ua", { ledger, nowMs: () => T0 })
    ).rejects.toBeInstanceOf(AdsbSweepSkipped);
    expect(hosts).toEqual([]);
  });

  test("rests and the day's count survive a restart: they live in meta", async () => {
    const db = makeSyntheticDb();
    addFleet(db, "N73275", "confirmed", { aircraftType: "Boeing 737-824" });
    addFlight(db, "N73275", "UA1", "SFO", T0 / 1000 + 600, { arrivalAirport: "LAX" });
    const fetcher = stub(
      (host) =>
        host.includes("adsb.fi")
          ? new Response("down", { status: 522 })
          : new Response("slow down", { status: 429, headers: { "Retry-After": "900" } }),
      []
    );
    const first = await runAdsbSweepShadow(db, fetcher, { nowMs: () => T0, pause: noPause });
    expect(first.outcome).toBe("error");
    const state = metaLedger(db).read("adsb.lol");
    expect(state.restUntil).toBe(Math.floor(T0 / 1000) + 900);
    expect(state.used).toBe(1);
  });

  test("a skipped sweep writes nothing and reports no vendor error", async () => {
    const db = makeSyntheticDb();
    addFleet(db, "N73275", "confirmed", { aircraftType: "Boeing 737-824" });
    const ledger = metaLedger(db);
    for (const name of ADSB_PROVIDER_NAMES) {
      ledger.write(name, { restUntil: T0 / 1000 + 600, failures: 0, day: 0, used: 0 });
    }
    const calls: Array<Record<string, unknown>> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === "vendor.request") calls.push((tags ?? {}) as Record<string, unknown>);
      original(name, tags);
    };
    try {
      const res = await runAdsbSweepShadow(db, stub(ok, []), { nowMs: () => T0 });
      expect(res.outcome).toBe("skipped");
    } finally {
      metrics.increment = original;
    }
    expect(calls).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM adsb_sweeps").get()).toEqual({ n: 0 });
  });

  test("the active list is scheduled-near-now tails plus tails just seen airborne", () => {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    for (const t of ["N1AA", "N2AA", "N3AA", "N4AA"]) addFleet(db, t, "confirmed");
    addFlight(db, "N1AA", "UA1", "SFO", now + 20 * 60, { arrivalAirport: "LAX" });
    addFlight(db, "N2AA", "UA2", "SFO", now + 5 * 3600, { arrivalAirport: "LAX" });
    db.query(
      `INSERT INTO adsb_observations (observed_at, tail_number, airborne, provider)
       VALUES (?, 'N3AA', 1, 'adsb.fi'), (?, 'N4AA', 1, 'adsb.fi')`
    ).run(now - 10 * 60, now - 3 * 3600);
    expect(activeSweepTails(db, ["N1AA", "N2AA", "N3AA", "N4AA"], now)).toEqual(["N1AA", "N3AA"]);
  });

  test("Retry-After reads seconds or an HTTP date", () => {
    expect(parseRetryAfter("120", T0)).toBe(120);
    expect(parseRetryAfter(new Date(T0 + 90_000).toUTCString(), T0)).toBe(90);
    expect(parseRetryAfter("Tuesday, 15-Dec-26 12:01:30 GMT", T0)).toBe(90);
    expect(
      parseRetryAfter("Tue Dec 15 12:01:30 2026", T0 + new Date(T0).getTimezoneOffset() * 60_000)
    ).toBe(90);
    expect(parseRetryAfter(null, T0)).toBeNull();
    expect(parseRetryAfter("soon", T0)).toBeNull();
  });

  test("a negative or malformed Retry-After is no Retry-After, never a zero wait", () => {
    // Date.parse reads "-1" and "2" as dates in 2001, which came out as 0 s.
    for (const bad of ["-1", "-120", "+5", "1.5", "12abc", "Infinity", " "]) {
      expect(parseRetryAfter(bad, T0)).toBeNull();
    }
  });

  test("a 429 with Retry-After -1 rests the feed its default 30 minutes", async () => {
    const ledger = memoryLedger();
    let now = T0;
    const hosts: string[] = [];
    const fetcher = stub(
      (host) =>
        host.includes("adsb.fi")
          ? new Response("down", { status: 522 })
          : new Response("slow down", { status: 429, headers: { "Retry-After": "-1" } }),
      hosts
    );
    const opts = { ledger, nowMs: () => now, pause: noPause };
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts).catch(() => {});
    expect(ledger.read("adsb.lol").restUntil).toBe(T0 / 1000 + 30 * 60);
    now += 5 * 60_000;
    await sweepAdsbProviders(["N1"], fetcher, "ua", opts).catch(() => {});
    expect(hosts.filter((h) => h.includes("adsb.lol")).length).toBe(1);
  });

  test("a huge Retry-After is still capped at 25 hours", async () => {
    const ledger = memoryLedger();
    const fetcher = stub(
      (host) =>
        host.includes("adsb.fi")
          ? new Response("down", { status: 522 })
          : new Response("x", { status: 429, headers: { "Retry-After": "99999999" } }),
      []
    );
    await sweepAdsbProviders(["N1"], fetcher, "ua", { ledger, nowMs: () => T0 }).catch(() => {});
    expect(ledger.read("adsb.lol").restUntil).toBe(T0 / 1000 + 25 * 3600);
  });

  test("with nothing in or near the air, adsb.lol is asked nothing, not the whole fleet", async () => {
    const ledger = memoryLedger();
    const hosts: string[] = [];
    const down = stub(() => new Response("down", { status: 522 }), hosts);
    const opts = { ledger, activeTails: () => [], nowMs: () => T0, pause: noPause };
    await expect(sweepAdsbProviders(fleet, down, "ua", opts)).rejects.toThrow(/all ADS-B/);
    expect(hosts.some((h) => h.includes("adsb.lol"))).toBe(false);
    expect(ledger.read("adsb.lol").used).toBe(0);

    // With adsb.fi resting too, nothing at all is asked: the sweep is skipped.
    ledger.write("adsb.fi", { restUntil: T0 / 1000 + 600, failures: 0, day: 0, used: 0 });
    hosts.length = 0;
    await expect(sweepAdsbProviders(fleet, down, "ua", opts)).rejects.toBeInstanceOf(
      AdsbSweepSkipped
    );
    expect(hosts).toEqual([]);
  });

  test("the sweep log records the tails each feed was asked, not the whole fleet", async () => {
    const db = makeSyntheticDb();
    const now = Math.floor(Date.now() / 1000);
    for (const t of ["N1AA", "N2AA", "N3AA"]) addFleet(db, t, "confirmed");
    addFlight(db, "N1AA", "UA1", "SFO", now + 10 * 60, { arrivalAirport: "LAX" });
    let fiDown = true;
    const fetcher = stub(
      (host) => (host.includes("adsb.fi") && fiDown ? new Response("down", { status: 522 }) : ok()),
      []
    );
    const backup = await runAdsbSweepShadow(db, fetcher, { pause: noPause });
    expect(backup.outcome).toBe("success");
    fiDown = false;
    await runAdsbSweepShadow(db, fetcher, { pause: noPause });
    const rows = db
      .query("SELECT provider, tails_queried FROM adsb_sweeps ORDER BY id")
      .all() as Array<{ provider: string; tails_queried: number }>;
    expect(rows).toEqual([
      { provider: "adsb.lol", tails_queried: 1 },
      { provider: "adsb.fi", tails_queried: 3 },
    ]);
  });

  // The job runner abandons a sweep stuck past 8 minutes and starts the next,
  // while the first may still be paging adsb.lol.
  async function overlappingSweeps(ledger: ReturnType<typeof memoryLedger>) {
    const fetcher = stub(
      (host) => (host.includes("adsb.fi") ? new Response("down", { status: 522 }) : ok()),
      []
    );
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let firstPaused = () => {};
    const paused = new Promise<void>((r) => {
      firstPaused = r;
    });
    const active = fleet.slice(0, 150);
    const first = sweepAdsbProviders(fleet, fetcher, "ua", {
      ledger,
      activeTails: () => active,
      nowMs: () => T0,
      pause: async () => {
        firstPaused();
        await gate;
      },
    });
    await paused;
    await sweepAdsbProviders(fleet, fetcher, "ua", {
      ledger,
      activeTails: () => active,
      nowMs: () => T0,
      pause: noPause,
    });
    release();
    await first;
  }

  test("overlapping sweeps lose none of the day's requests", async () => {
    const ledger = memoryLedger();
    await overlappingSweeps(ledger);
    // Two pages each.
    expect(ledger.read("adsb.lol").used).toBe(4);
  });

  test("overlapping sweeps lose none of the day's requests in meta either", async () => {
    const ledger = metaLedger(makeSyntheticDb());
    await overlappingSweeps(ledger);
    expect(ledger.read("adsb.lol").used).toBe(4);
  });
});
