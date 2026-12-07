/**
 * The guard in tests/no-outside-hosts.ts: a test that tries a host other than
 * this machine is refused and fails by name, by fetch and by a Playwright
 * browser alike, and what stays on this machine still works. On 1 Dec 2026
 * three test files asked the plane lookup's vendor for real whenever the
 * transport's browser was installed, as CI's is.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { chromium } from "playwright";
import { closeBrowser } from "./helpers";
import { OutsideHostRefused, isThisMachine, takeRefusals } from "./no-outside-hosts";

const ROOT = join(import.meta.dir, "..");

function chromiumPath(): string | null {
  const named = process.env.EXTENSION_TEST_CHROMIUM;
  if (named) return named;
  try {
    const own = chromium.executablePath();
    return existsSync(own) ? own : null;
  } catch {
    return null;
  }
}

/** The transport launches Playwright's own browser, never one named by the environment. */
function transportCanLaunch(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

const CHROMIUM = chromiumPath();
if (!CHROMIUM) {
  if (process.env.CI) {
    throw new Error("no Chromium for tests/no-outside-hosts.test.ts: install Playwright's browser");
  }
  console.warn(
    "SKIPPED the browser half of tests/no-outside-hosts.test.ts: no Chromium. Run `bun run install-browser`, or set EXTENSION_TEST_CHROMIUM."
  );
}

describe("which hosts are this machine", () => {
  test("loopback names and addresses, and addresses that go nowhere", () => {
    for (const here of [
      "http://localhost:3000/x",
      "http://LOCALHOST/",
      "http://app.localhost:8080/",
      "http://127.0.0.1:9/",
      "http://127.8.9.10/",
      "http://[::1]:3000/",
      "ws://localhost:1/",
      "data:text/plain,hi",
      "blob:http://localhost/1",
      "about:blank",
      "file:///tmp/x",
    ]) {
      expect(isThisMachine(new URL(here)), here).toBe(true);
    }
  });

  test("everything else is outside, however it is written", () => {
    for (const outside of [
      "https://api.flightradar24.com/common/v1/flight/list.json",
      "https://docs.google.com/spreadsheets/d/x/htmlview",
      "https://www.united.com/",
      "https://www.alaskaair.com/",
      "https://api.indexnow.org/indexnow",
      "https://http-intake.logs.datadoghq.com/",
      "http://unitedstarlinktracker.com/",
      "http://localhost.example/",
      "http://127.0.0.1.example/",
      "http://localhost@vendor.example/",
      "http://10.0.0.5/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://[2001:db8::1]/",
      "http://1.1.1.1/",
      "http://2130706433.example/",
      "wss://vendor.example/feed",
    ]) {
      expect(isThisMachine(new URL(outside)), outside).toBe(false);
    }
  });
});

describe("fetch", () => {
  test("an outside host is refused before anything is sent, in each form fetch takes", async () => {
    const forms: Array<[string, Parameters<typeof fetch>[0]]> = [
      ["https://vendor.example/a", "https://vendor.example/a"],
      ["https://vendor.example/b", new URL("https://vendor.example/b")],
      ["http://vendor.example/c", new Request("http://vendor.example/c", { method: "POST" })],
    ];
    for (const [, input] of forms) {
      await expect(fetch(input)).rejects.toBeInstanceOf(OutsideHostRefused);
    }
    expect(takeRefusals()).toEqual(forms.map(([url]) => ({ way: "fetch", url })));
    expect(takeRefusals()).toEqual([]);
  });

  test("this machine still answers, by address and by name", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("here") });
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("here");
      expect(await (await fetch(new URL(`http://localhost:${server.port}/`))).text()).toBe("here");
      expect(await (await fetch("data:text/plain,inline")).text()).toBe("inline");
    } finally {
      server.stop(true);
    }
    expect(takeRefusals()).toEqual([]);
  });

  test("no code uses fetch's other name, which the guard cannot replace", async () => {
    const users: string[] = [];
    for (const pattern of ["src/**/*.{ts,tsx}", "scripts/**/*.ts", "tests/**/*.{ts,tsx}", "*.ts"]) {
      for await (const file of new Glob(pattern).scan({ cwd: ROOT })) {
        if (file.startsWith("tests/no-outside-hosts")) continue;
        if (/\bBun\s*\.\s*fetch\b/.test(readFileSync(join(ROOT, file), "utf8"))) users.push(file);
      }
    }
    expect(users).toEqual([]);
  });
});

