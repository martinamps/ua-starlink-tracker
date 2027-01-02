/**
 * Closing the plane lookup's browser returns, and leaves no Chromium behind.
 *
 * teardown() called removeAllListeners("disconnected") before close().
 * Playwright resolves close() from a once("disconnected") listener of its own
 * on that emitter, so the close of a live browser never returned, though the
 * process exited. Three places await it: shutdown, the start of every
 * relaunch, and a read that finds the transport unhealthy.
 *
 * Real Playwright and real Chromium, launched by the transport itself: a
 * stand-in close would return where Playwright's does not. No address is
 * opened. The vendor's host is answered here by a route, and under
 * tests/no-outside-hosts.ts the browser resolves no name.
 *
 * Chromium is Playwright's own install (`bun run install-browser`), the one
 * the transport launches. Its processes are read from /proc, so no child is
 * spawned to look (tests/spawn-then-collect.test.ts has why that matters). CI
 * has both; a machine without one of them skips, and says so.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, type Route, chromium } from "playwright";
import { chromium as stealthy } from "playwright-extra";
import { closeFR24Transport, fr24Fetch } from "../src/api/fr24-browser-transport";
import { sleep } from "../src/utils/sleep";
import { browserDescribe, test } from "./browser";
import { closeBrowser } from "./helpers";

function whyNot(): string | null {
  if (!existsSync("/proc/self/stat")) return "no /proc on this system";
  try {
    if (existsSync(chromium.executablePath())) return null;
  } catch {}
  return "no Chromium at Playwright's pinned path (the transport launches only that build)";
}

const WHY_NOT = whyNot();

const VENDOR = "https://api.flightradar24.com";
const READ = `${VENDOR}/stand-in/list.json`;

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  args: string;
}

function processes(): Proc[] {
  const procs: Proc[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // "pid (name) state ppid pgrp ...": the name may itself hold spaces and brackets.
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ");
      procs.push({ pid: Number(name), ppid: Number(ppid), pgid: Number(pgid), state, args });
    } catch {
      // Gone between the listing and the read.
    }
  }
  return procs;
}

/**
 * Playwright starts Chromium as the leader of its own process group, so the
 * group is the browser and every process it started. A zombie has exited and
 * only waits to be collected: it is not alive.
 */
function aliveInGroup(pgid: number): Proc[] {
  return processes().filter((p) => p.pgid === pgid && p.state !== "Z");
}

async function goneWithin(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (aliveInGroup(pgid).length > 0) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

/** Waits as long as it takes: only the test's own timeout ends it. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await sleep(25);
}

/** How long Playwright waits for a browser to act on a close before it kills it. */
const PLAYWRIGHT_WAIT_MS = 30_000;

/**
 * Runs `during`, and returns what each timer of Playwright's wait set
 * meanwhile would do when it rang. The timers run on as they were set.
 */
async function closeWaitsSet(during: () => Promise<void>): Promise<Array<() => void>> {
  const rings: Array<() => void> = [];
  const real = globalThis.setTimeout;
  const watched = (ring: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === PLAYWRIGHT_WAIT_MS) rings.push(() => ring(...args));
    return real(ring, ms, ...args);
  };
  globalThis.setTimeout = Object.assign(watched, real) as typeof setTimeout;
  try {
    await during();
  } finally {
    globalThis.setTimeout = real;
  }
  return rings;
}

type DisconnectListener = ReturnType<Browser["listeners"]>[number];

interface Launched {
  browser: Browser;
  /** Chromium's pid, which is also its process group. */
  pid: number;
  profileDir: string | null;
  /** The "disconnected" listeners the browser carried before the transport added its own. */
  listenersAtLaunch: DisconnectListener[];
  /** Playwright's own close(), each time the transport called it. */
  closes: Promise<void>[];
}

const launched: Launched[] = [];
let vendorFails = false;
let vendorHangs = false;

// Playwright's profile and artifacts folders, and the stealth plugin's
// profile, which its own "disconnected" listener deletes. They are looked for
// in a temp folder of this file's own: test files run beside each other, and
// the browsers of another come and go in the machine's.
const machineTemp = process.env.TMPDIR;
let ownTemp: string;
/** The stealth plugin reads the temp folder once, and an earlier file of this process may have loaded it. */
function stealthTempIn(folder: string): void {
  for (const { name, opts } of stealthy.plugins.list) {
    if (name === "user-data-dir") opts.folderPath = folder;
  }
}
const BROWSER_TEMP = /^(playwright[_-]|puppeteer_dev_profile-)/;
const browserTemp = () => readdirSync(ownTemp).filter((name) => BROWSER_TEMP.test(name));
let tempBefore = new Set<string>();
const tempLeft = () => browserTemp().filter((name) => !tempBefore.has(name));

