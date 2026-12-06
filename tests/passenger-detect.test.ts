// CIDR matching, geofeed parsing, the passenger-probe trust model (server
// records its own geofeed verdict, never trusts client claims), and the
// contract between the banner's privacy sentence and what a report stores.

import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { PassengerBanner } from "../src/components/passenger-banner";
import {
  expirePassengerDedupeKeys,
  prunePassengerReports,
  replaceStarlinkPrefixes,
} from "../src/database/database";
import { COUNTERS, metrics, normalizeAirborneMatch } from "../src/observability";
import { parseGeofeed, runGeofeedSync } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import {
  DEDUPE_KEY_PREFIX,
  PASSENGER_PROBE_PATH,
  PROBE_SNIPPET,
  StarlinkIpDetector,
  handlePassengerProbe,
  postedByOurPage,
} from "../src/server/passenger-detect";
import {
  DEDUPE_KEY_MAX_LIFE_SEC,
  DEDUPE_KEY_SWEEP_INTERVAL_SEC,
  DEDUPE_WINDOW_SEC,
  MAX_REPORTS_PER_DAY,
  MAX_REPORT_ROWS,
  PASSENGER_REPORT_COLUMNS,
  PASSENGER_REPORT_PRIVACY_NOTE,
} from "../src/server/passenger-report-fields";
import { PrefixSet, dedupePrefix, ipToBigint, parseCidr } from "../src/utils/ip-prefix";
import { makeSyntheticDb } from "./helpers";

const ROOT = join(import.meta.dir, "..");

// The two prefixes observed live on UA2019 / N73275 (2026-06-13).
const UA2019_V4 = "74.244.242.0/24";
const UA2019_V6 = "2605:59ca:8010::/45";
const ONBOARD_IP_V4 = "74.244.242.158";
const ONBOARD_IP_V6 = "2605:59ca:8015:b40:f410:c136:b5cc:9db0";

const FEED = `# RFC 8805 — geofeed
${UA2019_V4},US,US-IL,Chicago,
${UA2019_V6},US,US-IL,Chicago,
9.246.0.0/24,FR,FR-IDF,Paris,
2a0d:3340::/32,DE,,Frankfurt,
not-a-cidr,XX,,,
`;

