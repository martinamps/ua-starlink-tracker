/**
 * Preloaded for every test file (bunfig.toml, [test]): a test may talk to this
 * machine and to nothing else. An attempt on any other host is refused before
 * it leaves and fails the test that was running, by name, even when the code
 * under test swallows the refusal (most of ours catches a failed lookup and
 * answers without it, so a rejected promise alone would pass unseen).
 *
 * Two ways out are closed: `fetch`, and any browser Playwright launches, which
 * is how the plane lookup's transport reaches its vendor. A test that needs an
 * outside answer hands the code a stand-in by the seam it already has.
 */

import { afterAll, afterEach, setSystemTime } from "bun:test";
import { chromium } from "playwright";

type Way = "fetch" | "browser";
type Attempt = { way: Way; url: string; from: string };

const LOCAL_NAMES = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/;
const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/** data:, blob:, file:, about: and the browser's own pages go nowhere. */
export function isThisMachine(url: URL): boolean {
  if (!NETWORK_SCHEMES.has(url.protocol)) return true;
  return LOCAL_NAMES.test(url.hostname.toLowerCase());
}

let unanswered: Attempt[] = [];

function refuse(way: Way, url: string): OutsideHostRefused {
  const err = new OutsideHostRefused(way, url);
  // A browser's request arrives from Playwright's own loop: its stack names no caller.
  const from =
    way === "fetch"
      ? (err.stack ?? "")
          .split("\n")
          .slice(1)
          .filter((line) => !line.includes(import.meta.path))
          .join("\n")
      : "";
  unanswered.push({ way, url, from });
  return err;
}

export class OutsideHostRefused extends Error {
  constructor(way: Way, url: string) {
    super(
      `a test tried to reach ${url} by ${way}: tests reach no host but this machine. Give the code a stand-in (tests/no-outside-hosts.ts).`
    );
    this.name = "OutsideHostRefused";
  }
}

/**
 * For the guard's own test alone: the refusals so far, taken off the list so
 * that test can assert on them instead of failing by them.
 */
export function takeRefusals(): Array<{ way: Way; url: string }> {
  const taken = unanswered;
  unanswered = [];
  return taken.map(({ way, url }) => ({ way, url }));
}

function fail(when: string): never {
  const attempts = unanswered;
  unanswered = [];
  const lines = attempts.map((a) => `  ${a.way}: ${a.url}${a.from ? `\n${a.from}` : ""}`);
  throw new Error(
    `${attempts.length} attempt(s) to reach an outside host ${when}, each refused:\n${lines.join("\n")}`
  );
}

afterEach(() => {
  if (unanswered.length) fail("during this test (or since the one before it ended)");
});

afterAll(() => {
  if (unanswered.length) fail("after this file's last test");
});

// ── fetch ────────────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;

function targetOf(input: unknown): URL | null {
  const text =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input instanceof Request
          ? input.url
          : null;
  if (text === null) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const url = targetOf(input);
  // What cannot be read as a URL goes on to fetch, which rejects it itself.
  // A unix socket is this machine whatever name the URL carries.
  const unixSocket = typeof (init as { unix?: unknown } | undefined)?.unix === "string";
  if (url && !unixSocket && !isThisMachine(url)) {
    return Promise.reject(refuse("fetch", url.href));
  }
  return realFetch(input, init);
}

const guarded = Object.assign(guardedFetch, realFetch) as typeof fetch;
// Bun.fetch is a second name for the same function and cannot be replaced
// (read-only, not configurable); tests/no-outside-hosts.test.ts holds that no
// code calls it.
globalThis.fetch = guarded;

// A stand-in fetch or a set clock that a file leaves behind reaches the next
// file in its process, and which one that is changes as files are added.
afterAll(() => {
  const clockOff = Math.abs(Date.now() - performance.timeOrigin - performance.now());
  const left = [
    ...(globalThis.fetch === guarded ? [] : ["fetch replaced"]),
    ...(clockOff < 3_600_000 ? [] : ["the clock set"]),
  ];
  globalThis.fetch = guarded;
  setSystemTime();
  if (left.length) throw new Error(`a test file left ${left.join(" and ")} for the next one`);
});

// ── Playwright's browsers ────────────────────────────────────────────────────

/**
 * No host resolves but this machine, so a request no route saw still finds
 * nothing. The rule reads an address written as digits as a name too, hence
 * the loopback ones beside localhost. A launch that brings its own rule keeps it.
 */
const NO_OUTSIDE_NAMES =
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]";

type Route = {
  request(): { url(): string };
  abort(): Promise<void>;
  continue(): Promise<void>;
};
type Context = { route(pattern: string, handler: (route: Route) => unknown): Promise<void> };
type LaunchOptions = { args?: string[] } & Record<string, unknown>;
type Patchable = Record<string, (...args: never[]) => Promise<unknown>>;

/**
 * Registered when the context is made, so it runs last: a route a test adds
 * afterwards is asked first, and a test that answers a named host from this
 * machine (both browser test files do) never reaches this one.
 */
async function refuseOutsideHosts(context: Context): Promise<void> {
  await context.route("**/*", (route) => {
    const url = route.request().url();
    const parsed = targetOf(url);
    if (parsed && isThisMachine(parsed)) return route.continue().catch(() => {});
    refuse("browser", url);
    return route.abort().catch(() => {});
  });
}

let contextsGuarded = false;
function guardContextsOf(browser: object): void {
  if (contextsGuarded) return;
  contextsGuarded = true;
  const proto = Object.getPrototypeOf(browser) as Patchable;
  const newContext = proto.newContext;
  proto.newContext = async function (this: unknown, ...args: never[]) {
    const context = (await newContext.apply(this, args)) as Context;
    await refuseOutsideHosts(context);
    return context;
  };
}

function withNoOutsideNames(options: LaunchOptions = {}): LaunchOptions {
  const args = options.args ?? [];
  if (args.some((a) => a.startsWith("--host-resolver-rules"))) return options;
  return { ...options, args: [...args, NO_OUTSIDE_NAMES] };
}

// chromium, firefox and webkit are three objects of one class, and
// playwright-extra (the lookup transport's launcher) calls through to it.
const browserType = Object.getPrototypeOf(chromium) as Patchable;

const launch = browserType.launch;
browserType.launch = async function (this: unknown, options?: LaunchOptions) {
  const browser = (await launch.call(this, withNoOutsideNames(options) as never)) as object;
  guardContextsOf(browser);
  return browser;
} as Patchable[string];

const launchPersistentContext = browserType.launchPersistentContext;
browserType.launchPersistentContext = async function (
  this: unknown,
  dir: string,
  options?: LaunchOptions
) {
  const context = (await launchPersistentContext.call(
    this,
    dir as never,
    withNoOutsideNames(options) as never
  )) as Context;
  await refuseOutsideHosts(context);
  return context;
} as Patchable[string];

// A browser that is already running somewhere was not launched under the rule
// above, and nothing in the suite attaches to one.
for (const attach of ["connect", "connectOverCDP"]) {
  browserType[attach] = async () => {
    throw refuse("browser", `${attach}()`);
  };
}
