/**
 * A request's span names the kind of page asked for, not the raw address: a
 * flight, plane, airport, airline or day keeps its name, and any other text is
 * only said to have been there. The route and the request counts stay as they were.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { COUNTERS, metrics } from "../src/observability";
import { tracer } from "../src/observability/tracer";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { unansweredPath } from "../src/server/unanswered-path";
import { makeSyntheticDb, openSnapshot, req } from "./helpers";

const app = createApp(openSnapshot());
const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const DAY = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

// No lookup leaves the machine.
beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

let restore: Array<() => void> = [];
afterEach(() => {
  for (const r of restore) r();
  restore = [];
});

type Tags = Record<string, unknown>;

/** The request span's tags, the request metric's tags and every line logged. */
async function load(path: string, host: string, on = app, init: RequestInit = {}) {
  const tags: Tags = {};
  const counted: unknown[] = [];
  const lines: string[] = [];
  const trace = spyOn(tracer, "trace").mockImplementation(((
    name: string,
    run: (s: unknown) => unknown
  ) => {
    const own = name === "web.request" ? tags : {};
    return run({
      addTags: (t: Tags) => Object.assign(own, t),
      setTag: (k: string, v: unknown) => {
        (own as Tags)[k] = v;
      },
      context: () => null,
    });
  }) as typeof tracer.trace);
  const increment = spyOn(metrics, "increment").mockImplementation((name, t) => {
    if (name === COUNTERS.HTTP_REQUEST) counted.push(t);
  });
  restore.push(
    () => trace.mockRestore(),
    () => increment.mockRestore()
  );
  for (const level of ["log", "warn", "error"] as const) {
    const spy = spyOn(console, level).mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    });
    restore.push(() => spy.mockRestore());
  }
  const res = await on.dispatch(req(path, host, init));
  await res.text();
  for (const r of restore.splice(0)) r();
  return { status: res.status, tags, counted: counted as Tags[], lines: lines.join("\n") };
}

// Each request is another caller, so none meets the limit on one address.
let caller = 0;
const visitor = (): RequestInit => ({
  headers: { "cf-connecting-ip": `203.0.113.${(caller++ % 250) + 1}` },
});

const TEXTS = ["someone@example.com", "Two Words", "EXAMPL", "exampl", "3XAMPL", "12345678901"];

describe("text that names no page of ours is not kept", () => {
  const paths: Array<(t: string) => string> = [
    (t) => `/${t}`,
    (t) => `/check-flight/${t}`,
    (t) => `/check-flight/${t}/${DAY}`,
    (t) => `/check-flight/UA544/${t}`,
    (t) => `/fleet/${t}`,
    (t) => `/routes/${t}`,
    (t) => `/route-planner/${t}/SFO`,
    (t) => `/airlines/${t}`,
    (t) => `/compare/${t}`,
    (t) => `/timeline/${t}`,
    (t) => `/cal/${t}.ics`,
    (t) => `/static/share/flight/${t}`,
    (t) => `/static/recent/${t}/${DAY}`,
    (t) => `/flight/${t}`,
    (t) => `/aircraft/${t}`,
    // Queries: none is in the span at all.
    (t) => `/check-flight?q=${t}`,
    (t) => `/fleet?q=${t}`,
    (t) => `/routes/?from=${t}&to=SFO`,
    (t) => `/api/check-flight?flight_number=${t}&date=${DAY}`,
    (t) => `/api/check-any-flight?flight_number=${t}&date=${DAY}`,
    (t) => `/api/plan-route?origin=${t}&destination=SFO`,
  ];
  for (const path of paths) {
    test(path("…"), async () => {
      for (const host of [UA, AS, HUB]) {
        for (const text of TEXTS) {
          const sent = encodeURIComponent(text);
          const { tags, counted, lines } = await load(path(sent), host, app, visitor());
          expect(tags["http.url"], `${host} ${text}`).toBeString();
          const kept = `${JSON.stringify(tags)}\n${JSON.stringify(counted)}\n${lines}`;
          expect(kept, `${host} ${text}`).not.toContain(text);
          expect(kept, `${host} ${text}`).not.toContain(sent);
        }
      }
    });
  }

  test("a broken escape is text too", async () => {
    expect((await load("/fleet/%E0%A4%A", UA)).tags["http.url"]).toBe("/fleet/(text)");
  });
});

