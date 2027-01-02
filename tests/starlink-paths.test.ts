/**
 * A request's span says whether it came from a Starlink address. Beside the
 * flight number in the path, that would say which flight somebody on board
 * asked about, so for those requests the path keeps no number but a date.
 * Every other request's path is kept as it was. A log line can name the flight,
 * so the lines of those requests carry no trace id that leads to the span.
 */

import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { COUNTERS, metrics } from "../src/observability";
import { tracer } from "../src/observability/tracer";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { closeBrowser, makeSyntheticDb } from "./helpers";

const ON_BOARD = "74.244.242.158";
const AT_HOME = "203.0.113.77";
const HOST = SITES.united.canonicalHost;

const db = makeSyntheticDb();
replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
const app = createApp(db);

const restore: Array<() => void> = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
  setAssignmentFetcher(null);
});

/** The span's tags and the request metric's route for one page load. */
async function load(path: string, ip: string) {
  // No lookup leaves the machine.
  setAssignmentFetcher(async () => []);
  const tags: Record<string, unknown> = {};
  const span = {
    addTags: (t: Record<string, unknown>) => Object.assign(tags, t),
    setTag: (k: string, v: unknown) => {
      tags[k] = v;
    },
    context: () => null,
  };
  const trace = spyOn(tracer, "trace").mockImplementation(((
    name: string,
    fn: (s: unknown) => unknown
  ) => fn(name === "web.request" ? span : { ...span, setTag() {}, addTags() {} })) as never);
  const counted: Array<Record<string, unknown> | undefined> = [];
  const increment = spyOn(metrics, "increment").mockImplementation((name, t) => {
    if (name === COUNTERS.HTTP_REQUEST) counted.push(t);
  });
  restore.push(
    () => trace.mockRestore(),
    () => increment.mockRestore()
  );
  await app.dispatch(
    new Request(`https://${HOST}${path}`, { headers: { host: HOST, "cf-connecting-ip": ip } })
  );
  for (const r of restore.splice(0)) r();
  return { tags, counted };
}

const PATHS: Array<[path: string, onBoard: string]> = [
  ["/check-flight/UA544", "/check-flight/(number)"],
  ["/check-flight/UA544/2026-12-24", "/check-flight/(number)/2026-12-24"],
  ["/check-flight/ua%20544", "/check-flight/(number)"],
  ["/check-flight/someone%40example.com", "/check-flight/(not a flight number)"],
  ["/cal/UA544.ics", "/cal/(number)"],
  ["/cal/UA544/2026-12-24.ics", "/cal/(number)/2026-12-24.ics"],
  ["/static/recent/UA544/2026-12-24", "/static/recent/(number)/2026-12-24"],
  ["/static/share/flight/UA544", "/static/share/flight/(number)"],
  ["/fleet/N73275", "/fleet/(number)"],
  // Matches no route of ours: kept by the same rule.
  ["/UA544", "/(number)"],
  ["/", "/"],
  ["/fleet", "/fleet"],
  ["/route-planner/SFO/EWR", "/route-planner/SFO/EWR"],
];

for (const [path, onBoard] of PATHS) {
  test(`${path} from a Starlink address keeps ${onBoard}`, async () => {
    const board = await load(path, ON_BOARD);
    const home = await load(path, AT_HOME);
    expect(board.tags.starlink_ip).toBe(true);
    expect(board.tags["http.url"]).toBe(onBoard);
    expect(JSON.stringify(board.tags)).not.toMatch(/544|73275/);

    expect(home.tags.starlink_ip).toBeUndefined();
    expect(home.tags["http.url"]).toBe(path.includes("%40") ? onBoard : path);
    // What the counts and the dashboards go by is the same for both.
    for (const tag of ["http.route", "resource.name", "http.status_code", "tenant"]) {
      expect([tag, board.tags[tag]]).toEqual([tag, home.tags[tag]]);
    }
    expect(board.counted).toEqual(home.counted);
    expect(board.counted).toHaveLength(1);
  });
}

test("a log line that names a flight asked from a Starlink address leads to no span", async () => {
  const child = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "fixtures/unlinked-logs-child.ts")],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DD_TRACE_ENABLED: "true",
      DD_TRACE_AGENT_URL: "http://127.0.0.1:9",
      DD_INSTRUMENTATION_TELEMETRY_ENABLED: "false",
      DD_REMOTE_CONFIGURATION_ENABLED: "false",
    },
    timeout: 30_000,
  });
  const lines = child.stdout.toString().split("\n");
  // Collects the child, which every test file that starts one has to do (helpers.ts).
  await closeBrowser(undefined);
  const line = (flight: string) => JSON.parse(lines.find((l) => l.includes(flight)) ?? "null");
  expect(line("SK909")?.data.flight).toBe("SK909");
  expect(line("SK909").dd).toBeUndefined();
  // Everyone else's lines still lead to their request.
  expect(line("SK908")?.dd?.trace_id).toBeString();
}, 40_000);