function newest(): Launched {
  const last = launched.at(-1);
  if (!last) throw new Error("the transport launched no browser");
  return last;
}

function answerVendor(route: Route): Promise<void> {
  if (vendorFails) return route.abort();
  if (vendorHangs) return Promise.resolve();
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    body: '{"standIn":true}',
  });
}

type Launch = (this: unknown, ...args: unknown[]) => Promise<Browser>;
const browserType = Object.getPrototypeOf(chromium) as { launch: Launch };
const launchUnderGuard = browserType.launch;

const chromiumChildren = () =>
  processes().filter((p) => p.ppid === process.pid && /chrom|headless/i.test(p.args));

beforeAll(() => {
  // A short name: Chromium keeps a socket in there, whose path may have 107 characters.
  ownTemp = mkdtempSync(join(tmpdir(), "fr24-"));
  process.env.TMPDIR = ownTemp;
  stealthTempIn(ownTemp);
  browserType.launch = async function (this: unknown, ...args: unknown[]) {
    const before = new Set(chromiumChildren().map((p) => p.pid));
    const browser = await launchUnderGuard.apply(this, args);
    const born = chromiumChildren().filter((p) => !before.has(p.pid));
    if (born.length !== 1) {
      await browser.close().catch(() => {});
      throw new Error(`expected one new Chromium, found ${born.length}`);
    }
    if (!browserTemp().some((name) => name.startsWith("puppeteer_dev_profile-"))) {
      await browser.close().catch(() => {});
      throw new Error(
        `the stealth plugin's profile is not in ${ownTemp}: one left would go unseen`
      );
    }
    // A route added after the guard's own is asked first, so the vendor's
    // address never reaches the guard, nor the network.
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...options: Parameters<Browser["newContext"]>) => {
      const context: BrowserContext = await newContext(...options);
      await context.route(`${VENDOR}/**`, answerVendor);
      return context;
    };
    const closes: Promise<void>[] = [];
    const close = browser.close.bind(browser);
    browser.close = (...options: Parameters<Browser["close"]>) => {
      const closed = close(...options);
      closes.push(closed);
      return closed;
    };
    launched.push({
      browser,
      pid: born[0].pid,
      profileDir: born[0].args.match(/--user-data-dir=(\S+)/)?.[1] ?? null,
      listenersAtLaunch: browser.listeners("disconnected"),
      closes,
    });
    return browser;
  };
});

beforeEach(() => {
  tempBefore = new Set(browserTemp());
});

afterEach(async () => {
  vendorFails = false;
  vendorHangs = false;
  // Well inside the hook's own timeout, so a close that hangs fails its test and not the hook.
  await Promise.race([closeFR24Transport().catch(() => {}), sleep(4_000)]);
  for (const { pid } of launched) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  // The folders go once each browser has exited and reported it, a little
  // after its processes: otherwise the file can end first and leave them.
  const deadline = Date.now() + 5_000;
  while (
    (launched.some(({ browser }) => browser.isConnected()) || tempLeft().length > 0) &&
    Date.now() < deadline
  ) {
    await sleep(50);
  }
  launched.length = 0;
  await closeBrowser(undefined);
  expect(tempLeft(), `temp folders left in ${ownTemp}`).toEqual([]);
}, 15_000);