describe("a known kind of page keeps its name", () => {
  const same: Array<[string, string]> = [
    [UA, "/"],
    [UA, "/fleet"],
    [UA, "/check-flight/UA544"],
    [UA, `/check-flight/UA544/${DAY}`],
    [UA, "/check-flight/ua%20544"],
    [UA, "/check-flight/DL123"],
    [UA, "/fleet/N73275"],
    [UA, "/fleet/e175"],
    [UA, "/fleet/E175"],
    [UA, "/route-planner/SFO/EWR"],
    [UA, "/routes/SFO"],
    [HUB, "/routes/SFO-LHR"],
    [HUB, "/airlines/qatar"],
    [HUB, "/airlines/alaska"],
    [UA, "/airlines/alaska"],
    [UA, "/timeline/2026-11"],
    [UA, "/cal/UA544.ics"],
    [UA, `/cal/UA544/${DAY}.ics`],
    [UA, "/flight/UA544"],
    [UA, "/aircraft/N73275"],
    [UA, "/no-such-page"],
    [UA, "/wp-login.php"],
    [UA, "/static/gone-3f2a9c.js"],
    [UA, "/api/check-flight"],
  ];
  for (const [host, path] of same) {
    test(`${host}${path}`, async () => {
      expect((await load(path, host, app, visitor())).tags["http.url"]).toBe(path);
    });
  }

  test("the route, its resource name and the counts don't follow the kept path", async () => {
    const named = await load("/check-flight/UA99999", UA, app, visitor());
    expect(named.tags["http.url"]).toBe("/check-flight/(not a flight number)");
    expect(named.tags["http.route"]).toBe("/check-flight");
    expect(named.tags["resource.name"]).toBe("GET /check-flight");
    expect(named.counted).toHaveLength(1);
    expect(named.counted[0]).toMatchObject({ route: "/check-flight", status_code: 404 });
  });
});

test("from a Starlink address no part with a digit stays, dates aside", async () => {
  const db = makeSyntheticDb();
  replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
  const onBoard = createApp(db);
  const init = { headers: { "cf-connecting-ip": "74.244.242.158" } };
  for (const [path, kept] of [
    ["/check-flight/UA544", "/check-flight/(number)"],
    [`/check-flight/UA544/${DAY}`, `/check-flight/(number)/${DAY}`],
    ["/fleet/N73275", "/fleet/(number)"],
    ["/flight/UA544", "/flight/(number)"],
    ["/route-planner/SFO/EWR", "/route-planner/SFO/EWR"],
  ]) {
    const { tags } = await load(path, UA, onBoard, init);
    expect(tags.starlink_ip, path).toBe(true);
    expect(tags["http.url"], path).toBe(kept);
  }
});

test("a crash's log line keeps the path by the same rule", async () => {
  const broken = createApp(openSnapshot());
  // A header read that fails inside dispatch, past everything a handler catches.
  const asked = req(`/check-flight/${TEXTS[2]}`, UA);
  const get = asked.headers.get.bind(asked.headers);
  let reads = 0;
  asked.headers.get = (name: string) => {
    if (name.toLowerCase() === "host" && ++reads > 2) throw new Error("no header");
    return get(name);
  };
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
  restore.push(() => spy.mockRestore());
  const res = await broken.dispatch(asked);
  expect(res.status).toBe(500);
  const line = lines.find((l) => l.includes("Unhandled error dispatching"));
  expect(line).toContain("/check-flight/(not a flight number)");
  expect(lines.join("\n")).not.toContain(TEXTS[2]);
});

test("unansweredPath leaves what keptPath already replaced", () => {
  expect(unansweredPath("/check-flight/(not a flight number)")).toBe(
    "/check-flight/(not a flight number)"
  );
  expect(unansweredPath("/(text)/(number)/2026-12-24")).toBe("/(text)/(number)/2026-12-24");
  expect(unansweredPath("/(example)")).toBe("/(text)");
  expect(unansweredPath("/")).toBe("/");
});