describe("ip-prefix", () => {
  test("v4 + v6 round-trip and CIDR bounds", () => {
    expect(ipToBigint("74.244.242.158")?.value).toBe(0x4af4f29en);
    expect(ipToBigint("::1")?.value).toBe(1n);
    expect(ipToBigint("999.0.0.1")).toBeNull();
    expect(ipToBigint("2605::1::2")).toBeNull();
    const p = parseCidr(UA2019_V6)!;
    expect(p.v6).toBe(true);
    expect(p.hi - p.lo).toBe((1n << 83n) - 1n);
  });

  test("malformed input returns null instead of throwing", () => {
    // attacker-set XFF must never RangeError
    expect(ipToBigint("::1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(ipToBigint("1:2:3:4:5:6:7:8:9")).toBeNull();
    // empty/zero mask is rejected, not match-everything
    expect(parseCidr("1.2.3.4/")).toBeNull();
    expect(parseCidr("1.2.3.4/0")).toBeNull();
    expect(parseCidr("2001::/0")).toBeNull();
    expect(parseCidr("1.2.3.4/33")).toBeNull();
  });

  test("PrefixSet matches inside, rejects outside, coalesces overlaps", () => {
    const set = new PrefixSet(parseGeofeed(FEED));
    expect(set.contains(ONBOARD_IP_V4)).toBe(true);
    expect(set.contains(ONBOARD_IP_V6)).toBe(true);
    expect(set.contains("8.8.8.8")).toBe(false);
    expect(set.contains("2605:59ca:8020::1")).toBe(false);
    expect(set.contains("garbage")).toBe(false);
    // a nested /24 must not shadow its enclosing /16
    const nested = new PrefixSet([parseCidr("10.0.0.0/16")!, parseCidr("10.0.5.0/24")!]);
    expect(nested.contains("10.0.6.1")).toBe(true);
    expect(nested.contains("10.1.0.1")).toBe(false);
    // /56 dedupe key collapses one plane's clients to a single bucket.
    expect(dedupePrefix(ONBOARD_IP_V6)).toBe(dedupePrefix("2605:59ca:8015:b40::abcd"));
  });
});

describe("geofeed sync", () => {
  test("stores parsed prefixes; refuses to blank the table on a thin body", async () => {
    const db = makeSyntheticDb();
    const big = Array.from({ length: 200 }, (_, i) => `10.${i >> 8}.${i & 255}.0/24,,,,`).join(
      "\n"
    );
    const ok = await runGeofeedSync(db, async () => `${FEED}\n${big}`);
    expect(ok.outcome).toBe("success");
    expect(ok.prefixes).toBeGreaterThan(200);

    const detector = new StarlinkIpDetector(db);
    expect(detector.match(ONBOARD_IP_V4)).toBe(true);

    // A short body (CDN error page, partial fetch) keeps yesterday's table.
    const thin = await runGeofeedSync(db, async () => "9.0.0.0/24,,,\n");
    expect(thin.outcome).toBe("error");
    expect(detector.match(ONBOARD_IP_V4)).toBe(true);
  });
});

describe("passenger-probe trust model", () => {
  function seeded() {
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    return { db, detect: new StarlinkIpDetector(db) };
  }

  test("records server-seen geofeed verdict and normalizes claims", () => {
    const { db, detect } = seeded();
    const result = handlePassengerProbe(db, ONBOARD_IP_V4, detect.match(ONBOARD_IP_V4), {
      source: "probe",
      outcome: "onboard_api",
      claimed_flight: "UAL2019",
      claimed_tail: "n73275",
      claimed_date: "2026-06-13",
    });
    expect(result).toBe("stored");
    const row = db.query("SELECT * FROM passenger_reports").get() as Record<string, unknown>;
    expect(row.in_geofeed).toBe(1);
    expect(row.claimed_flight).toBe("UA2019");
    expect(row.claimed_tail).toBe("N73275");
    expect(row.ip).toBe("");
  });

  test("off-geofeed forged report is stored with in_geofeed=0", () => {
    const { db, detect } = seeded();
    handlePassengerProbe(db, "8.8.8.8", detect.match("8.8.8.8"), {
      outcome: "onboard_api",
      claimed_flight: "UA2019",
      claimed_tail: "N73275",
    });
    const row = db
      .query("SELECT in_geofeed, airborne_match FROM passenger_reports")
      .get() as Record<string, unknown>;
    expect(row.in_geofeed).toBe(0);
    expect(row.airborne_match).toBe(0);
  });

  test("the counter carries the stored airborne match as a closed tag", () => {
    const { db } = seeded();
    const now = Math.floor(Date.now() / 1000);
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N73275', 'UA2019', 'ORD', 'DEN', ?, ?, ?, 'UA')`
    ).run(now - 3600, now + 3600, now);
    const seen: Array<Record<string, string | number | boolean> | undefined> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.PASSENGER_PROBE) seen.push(tags);
    };
    try {
      const manual = { source: "manual", outcome: "manual_report" };
      handlePassengerProbe(db, ONBOARD_IP_V4, true, { ...manual, claimed_flight: "UA2019" });
      handlePassengerProbe(db, ONBOARD_IP_V4, true, { ...manual, claimed_flight: "UA1" });
      handlePassengerProbe(db, ONBOARD_IP_V4, true, { source: "probe", outcome: "timeout" });
      handlePassengerProbe(db, ONBOARD_IP_V4, true, { ...manual, claimed_flight: "<b>" });
      // Outside Starlink's range the stored flag is 0, and the tag follows it.
      handlePassengerProbe(db, "8.8.8.8", false, { ...manual, claimed_flight: "UA2019" });
    } finally {
      metrics.increment = original;
    }
    expect(seen.map((t) => t?.airborne_match)).toEqual(["yes", "no", "none", "none", "no"]);
    expect(seen.every((t) => typeof t?.airline === "string")).toBe(true);
    const stored = db
      .query(
        "SELECT airborne_match FROM passenger_reports WHERE claimed_flight = 'UA2019' ORDER BY id"
      )
      .all() as Array<{ airborne_match: number }>;
    expect(stored[0].airborne_match).toBe(1);
    for (const hostile of [undefined, null, "", "UA2019\n,env:prod"]) {
      for (const matched of [true, false]) {
        expect(["yes", "no", "none"]).toContain(normalizeAirborneMatch(hostile, matched));
      }
    }
  });

  test("dedupes by /56 prefix + source; auto-probe never swallows manual", () => {
    const { db } = seeded();
    const probe = { source: "probe", outcome: "onboard_unreachable" };
    handlePassengerProbe(db, ONBOARD_IP_V6, true, probe);
    expect(handlePassengerProbe(db, "2605:59ca:8015:b40::1", true, probe)).toBe("duplicate");
    // The page-load probe row must NOT dedupe out a manual banner submission
    // seconds later (same network, different source).
    const manual = handlePassengerProbe(db, ONBOARD_IP_V6, true, {
      source: "manual",
      outcome: "manual_report",
      claimed_flight: "UA2019",
    });
    expect(manual).toBe("stored");
    expect(db.query("SELECT source FROM passenger_reports ORDER BY id").all()).toEqual([
      { source: "probe" },
      { source: "manual" },
    ]);
  });

  test("rejects malformed claims by clamping to null, not erroring", () => {
    const { db } = seeded();
    handlePassengerProbe(db, ONBOARD_IP_V4, true, {
      outcome: "Made; DROP--",
      claimed_flight: "<script>alert(1)</script>",
      claimed_tail: "DROP TABLE",
      claimed_date: "yesterday",
    });
    const row = db.query("SELECT * FROM passenger_reports").get() as Record<string, unknown>;
    expect(row.claimed_flight).toBeNull();
    expect(row.claimed_tail).toBeNull();
    expect(row.claimed_date).toBeNull();
    expect(row.outcome).toBe("other");
  });

  test("probe snippet beacons to /api/passenger-probe and the CSP-allowed origin", () => {
    expect(PROBE_SNIPPET).toContain("/api/passenger-probe");
    expect(PROBE_SNIPPET).toContain("onboard.united.com");
  });
});