afterAll(() => {
  browserType.launch = launchUnderGuard;
  if (machineTemp === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
  else process.env.TMPDIR = machineTemp;
  stealthTempIn(tmpdir());
  rmSync(ownTemp, { recursive: true, force: true });
});

browserDescribe(import.meta.path, WHY_NOT, "closing the plane lookup's browser", () => {
  test("takes off its own disconnect listener and none the browser came with", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const { browser, listenersAtLaunch } = newest();
    const whileOpen = browser.listeners("disconnected");

    // teardown() runs up to its first await inside this call.
    const closing = closeFR24Transport();
    const whileClosing = browser.listeners("disconnected");

    for (const listener of listenersAtLaunch) expect(whileClosing).toContain(listener);
    expect(whileClosing.length).toBe(whileOpen.length - 1);
    await closing;
  }, 60_000);

  test("Playwright's own close of a live browser returns, and so does ours", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const { browser, pid, profileDir, closes } = newest();

    let returned = false;
    const closing = closeFR24Transport().then(() => {
      returned = true;
    });
    expect(closes.length).toBe(1);
    // Playwright's promise and not only ours: ours also returns when its bound
    // runs out, which would hide a close that never does.
    let playwrightReturned = false;
    const playwrightClosing = closes[0].then(
      () => {
        playwrightReturned = true;
      },
      () => {}
    );
    // Added after teardown() has run its synchronous part, so the old code's
    // removeAllListeners does not take this one as well.
    const disconnected = browser.isConnected()
      ? new Promise<void>((resolve) => browser.once("disconnected", () => resolve()))
      : Promise.resolve();

    // No clock here: a slow machine only makes these three take longer.
    await disconnected;
    await until(() => aliveInGroup(pid).length === 0);
    if (profileDir) await until(() => !existsSync(profileDir));

    // Everything Playwright's close() waits for has now happened: the process
    // exited, the disconnect was reported and the profile is removed. What is
    // left is a few turns of this process's own loop, so this allowance races
    // neither Chromium nor the disk.
    await Promise.race([playwrightClosing, sleep(5_000)]);
    expect(
      playwrightReturned,
      "Chromium has exited and Playwright reported the disconnect, yet its close() has not returned"
    ).toBe(true);
    await closing;
    expect(returned).toBe(true);
  }, 60_000);

  test("has nothing to close once a browser has died, and the next read launches another", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const first = newest();
    const disconnected = new Promise<void>((resolve) =>
      first.browser.once("disconnected", () => resolve())
    );
    process.kill(-first.pid, "SIGKILL");
    await disconnected;

    await closeFR24Transport();
    expect((await fr24Fetch(READ)).status).toBe(200);
    expect(launched.length).toBe(2);
    expect(newest().pid).not.toBe(first.pid);
  }, 60_000);

  test("a relaunch gets past the close of a browser whose page has gone", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const first = newest();
    await first.browser.contexts()[0].pages()[0].close();
    expect(first.browser.isConnected()).toBe(true);

    expect((await fr24Fetch(READ)).status).toBe(200);
    expect(launched.length).toBe(2);
    expect(await goneWithin(first.pid, 10_000)).toBe(true);
  }, 60_000);

  test("a third failed read in a row still returns its error, and the browser is gone", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const first = newest();

    vendorFails = true;
    for (let read = 1; read <= 3; read++) {
      const outcome = await fr24Fetch(READ, 2_000).then(
        () => "answered",
        () => "failed"
      );
      expect(outcome).toBe("failed");
    }
    expect(await goneWithin(first.pid, 10_000)).toBe(true);

    vendorFails = false;
    expect((await fr24Fetch(READ)).status).toBe(200);
    expect(launched.length).toBe(2);
  }, 60_000);

  test("reads cut off by a short limit leave the browser up, and a real failure still counts", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const first = newest();
    const fails = (timeoutMs: number) =>
      fr24Fetch(READ, timeoutMs).then(
        () => "answered",
        (err: unknown) => String(err)
      );

    // Two real failures: one more would take the browser down.
    vendorFails = true;
    for (let read = 1; read <= 2; read++) expect(await fails(2_000)).toContain("Failed to fetch");

    vendorFails = false;
    vendorHangs = true;
    for (let read = 1; read <= 4; read++) expect(await fails(200)).toContain("AbortError");
    expect(first.browser.isConnected()).toBe(true);
    expect(launched.length).toBe(1);

    // Cut off with the time a fetch should have, it is a failure: the third.
    expect(await fails(4_900)).toContain("AbortError");
    expect(await goneWithin(first.pid, 10_000)).toBe(true);
  }, 60_000);

  test("stops waiting on a Chromium that does not act on the close, and Playwright kills it", async () => {
    expect((await fr24Fetch(READ)).status).toBe(200);
    const { pid } = newest();
    // Stopped, the whole group is alive and answers nothing.
    process.kill(-pid, "SIGSTOP");

    const started = performance.now();
    const rings = await closeWaitsSet(closeFR24Transport);
    // Ours is 3 s; 8 leaves a slow machine room and still fails a wait raised
    // to 10 s, or Playwright's own 30 s.
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(aliveInGroup(pid).length).toBeGreaterThan(0);

    // Nobody waits on the stopped browser now. The close we left goes on
    // inside Playwright, which kills the group when its 30 s are up: now,
    // rather than wait them out.
    expect(rings.length).toBe(1);
    rings[0]();
    expect(await goneWithin(pid, 60_000)).toBe(true);
  }, 120_000);
});