describe("a test run that reaches out", () => {
  test("fails each test that tried, by name, though the test swallowed the refusal", async () => {
    const child = Bun.spawnSync({
      cmd: [process.execPath, "test", "./tests/fixtures/outside-host-child.ts"],
      cwd: ROOT,
      timeout: 90_000,
    });
    const out = `${child.stdout.toString()}\n${child.stderr.toString()}`;
    // The child's pipes are closed a second time when its handle is collected
    // (Bun 1.3.13; see closeBrowser): collect now, while the numbers are nobody's.
    await closeBrowser(undefined);
    expect(child.exitCode).toBe(1);
    expect(out).toContain("(fail) reaches out by fetch and swallows the refusal");
    expect(out).toContain("(fail) reaches out twice, once with a Request");
    expect(out).not.toContain("(fail) stays on this machine");
    expect(out).not.toContain("(fail) runs after the others and is not blamed for them");
    expect(out).toContain(
      "(fail) asks the plane lookup's own transport, as production launches it"
    );
    // The fourth failure is the attempt a hook made after the last test.
    expect(out).toMatch(/\n\s*2 pass\n\s*4 fail\n/);
    expect(out).toContain("1 attempt(s) to reach an outside host after this file's last test");
    expect(out).toContain("fetch: https://late.example/teardown");
    // With a browser to launch, the transport gets as far as opening the
    // vendor's address, and no further.
    if (transportCanLaunch()) {
      expect(out).toContain("browser: https://api.flightradar24.com/common/v1/flight/list.json");
    }
    expect(out).toContain("fetch: https://vendor.example/lookup?flight=UA123");
    expect(out).toContain("2 attempt(s) to reach an outside host");
    expect(out).toContain("fetch: http://sheet.example/a");
    expect(out).toContain("fetch: https://airline.example/b");
    // The refusal says where the attempt came from.
    expect(out).toContain("outside-host-child.ts:");
  }, 100_000);
});

describe.skipIf(!CHROMIUM)("a browser Playwright launches", () => {
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const launched = async () => {
    browser ??= await chromium.launch({ executablePath: CHROMIUM ?? undefined, timeout: 30_000 });
    return browser;
  };
  afterAll(() => closeBrowser(browser));

  test("a page's navigation and its own fetch are both refused", async () => {
    const context = await (await launched()).newContext();
    try {
      const page = await context.newPage();
      // The page's own fetch goes first, from about:blank. After a refused
      // navigation Chromium commits its error page a moment later, and under a
      // full run's load that commit could destroy an evaluate's context midway.
      const fetched = await page.evaluate(() =>
        fetch("https://vendor.example/data").then(
          () => "sent",
          () => "refused"
        )
      );
      expect(fetched).toBe("refused");
      await expect(page.goto("https://vendor.example/page", { timeout: 10_000 })).rejects.toThrow();
      expect(takeRefusals()).toEqual([
        { way: "browser", url: "https://vendor.example/data" },
        { way: "browser", url: "https://vendor.example/page" },
      ]);
    } finally {
      await context.close();
    }
  }, 40_000);

  test("a page made without a context of its own is held to the same rule", async () => {
    const page = await (await launched()).newPage();
    try {
      await expect(page.goto("http://vendor.example/", { timeout: 10_000 })).rejects.toThrow();
      expect(takeRefusals()).toEqual([{ way: "browser", url: "http://vendor.example/" }]);
    } finally {
      await page.close();
    }
  }, 40_000);

  test("a test may still answer a named host from this machine, and open a local server", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response("<p id=where>local</p>", { headers: { "content-type": "text/html" } }),
    });
    const context = await (await launched()).newContext();
    try {
      // What the planner's and the extension's browser tests do: the site's
      // own name, answered by a route and never looked up.
      await context.route("**/*", (route) =>
        new URL(route.request().url()).host === "unitedstarlinktracker.com"
          ? route.fulfill({ contentType: "text/html", body: "<p id=where>routed</p>" })
          : route.fallback()
      );
      const page = await context.newPage();
      await page.goto("http://unitedstarlinktracker.com/route-planner");
      expect(await page.textContent("#where")).toBe("routed");
      await page.goto(`http://127.0.0.1:${server.port}/`);
      expect(await page.textContent("#where")).toBe("local");
      await page.goto(`http://localhost:${server.port}/`);
      expect(await page.textContent("#where")).toBe("local");
      expect(takeRefusals()).toEqual([]);
    } finally {
      await context.close();
      server.stop(true);
    }
  }, 40_000);

  test("attaching to a browser that is already running is refused", async () => {
    await expect(chromium.connectOverCDP("http://vendor.example:9222")).rejects.toBeInstanceOf(
      OutsideHostRefused
    );
    await expect(chromium.connect("ws://vendor.example/")).rejects.toBeInstanceOf(
      OutsideHostRefused
    );
    expect(takeRefusals().map((r) => r.url)).toEqual(["connectOverCDP()", "connect()"]);
  });
});