// The banner tells a reporting visitor what we keep. These tests are the tie
// between that sentence and the row: change one without the other and they fail.
describe("banner privacy sentence matches what a report stores", () => {
  const UA_HOST = "unitedstarlinktracker.com";
  const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605.1.15";
  const ROUTER_ID = "router-0123456789";
  type Row = Record<string, unknown>;

  /** The banner's own request, plus the identifying extras a browser or a
   * forged client could add, sent through the real route. */
  async function report(ip: string): Promise<{ row: Row; db: ReturnType<typeof makeSyntheticDb> }> {
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    const res = await createApp(db).dispatch(
      new Request(`https://${UA_HOST}/api/passenger-probe`, {
        method: "POST",
        headers: {
          host: UA_HOST,
          "cf-connecting-ip": ip,
          "user-agent": USER_AGENT,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          source: "manual",
          outcome: "manual_report",
          claimed_flight: "UA2019",
          router_id: ROUTER_ID,
        }),
      })
    );
    // A typed flight is answered with our stored plane (onboard-answer.test.ts).
    expect(res.status).toBe(200);
    const rows = db.query("SELECT * FROM passenger_reports").all() as Row[];
    expect(rows).toHaveLength(1);
    return { row: rows[0], db };
  }

  const columnsOf = (kind: string) =>
    Object.entries(PASSENGER_REPORT_COLUMNS)
      .filter(([, use]) => use.kind === kind)
      .map(([name]) => name);

  test("every column of the table is classified, so a new one cannot be added silently", () => {
    const db = makeSyntheticDb();
    const actual = (db.query("PRAGMA table_info(passenger_reports)").all() as { name: string }[])
      .map((c) => c.name)
      .sort();
    expect(actual).toEqual(Object.keys(PASSENGER_REPORT_COLUMNS).sort());
  });

  test("the banner shows the sentence, and the sentence names every disclosed column", () => {
    const html = renderToStaticMarkup(PassengerBanner({ site: SITES.united }));
    const text = html.replaceAll("&#x27;", "'");
    expect(text).toContain(PASSENGER_REPORT_PRIVACY_NOTE);
    for (const use of Object.values(PASSENGER_REPORT_COLUMNS)) {
      if (use.kind === "disclosed") expect(PASSENGER_REPORT_PRIVACY_NOTE).toContain(use.says);
      if (use.kind === "derived") {
        for (const from of use.from) expect(PASSENGER_REPORT_COLUMNS[from].kind).toBe("disclosed");
      }
    }
  });

  for (const ip of [ONBOARD_IP_V4, ONBOARD_IP_V6]) {
    test(`a report from ${ip.includes(":") ? "IPv6" : "IPv4"} stores what the sentence names and nothing else`, async () => {
      const { row } = await report(ip);

      for (const col of columnsOf("blank")) {
        expect([col, row[col] ?? ""]).toEqual([col, ""]);
      }
      expect(row.source).toBe("manual");
      expect(row.outcome).toBe("manual_report");
      expect(row.claimed_flight).toBe("UA2019");
      expect(row.in_geofeed).toBe(1);
      expect(typeof row.reported_at).toBe("number");
      expect([0, 1]).toContain(row.airborne_match as number);

      // The dedupe key is a keyed hash: no part of the row reads back as the
      // address, its readable prefix, the browser or the router.
      expect(row.ip_prefix).toMatch(/^h:[0-9a-f]{32}$/);
      const stored = JSON.stringify(row);
      for (const secret of [ip, dedupePrefix(ip)!, USER_AGENT, "Mozilla", ROUTER_ID]) {
        expect(stored).not.toContain(secret);
      }
    });
  }

  test("the scrambled network code still blocks a repeat, then is erased on time", async () => {
    const { row, db } = await report(ONBOARD_IP_V4);
    const body = { source: "manual", outcome: "manual_report", claimed_flight: "UA2019" };
    // Another seat on the same plane shares the /24, so it is one report.
    expect(handlePassengerProbe(db, "74.244.242.7", true, body)).toBe("duplicate");

    const at = row.reported_at as number;
    expect(expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC, at + DEDUPE_WINDOW_SEC - 1)).toBe(0);
    expect(expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC, at + DEDUPE_WINDOW_SEC)).toBe(1);
    const after = db.query("SELECT * FROM passenger_reports").get() as Row;
    expect(after).toEqual({ ...row, ip_prefix: "" });

    // "Within a day" is the sentence's promise: the window plus the longest
    // wait for the sweep (server.ts) has to fit inside it.
    expect(PASSENGER_REPORT_PRIVACY_NOTE).toContain("erase it within a day");
    expect(DEDUPE_KEY_MAX_LIFE_SEC).toBe(24 * 3600);
    expect(DEDUPE_WINDOW_SEC + DEDUPE_KEY_SWEEP_INTERVAL_SEC).toBeLessThanOrEqual(
      DEDUPE_KEY_MAX_LIFE_SEC
    );
  });

  test("the sweep leaves rows from before this change exactly as they were", () => {
    const db = makeSyntheticDb();
    db.query(
      `INSERT INTO passenger_reports
         (reported_at, ip, ip_prefix, in_geofeed, source, outcome, ua_hash)
       VALUES (1, ?, ?, 1, 'probe', 'onboard_reachable', 'abcdef0123456789')`
    ).run(ONBOARD_IP_V4, dedupePrefix(ONBOARD_IP_V4));
    const before = db.query("SELECT * FROM passenger_reports").all();
    expect(expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC)).toBe(0);
    expect(db.query("SELECT * FROM passenger_reports").all()).toEqual(before);
    expect(DEDUPE_KEY_PREFIX).toBe("h:");
  });
});

// What a caller that is not our page, or not the banner's audience, can leave
// behind: nothing. And what the audience itself can leave: one row per
// network and source in the window, a day's cap, and a row limit on the table.
describe("what a post to the report address can store", () => {
  const UA_HOST = SITES.united.canonicalHost;
  const HUB_HOST = SITES.airline.canonicalHost;
  const AS_HOST = SITES.alaska.canonicalHost;
  const BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605.1.15";
  const OUR_PAGE = { "user-agent": BROWSER, "sec-fetch-site": "same-origin" };
  const CLOUDFLARE_EDGE = "173.245.48.10";
  const peer = (address: string) => ({ requestIP: () => ({ address }) });
  type Db = ReturnType<typeof makeSyntheticDb>;

  function seeded() {
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    return { db, app: createApp(db) };
  }
  const rows = (db: Db) =>
    (db.query("SELECT COUNT(*) AS n FROM passenger_reports").get() as { n: number }).n;

  interface Post {
    host?: string;
    ip?: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
    server?: ReturnType<typeof peer>;
  }
  function post(app: ReturnType<typeof createApp>, opts: Post = {}) {
    const { host = UA_HOST, ip = ONBOARD_IP_V4, headers = OUR_PAGE, server } = opts;
    const body = opts.body ?? { source: "probe", outcome: "onboard_reachable" };
    return app.dispatch(
      new Request(`https://${host}${PASSENGER_PROBE_PATH}`, {
        method: "POST",
        headers: { host, "cf-connecting-ip": ip, ...headers },
        body: JSON.stringify(body),
      }),
      server
    );
  }

  test("our own page's probe and banner posts are both stored", async () => {
    const { db, app } = seeded();
    expect((await post(app)).status).toBe(202);
    const manual = { source: "manual", outcome: "manual_report", claimed_flight: "UA2019" };
    expect((await post(app, { body: manual })).status).toBe(200);
    expect(db.query("SELECT source, in_geofeed FROM passenger_reports ORDER BY id").all()).toEqual([
      { source: "probe", in_geofeed: 1 },
      { source: "manual", in_geofeed: 1 },
    ]);
  });

  test("a browser too old for Sec-Fetch-Site is known by its Origin", async () => {
    const { db, app } = seeded();
    const old = { "user-agent": BROWSER, origin: `https://${UA_HOST}` };
    expect((await post(app, { headers: old })).status).toBe(202);
    expect(rows(db)).toBe(1);
  });

  test("a post that is not from our own page gets the same answer and leaves nothing", async () => {
    const { db, app } = seeded();
    const seen: unknown[] = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.PASSENGER_PROBE) seen.push(tags);
    };
    try {
      const strangers: Array<Record<string, string>> = [
        {},
        { "user-agent": BROWSER },
        { "user-agent": "curl/8.5.0", "sec-fetch-site": "same-origin" },
        { "user-agent": "python-requests/2.32", origin: `https://${UA_HOST}` },
        { "user-agent": BROWSER, "sec-fetch-site": "cross-site" },
        { "user-agent": BROWSER, "sec-fetch-site": "none" },
        { "user-agent": BROWSER, "sec-fetch-site": "same-site" },
        { "user-agent": BROWSER, origin: "https://example.com" },
        { "user-agent": BROWSER, origin: `https://${UA_HOST}.example.com` },
        { "user-agent": BROWSER, origin: "null" },
        // The newer header wins: an Origin of ours does not undo it.
        { "user-agent": BROWSER, "sec-fetch-site": "cross-site", origin: `https://${UA_HOST}` },
        { "user-agent": BROWSER, origin: `chrome-extension://${"a".repeat(32)}` },
      ];
      for (const [i, headers] of strangers.entries()) {
        const tail = `N${10000 + i}`;
        const probe = await post(app, { headers, body: { outcome: "x", claimed_tail: tail } });
        expect([i, probe.status, await probe.text()]).toEqual([i, 202, ""]);
        // The banner's answer is a read of our own record; it stays as it was.
        const manual = { source: "manual", outcome: "manual_report", claimed_flight: "UA2019" };
        expect([i, (await post(app, { headers, body: manual })).status]).toEqual([i, 200]);
      }
    } finally {
      metrics.increment = original;
    }
    expect(rows(db)).toBe(0);
    expect(seen).toEqual([]);
  });

  test("postedByOurPage reads the page's own marks and nothing else", () => {
    const at = new URL(`https://${UA_HOST}${PASSENGER_PROBE_PATH}`);
    const ask = (headers: Record<string, string>) =>
      postedByOurPage(new Request(at, { method: "POST", headers }), at);
    expect(ask(OUR_PAGE)).toBe(true);
    expect(ask({ "user-agent": BROWSER, origin: `https://${UA_HOST}` })).toBe(true);
    // Behind the proxy the request's own scheme is http; the host is what counts.
    const plain = new URL(`http://${UA_HOST}${PASSENGER_PROBE_PATH}`);
    expect(
      postedByOurPage(
        new Request(plain, {
          method: "POST",
          headers: { "user-agent": BROWSER, origin: `https://${UA_HOST}` },
        }),
        plain
      )
    ).toBe(true);
    expect(ask({ "user-agent": BROWSER })).toBe(false);
    expect(ask({ "user-agent": BROWSER, origin: "not a url" })).toBe(false);
    expect(ask({ "sec-fetch-site": "same-origin" })).toBe(false);
  });

  test("a new made-up tail, flight or date is not a new report", async () => {
    const { db, app } = seeded();
    for (let i = 0; i < 60; i++) {
      const res = await post(app, {
        // Any seat of one aircraft's /24.
        ip: `74.244.242.${i + 1}`,
        body: {
          source: "probe",
          outcome: "onboard_reachable",
          claimed_tail: `N${10000 + i}`,
          claimed_flight: `UA${100 + i}`,
          claimed_date: `2026-12-${String((i % 28) + 1).padStart(2, "0")}`,
        },
      });
      expect(res.status).toBe(202);
    }
    expect(rows(db)).toBe(1);
    // The handler's own word for it, whatever the claim.
    const again = { source: "probe", outcome: "onboard_reachable", claimed_tail: "N99999" };
    expect(handlePassengerProbe(db, "74.244.242.200", true, again)).toBe("duplicate");
  });

  test("outside the banner's audience a post is counted, never stored", async () => {
    const { db, app } = seeded();
    const seen: Array<Record<string, unknown> | undefined> = [];
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.PASSENGER_PROBE) seen.push(tags);
    };
    try {
      // United's site from the ground, then the hub and Alaska's from the air.
      expect((await post(app, { ip: "8.8.8.8" })).status).toBe(202);
      expect((await post(app, { host: HUB_HOST })).status).toBe(202);
      expect((await post(app, { host: AS_HOST })).status).toBe(202);
    } finally {
      metrics.increment = original;
    }
    expect(rows(db)).toBe(0);
    expect(seen.map((t) => t?.in_geofeed)).toEqual(["0", "1", "1"]);
    expect(handlePassengerProbe(db, "8.8.8.8", false, {}, { store: false })).toBe("counted");
    expect(rows(db)).toBe(0);
  });

  test("the address is the one the caller cannot write", async () => {
    const { db, app } = seeded();
    // Straight to the server, a Starlink address in a header of the caller's own.
    const direct = peer("203.0.113.9");
    expect((await post(app, { server: direct })).status).toBe(202);
    expect(
      (
        await post(app, {
          server: direct,
          headers: { ...OUR_PAGE, "x-forwarded-for": ONBOARD_IP_V4 },
        })
      ).status
    ).toBe(202);
    expect(rows(db)).toBe(0);
    // Through Cloudflare the header is Cloudflare's word.
    expect((await post(app, { server: peer(CLOUDFLARE_EDGE) })).status).toBe(202);
    expect(rows(db)).toBe(1);
    // A caller on a Starlink address is one network whatever others it
    // names: its own is the dedupe key.
    const onboard = peer(ONBOARD_IP_V4);
    for (let i = 0; i < 10; i++) {
      await post(app, { server: onboard, ip: `9.246.${i + 1}.7` });
    }
    expect(rows(db)).toBe(1);
  });

  test("a day takes no more than its cap, from every network together", () => {
    const { db } = seeded();
    const now = Math.floor(Date.now() / 1000);
    const insert = db.query(
      `INSERT INTO passenger_reports (reported_at, ip, ip_prefix, in_geofeed, source, outcome)
       VALUES (?, '', '', 1, 'probe', 'onboard_reachable')`
    );
    db.transaction(() => {
      for (let i = 0; i < MAX_REPORTS_PER_DAY - 1; i++) insert.run(now - 60);
      // Yesterday's rows are no part of today's count.
      for (let i = 0; i < 50; i++) insert.run(now - 86400 - 60);
    })();
    const probe = { source: "probe", outcome: "onboard_reachable" };
    expect(handlePassengerProbe(db, ONBOARD_IP_V4, true, probe)).toBe("stored");
    expect(handlePassengerProbe(db, ONBOARD_IP_V6, true, probe)).toBe("full");
    expect(handlePassengerProbe(db, "9.246.0.7", true, probe)).toBe("full");
    expect(rows(db)).toBe(MAX_REPORTS_PER_DAY + 50);
    // Far above a real day: the busiest of the month to 5 Dec 2026 brought 170 posts.
    expect(MAX_REPORTS_PER_DAY).toBeGreaterThanOrEqual(5 * 170);
  });

  test("the day is a whole day: a report 23 hours old still counts", () => {
    const { db } = seeded();
    const now = Math.floor(Date.now() / 1000);
    const insert = db.query(
      `INSERT INTO passenger_reports (reported_at, ip, ip_prefix, in_geofeed, source, outcome)
       VALUES (?, '', '', 1, 'probe', 'onboard_reachable')`
    );
    db.transaction(() => {
      for (let i = 0; i < MAX_REPORTS_PER_DAY - 1; i++) insert.run(now - 23 * 3600);
    })();
    const probe = { source: "probe", outcome: "onboard_reachable" };
    expect(handlePassengerProbe(db, ONBOARD_IP_V4, true, probe)).toBe("stored");
    expect(handlePassengerProbe(db, ONBOARD_IP_V6, true, probe)).toBe("full");
  });

  test("a full day is one log line an hour, with a count of the rest", () => {
    const lines: unknown[] = [];
    const err = spyOn(console, "error").mockImplementation((line: unknown) => {
      try {
        const record = JSON.parse(String(line));
        if (record.message.startsWith("passenger report not stored")) lines.push(record.data);
      } catch {
        // Not a log record.
      }
    });
    try {
      // Clear of the line an earlier test in this file may have written.
      const start = Date.now() + 2 * 3600_000;
      setSystemTime(new Date(start));
      const { db } = seeded();
      const insert = db.query(
        `INSERT INTO passenger_reports (reported_at, ip, ip_prefix, in_geofeed, source, outcome)
         VALUES (?, '', '', 1, 'probe', 'onboard_reachable')`
      );
      db.transaction(() => {
        for (let i = 0; i < MAX_REPORTS_PER_DAY; i++) insert.run(Math.floor(start / 1000) - 60);
      })();
      const full = () =>
        handlePassengerProbe(db, ONBOARD_IP_V4, true, {
          source: "probe",
          outcome: "onboard_reachable",
        });
      for (let i = 0; i < 12; i++) expect(full()).toBe("full");
      expect(lines).toHaveLength(1);
      setSystemTime(new Date(start + 59 * 60_000));
      expect(full()).toBe("full");
      expect(lines).toHaveLength(1);
      setSystemTime(new Date(start + 61 * 60_000));
      expect(full()).toBe("full");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toEqual({ suppressed: 12 });
    } finally {
      setSystemTime();
      err.mockRestore();
    }
  });

  test("the sweep holds the table to its row limit, oldest first", () => {
    const { db } = seeded();
    const insert = db.query(
      `INSERT INTO passenger_reports (reported_at, ip, ip_prefix, in_geofeed, source, outcome)
       VALUES (?, '', '', 1, 'probe', 'onboard_reachable')`
    );
    for (let i = 1; i <= 10; i++) insert.run(i);
    expect(prunePassengerReports(db, 10)).toBe(0);
    expect(prunePassengerReports(db, 25)).toBe(0);
    expect(prunePassengerReports(db, 4)).toBe(6);
    const kept = db.query("SELECT reported_at FROM passenger_reports ORDER BY id").all();
    expect(kept).toEqual([7, 8, 9, 10].map((reported_at) => ({ reported_at })));
    expect(prunePassengerReports(db, 4)).toBe(0);

    // At least half a year of full days and no more than a whole one, and the
    // server's sweep is what applies it.
    expect(MAX_REPORT_ROWS).toBeGreaterThanOrEqual(365 * MAX_REPORTS_PER_DAY * 0.5);
    expect(MAX_REPORT_ROWS).toBeLessThanOrEqual(366 * MAX_REPORTS_PER_DAY);
    const server = readFileSync(join(ROOT, "server.ts"), "utf8");
    expect(server).toMatch(/^\s+const pruned = prunePassengerReports\(db, MAX_REPORT_ROWS\);$/m);
  });
});

// The Starlink-visitor test goes by the address no header of the caller's can
// set (client-ip.ts unforgeableIp), like the limiter and the report's store.
describe("the Starlink-visitor test reads the proxy-verified address", () => {
  const PROXY = "10.0.1.5";
  const CF_EDGE = "172.71.10.10";
  const CONNECTS_FROM = "198.51.100.77";
  const peer = (address: string) => ({ requestIP: () => ({ address }) });

  async function detected(headers: Record<string, string>, server: ReturnType<typeof peer>) {
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed(FEED));
    const app = createApp(db);
    let seen = 0;
    const original = metrics.increment;
    metrics.increment = (name, tags) => {
      if (name === COUNTERS.PASSENGER_DETECT) seen++;
      return original.call(metrics, name, tags);
    };
    try {
      const res = await app.dispatch(
        new Request(`https://${SITES.united.canonicalHost}/api/fleet-summary`, {
          headers: { host: SITES.united.canonicalHost, ...headers },
        }),
        server
      );
      expect(res.status).toBe(200);
    } finally {
      metrics.increment = original;
    }
    return seen;
  }

  test("an onboard visitor through Cloudflare is seen", async () => {
    const viaCloudflare = {
      "cf-connecting-ip": ONBOARD_IP_V4,
      "x-forwarded-for": `${ONBOARD_IP_V4}, ${CF_EDGE}`,
    };
    expect(await detected(viaCloudflare, peer(PROXY))).toBe(1);
  });

  test("a written onboard address from past Cloudflare is not", async () => {
    const written = {
      "cf-connecting-ip": ONBOARD_IP_V4,
      "x-forwarded-for": `${ONBOARD_IP_V4}, ${CONNECTS_FROM}`,
    };
    expect(await detected(written, peer(PROXY))).toBe(0);
    expect(await detected({ "cf-connecting-ip": ONBOARD_IP_V4 }, peer(CONNECTS_FROM))).toBe(0);
  });

  test("an onboard address that connects with no proxy in front is seen", async () => {
    expect(await detected({ "cf-connecting-ip": "203.0.113.5" }, peer(ONBOARD_IP_V4))).toBe(1);
  });
});
