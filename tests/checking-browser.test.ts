/**
 * The browser that reads other sites' pages (src/utils/checking-browser.ts):
 * it is handed a short list of environment names, every launch goes through
 * one function, and where the process is root with the image's `browser` user
 * present, the browser and the United check's helper run as that user.
 *
 * Nothing here opens a site: every page is a stand-in served from this
 * machine. The last block needs root and that user, so it runs in the built
 * image (and skips in CI, which is neither); the blocks before it hold
 * everywhere.
 */

import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Glob } from "bun";
import type { Browser } from "playwright";
import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { metrics, normalizeBrowserDropReason } from "../src/observability/metrics";
import { emitDataFreshness } from "../src/scripts/data-freshness";
import {
  UNITED_SITE,
  checkStarlinkStatus,
  flightStatusUrl,
} from "../src/scripts/united-starlink-checker";
import { checkStarlinkStatusSubprocess } from "../src/scripts/united-starlink-checker-subprocess";
import {
  BROWSER_USER,
  CheckingBrowserRefused,
  DROP_REASON_WORDS,
  type DropPlan,
  type Dropped,
  type HostFacts,
  PREFLIGHT_TRIES,
  type PreflightOutcome,
  REFUSED_RECHECK_MS,
  asBrowserUser,
  browserLaunchEnv,
  checkerChildEnv,
  checkingBrowserPlan,
  checkingBrowserState,
  dropFlags,
  launchCheckingBrowser,
  otherUserOf,
  planDrop,
  prepareCheckingBrowser,
  readHostFacts,
  useHostFacts,
} from "../src/utils/checking-browser";
import { type WhyNot, browserDescribe, describe, test } from "./browser";
import { closeBrowser, makeFreshDb } from "./helpers";

chromium.use(StealthPlugin());

const ROOT = path.join(import.meta.dir, "..");
const LINUX = process.platform === "linux";
const SECRET_NAME = /KEY|SECRET|TOKEN|WEBHOOK|PASSWORD/i;

// Stand-in names and values: no real credential is read or set anywhere here.
const SERVER_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/root",
  TZ: "UTC",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  NODE_ENV: "production",
  LOG_DIR: "/srv/ua-starlink-tracker/logs",
  PLAYWRIGHT_BROWSERS_PATH: "/app/do_not_commit/playwright-browsers",
  DD_ENV: "prod",
  DD_SERVICE: "ua-starlink-tracker",
  DD_API_KEY: "stand-in",
  AEROAPI_KEY: "stand-in",
  SHEETS_API_KEY: "stand-in",
  SLACK_WEBHOOK_URL: "stand-in",
  VAPID_PRIVATE_KEY: "stand-in",
  INDEXNOW_KEY: "stand-in",
  DATABASE_PASSWORD: "stand-in",
  GITHUB_TOKEN: "stand-in",
  SESSION_SECRET: "stand-in",
  // On the pattern both lists allow, and still refused by its name.
  LC_TOKEN: "stand-in",
  SOMETHING_ELSE: "stand-in",
};

const DROPPED: Dropped = {
  state: "dropped",
  uid: BROWSER_USER.uid,
  gid: BROWSER_USER.gid,
  home: "/home/browser",
  binary: "/browsers/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell",
  wrapper: "/app/scripts/browser-as-user.sh",
  setpriv: "/usr/bin/setpriv",
};
const SAME_USER: DropPlan = { state: "same_user", reason: "not_root" };
const REFUSED: DropPlan = { state: "refused", reason: "preflight_failed" };
const WRAPPER = path.join(ROOT, "scripts/browser-as-user.sh");

const passwdWith = (uid: number, gid: number, home = "/home/browser") =>
  `root:x:0:0:root:/root:/bin/bash\nbrowser:x:${uid}:${gid}::${home}:/usr/sbin/nologin\n`;

/** Root in the image with every piece present; each test changes what it is about. */
const rootInTheImage: HostFacts = {
  platform: "linux",
  uid: 0,
  passwd: passwdWith(BROWSER_USER.uid, BROWSER_USER.gid),
  setpriv: "/usr/bin/setpriv",
  wrapper: WRAPPER,
  binaries: [DROPPED.binary],
  preflight: () => "passed",
  clearLeftovers: () => {},
  pause: () => {},
};

/** The error lines the logger writes while `run` runs (it writes WARN and ERROR to stderr). */
async function errorLines(run: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: unknown) => {
    if (typeof line === "string" && line.includes('"level":"error"')) lines.push(line);
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines.map((line) => JSON.parse(line).message as string);
}

/** What the five-minute sweep sends on the checking browser's gauge. */
function gaugeSent(): { value: number; tags: Record<string, string> }[] {
  const sent: { value: number; tags: Record<string, string> }[] = [];
  const spy = spyOn(metrics, "gauge").mockImplementation((name, value, tags) => {
    if (name === "checking_browser.dropped") {
      sent.push({ value, tags: tags as Record<string, string> });
    }
  });
  try {
    emitDataFreshness(makeFreshDb());
  } finally {
    spy.mockRestore();
  }
  return sent;
}

/**
 * Read from the machine, not from the code under test: root, with the image's
 * user in the passwd file. There the plan must be to drop, and a plan that is
 * not fails the last block instead of skipping it.
 */
const EXPECT_DROP =
  LINUX &&
  process.getuid?.() === 0 &&
  (() => {
    try {
      return /^browser:[^:]*:10001:10001:/m.test(fs.readFileSync("/etc/passwd", "utf8"));
    } catch {
      return false;
    }
  })();

describe("the environment a browser and the checker are given", () => {
  for (const [who, build] of [
    ["the browser", browserLaunchEnv],
    ["the checker", checkerChildEnv],
  ] as const) {
    for (const plan of [DROPPED, SAME_USER]) {
      test(`${who} (${plan.state}) gets no credential, whatever the server holds`, () => {
        const env = build(SERVER_ENV, plan);
        for (const name of Object.keys(env)) expect(name).not.toMatch(SECRET_NAME);
        for (const name of ["AEROAPI_KEY", "SHEETS_API_KEY", "SLACK_WEBHOOK_URL"]) {
          expect(env).not.toHaveProperty(name);
        }
        expect(env).not.toHaveProperty("SOMETHING_ELSE");
        expect(Object.values(env)).not.toContain("stand-in");
      });
    }
  }

  test("what a site could tell apart passes through: time zone, locale, a proxy", () => {
    const proxy = {
      https_proxy: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      no_proxy: "localhost",
      SOCKS_SERVER: "127.0.0.1:9",
      SOCKS_VERSION: "5",
    };
    const env = browserLaunchEnv({ ...SERVER_ENV, ...proxy }, SAME_USER);
    expect(env).toEqual({
      PATH: SERVER_ENV.PATH,
      HOME: "/root",
      TZ: "UTC",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      ...proxy,
    });
  });

  test("as the browser user the home is its own, and the wrapper is told what to start", () => {
    const roots = { TMPDIR: "/root/tmp", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "/root/cache" };
    const env = browserLaunchEnv({ ...SERVER_ENV, ...roots }, DROPPED);
    expect(checkerChildEnv({ ...SERVER_ENV, ...roots }, DROPPED)).not.toHaveProperty(
      "BUN_RUNTIME_TRANSPILER_CACHE_PATH"
    );
    expect(checkerChildEnv({ ...SERVER_ENV, ...roots }, SAME_USER)).toMatchObject(roots);
    expect(env.HOME).toBe("/home/browser");
    expect(env).not.toHaveProperty("TMPDIR");
    expect(env.CHECKING_BROWSER_BIN).toBe(DROPPED.binary);
    expect(env.CHECKING_BROWSER_SETPRIV).toBe("/usr/bin/setpriv");
    expect(env.CHECKING_BROWSER_UID).toBe(String(BROWSER_USER.uid));
    expect(env.CHECKING_BROWSER_GID).toBe(String(BROWSER_USER.gid));
  });

  test("the checker keeps what it reads itself and is told it is the helper", () => {
    const env = checkerChildEnv(SERVER_ENV, DROPPED);
    expect(env).toMatchObject({
      SUBPROCESS_MODE: "1",
      HOME: "/home/browser",
      NODE_ENV: "production",
      LOG_DIR: SERVER_ENV.LOG_DIR,
      PLAYWRIGHT_BROWSERS_PATH: SERVER_ENV.PLAYWRIGHT_BROWSERS_PATH,
      DD_ENV: "prod",
      DD_SERVICE: "ua-starlink-tracker",
    });
    expect(checkerChildEnv(SERVER_ENV, SAME_USER).HOME).toBe("/root");
  });
});

describe("one launcher", () => {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts" }),
    tsx: new Bun.Transpiler({ loader: "tsx" }),
  };
  // Without comments, so a sentence about a launch is not a launch.
  const code = (file: string) =>
    transpilers[file.endsWith(".tsx") ? "tsx" : "ts"].transformSync(
      fs.readFileSync(path.join(ROOT, file), "utf8")
    );

  test("no file under src/ launches a browser but the launcher", async () => {
    const launching: string[] = [];
    for await (const file of new Glob("src/**/*.{ts,tsx}").scan({ cwd: ROOT })) {
      if (/\.\s*(?:launch|launchPersistentContext|launchServer)\s*\(/.test(code(file))) {
        launching.push(file);
      }
    }
    expect(launching).toEqual(["src/utils/checking-browser.ts"]);
  });

  test("the checker's spawn takes its command and environment from the launcher's module", () => {
    const spawn = code("src/scripts/united-starlink-checker-subprocess.ts");
    expect(spawn).not.toContain("process.env");
    // Both from the one plan read for this check, so a refused plan spawns nothing.
    expect(spawn).toMatch(/const plan = checkingBrowserPlan\(\);/);
    expect(spawn).toMatch(/env:\s*checkerChildEnv\(undefined, plan\)/);
    expect(spawn).toMatch(/asBrowserUser\(\s*\[\s*"bun",[\s\S]*?\],\s*plan\s*\)/);
    // Bun 1.3.13 ignores both on spawn without an error: the drop is a command.
    expect(spawn).not.toMatch(/\b[ug]id\s*:/);
  });

  // Written out, not taken from the code: both ids, for good (real, effective
  // and saved), no other group, no way to gain a privilege or a capability.
  const FLAGS = [
    "--reuid=10001",
    "--regid=10001",
    "--clear-groups",
    "--no-new-privs",
    "--inh-caps=-all",
    "--bounding-set=-all",
  ];

  test("the checker's command and the wrapper script drop with the same flags", () => {
    expect(dropFlags(BROWSER_USER.uid, BROWSER_USER.gid)).toEqual(FLAGS);
    expect(asBrowserUser(["bun", "x.ts"], DROPPED)).toEqual([
      "/usr/bin/setpriv",
      ...FLAGS,
      "--",
      "bun",
      "x.ts",
    ]);
    expect(asBrowserUser(["bun", "x.ts"], SAME_USER)).toEqual(["bun", "x.ts"]);

    const wrapper = fs.readFileSync(path.join(ROOT, "scripts/browser-as-user.sh"), "utf8");
    const commands = wrapper.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
    expect(commands.at(-1)).toBe(
      `exec "$setpriv" ${FLAGS.join(" ").replace("=10001", '="$uid"').replace("=10001", '="$gid"')} -- "$bin" "$@"`
    );
    // What it runs as root is not looked up through the PATH it was handed.
    expect(commands.filter((l) => /\b(?:chown|setpriv)\b/.test(l) && !l.includes("="))).toEqual([
      '      if [ -d "$dir" ] && [ ! -L "$dir" ]; then command -p chown -hR "$uid:$gid" "$dir"; fi',
    ]);
    expect(commands).toContain(
      "unset CHECKING_BROWSER_BIN CHECKING_BROWSER_SETPRIV CHECKING_BROWSER_UID CHECKING_BROWSER_GID"
    );
  });

  test("the server's boot makes the files right before any job can launch", () => {
    const boot = code("server.ts");
    const at = (text: string) => boot.indexOf(text);
    expect(at("prepareCheckingBrowser(")).toBeGreaterThan(at("migrate(db)"));
    expect(at("prepareCheckingBrowser(")).toBeLessThan(at("startJob("));
    expect(at("migrate(db)")).toBeGreaterThan(-1);
  });
});

describe("the plan: when the browser is started as its own user", () => {
  const passwd = passwdWith;

  test("root, with the user and every piece present: through the wrapper", () => {
    expect(readHostFacts().wrapper).toBe(WRAPPER);
    const plan = planDrop(rootInTheImage);
    expect(plan).toMatchObject({
      state: "dropped",
      uid: BROWSER_USER.uid,
      gid: BROWSER_USER.gid,
      home: "/home/browser",
      binary: DROPPED.binary,
      setpriv: "/usr/bin/setpriv",
    });
    if (plan.state !== "dropped") throw new Error("unreachable");
    expect(path.relative(ROOT, plan.wrapper)).toBe("scripts/browser-as-user.sh");
    // Git and the image's COPY carry the mode; without it the launch would fail.
    expect(fs.statSync(plan.wrapper).mode & 0o111).toBe(0o111);
  });

  test("the preflight is asked once, about the very plan that would be used", () => {
    const asked: Dropped[] = [];
    const plan = planDrop({
      ...rootInTheImage,
      preflight: (c) => (asked.push(c) > 0 ? "passed" : "browser_refused"),
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe(plan as Dropped);
  });

  test("the headless shell is the build this Playwright starts, on arm64 as well", () => {
    // Playwright's own list, read here and not through the code under test.
    const list = JSON.parse(
      fs.readFileSync(path.join(ROOT, "node_modules/playwright-core/browsers.json"), "utf8")
    ) as { browsers: { name: string; revision: string }[] };
    const revision = list.browsers.find((b) => b.name === "chromium-headless-shell")?.revision;
    expect(revision).toMatch(/^\d+$/);
    const browsers = fs.mkdtempSync(path.join(os.tmpdir(), "cb-browsers-"));
    try {
      const shell = (build: string, machine: string) =>
        path.join(browsers, `chromium_headless_shell-${build}`, machine, "chrome-headless-shell");
      const own = shell(revision as string, "chrome-headless-shell-linux-arm64");
      // Left by another Playwright version, and the full Chrome: neither is it.
      const stale = shell("1", "chrome-headless-shell-linux64");
      for (const file of [own, stale]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "");
      }
      fs.mkdirSync(path.join(browsers, `chromium-${revision}/chrome-linux64`), { recursive: true });
      expect(readHostFacts(browsers).binaries).toEqual([own]);
      fs.rmSync(path.dirname(path.dirname(own)), { recursive: true });
      expect(readHostFacts(browsers).binaries).toEqual([]);
    } finally {
      fs.rmSync(browsers, { recursive: true, force: true });
    }
  });

  test.each([
    ["any other user", { uid: 1001 }, "not_root"],
    ["another system", { platform: "darwin" }, "not_linux"],
    ["no such user", { passwd: "root:x:0:0:root:/root:/bin/bash\n" }, "no_user"],
    ["a user of that name with other ids", { passwd: passwd(1000, 1000) }, "no_user"],
    ["not root, and no user list to be read", { uid: 1001, passwd: null }, "not_root"],
    [
      "another system, and no user list to be read",
      { platform: "darwin", passwd: null },
      "not_linux",
    ],
  ] as const)(
    "%s: no browser user, so as the current user, and it says why",
    (_name, change, reason) => {
      expect(planDrop({ ...rootInTheImage, ...change })).toEqual({ state: "same_user", reason });
    }
  );

  test.each([
    ["no setpriv", { setpriv: null }, "no_setpriv"],
    ["a wrapper that cannot be run", { wrapper: null }, "no_wrapper"],
    ["no headless shell", { binaries: [] }, "no_binary"],
    ["two headless shells", { binaries: [DROPPED.binary, `${DROPPED.binary}2`] }, "no_binary"],
    ["a host that refuses the switch", { preflight: () => "browser_refused" }, "preflight_failed"],
    ["a helper that cannot load", { preflight: () => "helper_refused" }, "preflight_failed"],
    ["no temp folder to be had", { preflight: () => "no_temp_folder" }, "preflight_failed"],
  ] as const)(
    "%s, with the browser user there: refused, never as root",
    (_name, change, reason) => {
      expect(planDrop({ ...rootInTheImage, ...change } as HostFacts)).toEqual({
        state: "refused",
        reason,
      });
    }
  );

  test("as root on Linux, a user list that cannot be read: refused, never taken for no user", () => {
    expect(planDrop({ ...rootInTheImage, passwd: null })).toEqual({
      state: "refused",
      reason: "no_user_list",
    });
  });

  test("out of file descriptors as the user list is read: the facts say unreadable, and root refuses", () => {
    const read = fs.readFileSync;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (file === "/etc/passwd") {
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      }
      return (read as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    try {
      const facts = readHostFacts();
      expect(facts.passwd).toBeNull();
      expect(planDrop({ ...rootInTheImage, ...facts, platform: "linux", uid: 0 })).toEqual({
        state: "refused",
        reason: "no_user_list",
      });
    } finally {
      spy.mockRestore();
    }
  });

  /** A preflight that answers from `outcomes` in turn and logs each call among the others'. */
  const scripted = (outcomes: PreflightOutcome[], calls: string[]): Partial<HostFacts> => ({
    preflight: () => {
      calls.push("check");
      return outcomes[calls.filter((c) => c === "check").length - 1] ?? "browser_refused";
    },
    clearLeftovers: () => {
      calls.push("clear");
    },
    pause: (ms) => {
      calls.push(`pause ${ms}`);
    },
  });

  test("a check that fails once and then passes: dropped, after one pause", () => {
    const calls: string[] = [];
    const plan = planDrop({ ...rootInTheImage, ...scripted(["browser_refused", "passed"], calls) });
    expect(plan.state).toBe("dropped");
    expect(calls).toEqual(["check", "pause 1000", "check"]);
  });

  test("no temp folder to be had: the browser user's leftovers are cleared before the second try", () => {
    const calls: string[] = [];
    const plan = planDrop({ ...rootInTheImage, ...scripted(["no_temp_folder", "passed"], calls) });
    expect(plan.state).toBe("dropped");
    expect(calls).toEqual(["check", "clear", "pause 1000", "check"]);
  });

  test("a check that keeps failing is tried a set number of times, then refused", () => {
    const calls: string[] = [];
    const plan = planDrop({ ...rootInTheImage, ...scripted([], calls) });
    expect(plan).toEqual({ state: "refused", reason: "preflight_failed" });
    expect(PREFLIGHT_TRIES).toBe(2);
    expect(calls.filter((c) => c === "check")).toHaveLength(PREFLIGHT_TRIES);
    expect(calls).not.toContain("clear");
  });

  test("this process: dropped only as root, and the gauge's words follow the plan", () => {
    const plan = checkingBrowserPlan();
    const state = checkingBrowserState();
    if (process.getuid?.() !== 0) expect(plan.state).toBe("same_user");
    if (EXPECT_DROP) expect(plan.state).toBe("dropped");
    expect(state.state).toBe(plan.state);
    expect(state.reason).toBe(plan.state === "dropped" ? "none" : plan.reason);
    expect(asBrowserUser(["true"]).at(-1)).toBe("true");
  });

  test("the gauge's reason tag takes the plan's words and nothing else", () => {
    for (const word of ["none", ...DROP_REASON_WORDS]) {
      expect(normalizeBrowserDropReason(word)).toBe(word);
    }
    expect(DROP_REASON_WORDS).toHaveLength(9);
    expect(normalizeBrowserDropReason("anything else")).toBe("other");
  });

  test("a started process under another user is told apart from one still switching", () => {
    const status = (real: number, effective: number) =>
      `Name:\tx\nUid:\t${real}\t${effective}\t${real}\t${real}\nGid:\t0\t0\t0\t0\n`;
    const shell = `${DROPPED.binary}\0--no-sandbox\0`;
    expect(otherUserOf(status(10001, 10001), shell)).toBeNull();
    expect(otherUserOf(status(0, 0), shell)).toBe(0);
    expect(otherUserOf(status(10001, 0), shell)).toBe(0);
    expect(otherUserOf(status(1000, 1000), "bun\0checker.ts\0")).toBe(1000);
    // setpriv itself, a moment before it becomes the user.
    expect(otherUserOf(status(0, 0), "/usr/bin/setpriv\0--reuid=10001\0--\0bun\0")).toBeNull();
    expect(otherUserOf("", shell)).toBeNull();
  });
});

describe("a refused plan starts nothing, says so, and is worked out again later", () => {
  afterEach(() => useHostFacts(null));

  // Root with the image's user, and a start-up check that fails every time.
  const failing = (): HostFacts => ({ ...rootInTheImage, preflight: () => "browser_refused" });

  test("the plan is refused, as an error line, and the gauge reads 0 with state refused", async () => {
    useHostFacts(failing);
    const said = await errorLines(() => checkingBrowserPlan());
    expect(checkingBrowserPlan()).toEqual({ state: "refused", reason: "preflight_failed" });
    expect(
      said.filter((m) => m.startsWith("Checking browser: refused (preflight_failed)"))
    ).toHaveLength(1);
    expect(checkingBrowserState()).toEqual({ state: "refused", reason: "preflight_failed" });
    expect(gaugeSent()).toEqual([
      { value: 0, tags: { state: "refused", reason: "preflight_failed", airline: "all" } },
    ]);
  });

  test("no launch: the launcher is never asked, and the error says why", async () => {
    useHostFacts(failing);
    const asked: unknown[] = [];
    const launcher = {
      launch: async (options?: unknown) => {
        asked.push(options);
        throw new Error("a browser was launched");
      },
    };
    const launched = launchCheckingBrowser(launcher);
    const refused = await launched.catch((e) => e);
    expect(refused).toBeInstanceOf(CheckingBrowserRefused);
    expect(refused).toMatchObject({ reason: "preflight_failed" });
    expect(asked).toEqual([]);
  });

  test("no United check helper: nothing is spawned", async () => {
    useHostFacts(failing);
    expect(() => asBrowserUser(["true"])).toThrow(CheckingBrowserRefused);
    // Every helper that is spawned is counted once it ends, whatever its end.
    const counted: unknown[] = [];
    const spy = spyOn(metrics, "increment").mockImplementation((name, tags) => {
      if (name === "vendor.request") counted.push(tags);
    });
    try {
      const check = checkStarlinkStatusSubprocess(
        "4680",
        "2026-01-01",
        "AUS",
        "DEN",
        "http://127.0.0.1:9"
      );
      expect(await check.catch((e) => e)).toBeInstanceOf(CheckingBrowserRefused);
    } finally {
      spy.mockRestore();
    }
    expect(counted).toEqual([]);
  });

  test("a refused plan is kept for ten minutes, then worked out again", () => {
    let passes = false;
    let checks = 0;
    useHostFacts(() => ({
      ...rootInTheImage,
      preflight: () => {
        checks++;
        return passes ? "passed" : "browser_refused";
      },
    }));
    const t0 = Date.now();
    expect(checkingBrowserPlan(t0).state).toBe("refused");
    expect(checks).toBe(PREFLIGHT_TRIES);
    passes = true;
    expect(checkingBrowserPlan(t0 + REFUSED_RECHECK_MS - 1).state).toBe("refused");
    expect(checks).toBe(PREFLIGHT_TRIES);
    expect(checkingBrowserPlan(t0 + REFUSED_RECHECK_MS).state).toBe("dropped");
    expect(checks).toBe(PREFLIGHT_TRIES + 1);
    // A plan that works is kept.
    expect(checkingBrowserPlan(t0 + 10 * REFUSED_RECHECK_MS).state).toBe("dropped");
    expect(checks).toBe(PREFLIGHT_TRIES + 1);
  });

  test("a refused plan never turns into running as the server's own user at a recheck", async () => {
    let now: Partial<HostFacts> = { preflight: () => "browser_refused" };
    useHostFacts(() => ({ ...rootInTheImage, ...now }));
    const t0 = Date.now();
    await errorLines(() => checkingBrowserPlan(t0));
    expect(checkingBrowserPlan(t0)).toEqual(REFUSED);

    // The recheck reads no browser user: what was meant at the refusal still is.
    now = { passwd: "root:x:0:0:root:/root:/bin/bash\n" };
    await errorLines(() => checkingBrowserPlan(t0 + REFUSED_RECHECK_MS));
    expect(checkingBrowserPlan(t0 + REFUSED_RECHECK_MS)).toEqual(REFUSED);
    expect(
      await launchCheckingBrowser({ launch: async () => ({}) as Browser }).catch((e) => e)
    ).toBeInstanceOf(CheckingBrowserRefused);
    expect(() => asBrowserUser(["true"])).toThrow(CheckingBrowserRefused);

    // The recheck is out of file descriptors as it reads the user list.
    now = { passwd: null };
    await errorLines(() => checkingBrowserPlan(t0 + 2 * REFUSED_RECHECK_MS));
    expect(checkingBrowserPlan(t0 + 2 * REFUSED_RECHECK_MS).state).toBe("refused");

    // Its start-up check throws, and the host's own user list then reads as no browser user.
    now = {
      passwd: "root:x:0:0:root:/root:/bin/bash\n",
      preflight: () => {
        throw new Error("boom");
      },
    };
    await errorLines(() => checkingBrowserPlan(t0 + 3 * REFUSED_RECHECK_MS));
    expect(checkingBrowserPlan(t0 + 3 * REFUSED_RECHECK_MS).state).toBe("refused");

    // Once the switch works, it drops as before.
    now = {};
    expect(checkingBrowserPlan(t0 + 4 * REFUSED_RECHECK_MS).state).toBe("dropped");
  });

  test("a start-up check that throws, with the browser user there: refused, not as root", async () => {
    useHostFacts(() => ({
      ...rootInTheImage,
      preflight: () => {
        throw new Error("boom");
      },
    }));
    await errorLines(() => checkingBrowserPlan());
    expect(checkingBrowserPlan()).toEqual({ state: "refused", reason: "preflight_failed" });
  });
});

describe("the boot step that makes the files right for the browser user", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-boot-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mode = (p: string) => fs.statSync(p).mode & 0o777;

  test("write by other users is closed on the database, its side files and its folder; read bits stay", () => {
    const data = path.join(dir, "data");
    fs.mkdirSync(path.join(data, "logs"), { recursive: true });
    const db = path.join(data, "plane-data.sqlite");
    for (const [file, bits] of [
      [db, 0o666],
      [`${db}-wal`, 0o646],
      [`${db}-shm`, 0o644],
    ] as const) {
      fs.writeFileSync(file, "x");
      fs.chmodSync(file, bits);
    }
    fs.chmodSync(data, 0o777);
    // Ids that own none of these files, as the image's browser user owns none of ours.
    const stranger = (process.getuid?.() ?? 0) + 4242;
    prepareCheckingBrowser(
      { dbPath: db, logDir: path.join(data, "logs") },
      { ...DROPPED, uid: stranger, gid: stranger }
    );
    expect(mode(db)).toBe(0o664);
    expect(mode(`${db}-wal`)).toBe(0o644);
    expect(mode(`${db}-shm`)).toBe(0o644);
    expect(mode(data)).toBe(0o775);
    expect(fs.statSync(path.join(data, "logs", "raw")).isDirectory()).toBe(true);
  });

  test("the log folder, the log file and any other folder named are closed the same way", () => {
    const data = path.join(dir, "others");
    const logs = path.join(data, "logs");
    const archive = path.join(data, "asset-archive");
    fs.mkdirSync(logs, { recursive: true });
    fs.mkdirSync(archive);
    fs.writeFileSync(path.join(logs, "app.log"), "x");
    for (const target of [logs, path.join(logs, "app.log"), archive]) fs.chmodSync(target, 0o777);
    const db = path.join(data, "plane-data.sqlite");
    fs.writeFileSync(db, "x");
    const stranger = (process.getuid?.() ?? 0) + 4242;
    prepareCheckingBrowser(
      { dbPath: db, logDir: logs, alsoClosed: [archive, path.join(data, "not-there")] },
      { ...DROPPED, uid: stranger, gid: stranger }
    );
    expect(mode(logs)).toBe(0o775);
    expect(mode(path.join(logs, "app.log"))).toBe(0o775);
    expect(mode(archive)).toBe(0o775);
  });

  test("a file that is the browser user's own by its ids is left as it is", () => {
    const data = path.join(dir, "own");
    fs.mkdirSync(data);
    const db = path.join(data, "plane-data.sqlite");
    fs.writeFileSync(db, "x");
    fs.chmodSync(db, 0o666);
    const me = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
    prepareCheckingBrowser({ dbPath: db, logDir: path.join(data, "logs") }, { ...DROPPED, ...me });
    expect(mode(db)).toBe(0o666);
  });

  test("refused, the files are made right all the same, for the recheck that may pass", () => {
    const data = path.join(dir, "refused");
    fs.mkdirSync(data);
    const db = path.join(data, "plane-data.sqlite");
    fs.writeFileSync(db, "x");
    fs.chmodSync(db, 0o666);
    prepareCheckingBrowser({ dbPath: db, logDir: path.join(data, "logs") }, REFUSED);
    expect(mode(db)).toBe(0o664);
    expect(fs.statSync(path.join(data, "logs", "raw")).isDirectory()).toBe(true);
  });

  test("with no drop it touches nothing", () => {
    const data = path.join(dir, "untouched");
    fs.mkdirSync(data);
    const db = path.join(data, "plane-data.sqlite");
    fs.writeFileSync(db, "x");
    fs.chmodSync(db, 0o666);
    prepareCheckingBrowser({ dbPath: db, logDir: path.join(data, "logs") }, SAME_USER);
    expect(mode(db)).toBe(0o666);
    expect(fs.existsSync(path.join(data, "logs"))).toBe(false);
  });
});

// ── With a real browser, against stand-in pages on this machine ─────────────

function headlessShell(): string | null {
  const facts = readHostFacts();
  return facts.binaries.length === 1 ? facts.binaries[0] : null;
}

const SHELL = headlessShell();

/** Why the launcher's browser blocks can't run here, or null when they can. */
const NO_LAUNCH: WhyNot = !LINUX
  ? `not Linux (${process.platform}): the launcher drops to the browser user through Linux-only calls`
  : SHELL
    ? null
    : "no headless shell at the revision Playwright pins under PLAYWRIGHT_BROWSERS_PATH (the launcher runs only that build)";

/** The block that plants a browser under another user needs to be someone other than that user. */
const NO_OTHER_USER: WhyNot =
  NO_LAUNCH ??
  (process.getuid?.() === BROWSER_USER.uid
    ? `running as the browser's own user (uid ${BROWSER_USER.uid}), so no other user to plant a browser under`
    : null);

interface Proc {
  pid: number;
  parent: number;
  argv: string[];
  /** The effective ids. */
  uid: number;
  gid: number;
  /** Real, effective, saved and filesystem, as /proc lists them. */
  uids: number[];
  gids: number[];
  groups: number[];
  noNewPrivs: string;
  /** Inheritable, permitted, effective, bounding. */
  caps: string[];
}

function processes(): Proc[] {
  const out: Proc[] = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const field = (name: string) =>
        (status.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "m"))?.[1] ?? "")
          .split(/\s+/)
          .filter(Boolean);
      const uids = field("Uid").map(Number);
      const gids = field("Gid").map(Number);
      out.push({
        pid: Number(pid),
        parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
        argv: fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean),
        uid: uids[1],
        gid: gids[1],
        uids,
        gids,
        groups: field("Groups").map(Number),
        noNewPrivs: field("NoNewPrivs")[0] ?? "",
        caps: ["CapInh", "CapPrm", "CapEff", "CapBnd"].map((name) => field(name)[0] ?? ""),
      });
    } catch {
      // Gone between the listing and the read.
    }
  }
  return out;
}

/** Every process below this one, at any depth. */
function descendants(of = process.pid): Proc[] {
  const all = processes();
  const found: Proc[] = [];
  const walk = (pid: number) => {
    for (const p of all.filter((x) => x.parent === pid)) {
      found.push(p);
      walk(p.pid);
    }
  };
  walk(of);
  return found;
}

// Chromium's helpers rewrite their command line into one string, binary first.
const browserProcesses = () =>
  descendants().filter((p) => p.argv[0] === SHELL || p.argv[0]?.startsWith(`${SHELL} `));

/** Every id the browser user's, for good; no other group; no capability anywhere. */
function expectFullyDropped(p: Proc): void {
  const { uid, gid } = BROWSER_USER;
  expect({ pid: p.pid, uids: p.uids, gids: p.gids, groups: p.groups }).toEqual({
    pid: p.pid,
    uids: [uid, uid, uid, uid],
    gids: [gid, gid, gid, gid],
    groups: [],
  });
  expect(p.noNewPrivs).toBe("1");
  expect(p.caps.map((c) => BigInt(`0x${c}`))).toEqual([0n, 0n, 0n, 0n]);
}

const alive = (p: Proc) => fs.existsSync(`/proc/${p.pid}`);

/**
 * What only the process's own user may read of it under /proc. Root cannot, in
 * a default container, so the read is then made with the ids of the process
 * itself (the kernel wants the group to match as well as the user). Null when
 * the process has gone meanwhile.
 */
async function readAsItsUser(p: Proc, script: string): Promise<string | null> {
  const as = [`--reuid=${p.uid}`, `--regid=${p.gid}`, "--clear-groups"];
  const read = Bun.spawnSync(["setpriv", ...as, "sh", "-c", script, "sh", String(p.pid)]);
  await closeBrowser(undefined);
  if (read.exitCode === 0) return read.stdout.toString();
  if (!alive(p)) return null;
  throw new Error(`cannot read /proc/${p.pid} as its user: ${read.stderr}`);
}

async function environNames(p: Proc): Promise<string[]> {
  let raw: string | null;
  try {
    raw = fs.readFileSync(`/proc/${p.pid}/environ`, "utf8");
  } catch {
    raw = await readAsItsUser(p, 'cat "/proc/$1/environ"');
  }
  return (raw ?? "")
    .split("\0")
    .filter(Boolean)
    .map((kv) => kv.split("=")[0]);
}

/** Where each open descriptor of the process leads. */
async function openFiles(p: Proc): Promise<string[]> {
  if (p.uid === process.getuid?.()) {
    try {
      const dir = `/proc/${p.pid}/fd`;
      return fs.readdirSync(dir).flatMap((fd) => {
        try {
          return [fs.readlinkSync(path.join(dir, fd))];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }
  const listed = await readAsItsUser(p, 'for fd in "/proc/$1/fd"/*; do readlink "$fd"; done; true');
  return (listed ?? "").split("\n").filter(Boolean);
}

/** A file and a database this process holds open, as the server holds its own. */
function holdOpen(): { dir: string; release: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-held-"));
  const fd = fs.openSync(path.join(dir, "app.log"), "a");
  const db = new Database(path.join(dir, "plane-data.sqlite"));
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE t (x)");
  return {
    dir,
    release: () => {
      fs.closeSync(fd);
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A stealth launch's options: the United check's until it began naming itself
// and dropped the plug-in; the FlightRadar24 transport still launches through
// it. Made anew for each launch: the stealth plug-in edits the argument list
// it is handed.
const checkerOptions = () => ({
  headless: true,
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
  ],
});

// One the name rule would refuse, and one only the short list keeps out.
const STAND_IN_KEY = "CHECKING_BROWSER_TEST_SECRET_KEY";
const STAND_IN_SETTING = "CHECKING_BROWSER_TEST_SETTING";
const holdStandIns = () => {
  process.env[STAND_IN_KEY] = "stand-in";
  process.env[STAND_IN_SETTING] = "stand-in";
};
const dropStandIns = () => {
  delete process.env[STAND_IN_KEY];
  delete process.env[STAND_IN_SETTING];
};

browserDescribe(import.meta.path, NO_LAUNCH, "a browser started through the launcher", () => {
  let site: ReturnType<typeof Bun.serve>;
  let browser: Browser | undefined;
  let held: ReturnType<typeof holdOpen>;

  beforeAll(async () => {
    held = holdOpen();
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response("<html><body><h1>Internet by Starlink</h1></body></html>", {
          headers: { "content-type": "text/html" },
        }),
    });
    holdStandIns();
    browser = await launchCheckingBrowser(chromium, checkerOptions());
  }, 40_000);

  afterAll(async () => {
    dropStandIns();
    await closeBrowser(browser);
    site?.stop(true);
    held?.release();
  });

  test("reads a page", async () => {
    const page = await browser!.newPage();
    await page.goto(`http://127.0.0.1:${site.port}/`);
    expect(await page.evaluate(() => document.body.innerText)).toBe("Internet by Starlink");
    await page.close();
  }, 30_000);

  test("it is the headless shell Playwright starts by itself, not the full Chrome", () => {
    // Found under this process by the path the plan would hand the wrapper.
    const started = browserProcesses().filter((p) => p.parent === process.pid);
    expect(started.map((p) => p.argv[0])).toEqual([SHELL as string]);
  });

  test("no process of it holds a credential the launching process holds", async () => {
    const procs = browserProcesses();
    expect(procs.length).toBeGreaterThan(1);
    // A helper that has rewritten its command line shows an empty environment;
    // the main process always shows its own.
    const names = new Set<string>();
    for (const p of procs) for (const name of await environNames(p)) names.add(name);
    expect([...names]).toContain("PATH");
    expect([...names]).not.toContain(STAND_IN_KEY);
    expect([...names]).not.toContain(STAND_IN_SETTING);
    expect([...names].filter((name) => SECRET_NAME.test(name))).toEqual([]);
    // The wrapper's own three names are gone before the browser starts.
    expect([...names].filter((name) => name.startsWith("CHECKING_BROWSER_"))).toEqual(
      [STAND_IN_KEY, STAND_IN_SETTING].filter((name) => names.has(name))
    );
  }, 30_000);

  test("no process of it holds a file the launching process has open", async () => {
    const open: string[] = [];
    for (const p of browserProcesses()) open.push(...(await openFiles(p)));
    expect(open.length).toBeGreaterThan(3);
    expect(open.filter((target) => target.startsWith(held.dir))).toEqual([]);
  }, 30_000);
});

browserDescribe(import.meta.path, NO_LAUNCH, "the United check against a stand-in page", () => {
  const equipment = {
    Amenities: { WifiPrvdr: "Starlink" },
    TailNumber: "N12345",
    NoseNumber: "3731",
    Model: { Description: "Boeing 737-800" },
  };
  const segment = {
    DepartureAirport: { IATACode: "AUS" },
    ArrivalAirport: { IATACode: "DEN" },
    Equipment: equipment,
  };
  const asked: string[] = [];
  let site: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        asked.push(pathname);
        if (pathname.startsWith("/api/flightstatus/status/")) {
          return Response.json({
            data: { flightLegs: [{ OperationalFlightSegments: [segment] }] },
          });
        }
        return new Response(
          `<html><body><div class="AircraftDetails">Aircraft details<br>Boeing 737-800 | #3731</div>
           <button>Inflight amenities</button><div>Wi-Fi: Internet by Starlink</div>
           <script>fetch("/api/flightstatus/status/4680").catch(() => {})</script></body></html>`,
          { headers: { "content-type": "text/html" } }
        );
      },
    });
  });
  afterAll(() => site?.stop(true));

  test("with no site given, the address is united.com's, to the byte", () => {
    expect(UNITED_SITE).toBe("https://www.united.com");
    expect(flightStatusUrl("4680", "2026-01-01", "AUS", "DEN")).toBe(
      "https://www.united.com/en/us/flightstatus/details/4680/2026-01-01/AUS/DEN/UA"
    );
  });

  test("through the real spawn it answers what a direct call answers", async () => {
    const base = `http://127.0.0.1:${site.port}`;
    const direct = await checkStarlinkStatus("4680", "2026-01-01", "AUS", "DEN", base);
    await closeBrowser(undefined);
    holdStandIns();
    const held = holdOpen();
    let spawned: Awaited<ReturnType<typeof checkStarlinkStatusSubprocess>>;
    let helper: Proc | undefined;
    try {
      const run = checkStarlinkStatusSubprocess("4680", "2026-01-01", "AUS", "DEN", base);
      // The helper, while it lives: for the root-only assertions below.
      for (let i = 0; i < 100 && !helper; i++) {
        await Bun.sleep(50);
        helper = descendants().find((p) =>
          p.argv.some((a) => a.endsWith("united-starlink-checker.ts"))
        );
        if (helper && checkingBrowserPlan().state === "dropped" && helper.uid === 0) {
          helper = undefined; // still setpriv, about to become the user
        }
      }
      const helperEnv = helper ? await environNames(helper) : null;
      const helperOpen = helper ? await openFiles(helper) : [];
      spawned = await run;
      await closeBrowser(undefined);
      expect(helper).toBeDefined();
      expect(helperEnv).not.toContain(STAND_IN_KEY);
      expect(helperEnv).not.toContain(STAND_IN_SETTING);
      expect(helperEnv).toContain("SUBPROCESS_MODE");
      expect(helperOpen.length).toBeGreaterThan(2);
      expect(helperOpen.filter((target) => target.startsWith(held.dir))).toEqual([]);
      if (EXPECT_DROP) expectFullyDropped(helper!);
    } finally {
      dropStandIns();
      held.release();
    }
    expect(direct).toEqual({
      hasStarlink: true,
      tailNumber: "N12345",
      shipNumber: "3731",
      aircraftType: "Boeing 737-800",
      wifiProvider: "Starlink",
      providerSource: "status_api",
      flightNumber: "4680",
      date: "2026-01-01",
      origin: "AUS",
      destination: "DEN",
    });
    expect(spawned).toEqual(direct);
    expect(
      asked.filter((p) => p === "/en/us/flightstatus/details/4680/2026-01-01/AUS/DEN/UA")
    ).toHaveLength(2);
  }, 90_000);
});

// ── The alarm: a browser or helper found under another user ─────────────────

/**
 * A setpriv and a wrapper that start what they are handed without switching,
 * as a broken or swapped setpriv would. The plan says "dropped"; every process
 * then runs as this test's own user, which is never the browser user.
 */
function brokenSwitch(): { dir: string; facts: () => HostFacts } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-broken-"));
  const setpriv = path.join(dir, "setpriv");
  const wrapper = path.join(dir, "browser-as-user.sh");
  const home = path.join(dir, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(
    setpriv,
    '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
    { mode: 0o755 }
  );
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec "$CHECKING_BROWSER_BIN" "$@"\n', { mode: 0o755 });
  return {
    dir,
    facts: () => ({
      ...rootInTheImage,
      passwd: passwdWith(BROWSER_USER.uid, BROWSER_USER.gid, home),
      setpriv,
      wrapper,
      binaries: [SHELL as string],
    }),
  };
}

const RUNS_AS_ANOTHER = /^Checking browser: (.+) runs as uid (\d+), not as the browser user/;

browserDescribe(
  import.meta.path,
  NO_OTHER_USER,
  "a browser or helper found under another user",
  () => {
    let broken: ReturnType<typeof brokenSwitch>;
    beforeAll(() => {
      broken = brokenSwitch();
    });
    afterEach(() => useHostFacts(null));
    afterAll(() => fs.rmSync(broken.dir, { recursive: true, force: true }));

    test("a browser: an error line, stopped, the gauge reads refused (not_taken), and no further launch", async () => {
      useHostFacts(broken.facts);
      expect(checkingBrowserPlan().state).toBe("dropped");
      let launched: Promise<Browser> | undefined;
      const said = await errorLines(async () => {
        launched = launchCheckingBrowser(chromium, checkerOptions());
        await launched.catch(() => {});
      });
      expect(await launched!.catch((e) => e)).toMatchObject({
        name: "CheckingBrowserRefused",
        reason: "not_taken",
      });
      const alarm = said.map((m) => m.match(RUNS_AS_ANOTHER)).filter(Boolean);
      expect(alarm.map((m) => [m![1], Number(m![2])])).toEqual([
        ["a browser", process.getuid?.() ?? -1],
      ]);
      expect(checkingBrowserState()).toEqual({ state: "refused", reason: "not_taken" });
      expect(gaugeSent()).toEqual([
        { value: 0, tags: { state: "refused", reason: "not_taken", airline: "all" } },
      ]);
      await Bun.sleep(500);
      expect(browserProcesses().map((p) => p.argv.join(" "))).toEqual([]);

      // Nothing more starts, a browser or a helper.
      const asked: unknown[] = [];
      const counting = {
        launch: async (o?: unknown) => {
          asked.push(o);
          return {} as Browser;
        },
      };
      expect(await launchCheckingBrowser(counting).catch((e) => e)).toMatchObject({
        reason: "not_taken",
      });
      expect(asked).toEqual([]);
      expect(() => asBrowserUser(["true"])).toThrow(CheckingBrowserRefused);
    }, 40_000);

    test("the United check's helper: an error line, killed, and the check refused", async () => {
      useHostFacts(broken.facts);
      expect(checkingBrowserPlan().state).toBe("dropped");
      // A page that keeps the helper busy well past the moment it is looked at.
      const slow = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async () => {
          await Bun.sleep(20_000);
          return new Response("late");
        },
      });
      let check: Promise<unknown> | undefined;
      const started = Date.now();
      try {
        const said = await errorLines(async () => {
          check = checkStarlinkStatusSubprocess(
            "4680",
            "2026-01-01",
            "AUS",
            "DEN",
            `http://127.0.0.1:${slow.port}`
          );
          await check.catch(() => {});
        });
        expect(await check!.catch((e) => e)).toMatchObject({
          name: "CheckingBrowserRefused",
          reason: "not_taken",
        });
        expect(Date.now() - started).toBeLessThan(15_000);
        const alarm = said.map((m) => m.match(RUNS_AS_ANOTHER)).filter(Boolean);
        expect(alarm.map((m) => m![1])).toEqual(["the United check's helper"]);
        expect(checkingBrowserState()).toEqual({ state: "refused", reason: "not_taken" });
        const helpers = descendants().filter((p) =>
          p.argv.some((a) => a.endsWith("united-starlink-checker.ts"))
        );
        expect(helpers).toEqual([]);
      } finally {
        slow.stop(true);
        await closeBrowser(undefined);
      }
    }, 40_000);
  }
);

// ── Only as root with the image's user: the path production takes ───────────

if (!EXPECT_DROP && LINUX && process.getuid?.() === 0) {
  console.warn(
    "SKIPPED the as-root half of tests/checking-browser.test.ts: no `browser` user here. It runs in the built image."
  );
}

describe.skipIf(!EXPECT_DROP)("as root in the image", () => {
  const argsOf = (p: Proc) =>
    p.argv
      .slice(1)
      .map((a) => a.replace(/playwright_chromiumdev_profile-\w+/, "PROFILE"))
      .sort();
  const profileOf = (p: Proc) =>
    p.argv.find((a) => a.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
  const mainProcess = () =>
    browserProcesses().find((p) => p.parent === process.pid && p.argv[0] === SHELL);

  test("the plan here is to drop, and the preflight is why", () => {
    const facts = readHostFacts();
    expect(facts).toMatchObject({ uid: 0, wrapper: WRAPPER, binaries: [SHELL as string] });
    expect(facts.setpriv).toBeTruthy();
    const plan = checkingBrowserPlan();
    expect(plan).toMatchObject({
      state: "dropped",
      binary: SHELL as string,
      home: "/home/browser",
    });
    // The real one, both ways: it passes here, and fails for a binary that is not there.
    expect(facts.preflight(plan as Dropped)).toBe("passed");
    expect(facts.preflight({ ...(plan as Dropped), binary: `${SHELL}-missing` })).toBe(
      "browser_refused"
    );
  }, 40_000);

  test("every browser process is the browser user for good: no other id, group or capability", async () => {
    const browser = await launchCheckingBrowser(chromium, checkerOptions());
    try {
      const page = await browser.newPage();
      await page.goto("data:text/html,<p>x</p>");
      const procs = browserProcesses();
      expect(procs.length).toBeGreaterThan(2);
      for (const p of procs) expectFullyDropped(p);
      expect(checkingBrowserState()).toEqual({ state: "dropped", reason: "none" });
    } finally {
      await closeBrowser(browser);
    }
  }, 40_000);

  test("the same binary and the same arguments as a launch with no wrapper", async () => {
    const wrapped = await launchCheckingBrowser(chromium, checkerOptions());
    let viaWrapper: Proc | undefined;
    try {
      viaWrapper = mainProcess();
    } finally {
      await closeBrowser(wrapped);
    }
    const plain = await chromium.launch({ ...checkerOptions(), env: browserLaunchEnv() });
    let direct: Proc | undefined;
    try {
      direct = mainProcess();
    } finally {
      await closeBrowser(plain);
    }
    expect(viaWrapper?.uid).toBe(BROWSER_USER.uid);
    expect(direct?.uid).toBe(0);
    expect(viaWrapper?.argv[0]).toBe(direct?.argv[0] as string);
    expect(argsOf(viaWrapper!)).toEqual(argsOf(direct!));
    expect(argsOf(viaWrapper!).length).toBeGreaterThan(20);
  }, 60_000);

  test("after a close, no profile folder and no process of that browser is left", async () => {
    const browser = await launchCheckingBrowser(chromium, checkerOptions());
    let profile: string | undefined;
    let started: Proc[] = [];
    try {
      const page = await browser.newPage();
      await page.goto("data:text/html,<p>x</p>");
      profile = profileOf(mainProcess()!);
      expect(fs.statSync(profile!).uid).toBe(BROWSER_USER.uid);
      started = browserProcesses();
      expect(started.length).toBeGreaterThan(2);
    } finally {
      await closeBrowser(browser);
    }
    await Bun.sleep(500);
    expect(fs.existsSync(profile!)).toBe(false);
    // By process id, so one that outlived its parent and was handed to init counts too.
    expect(started.filter(alive).map((p) => p.argv.join(" "))).toEqual([]);
    expect(browserProcesses()).toEqual([]);
  }, 40_000);

  test("the browser user reads what others may read, and writes nothing of ours", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-root-"));
    try {
      fs.chmodSync(dir, 0o755);
      const closed = path.join(dir, "closed");
      const open = path.join(dir, "plane-data.sqlite");
      fs.writeFileSync(closed, "x", { mode: 0o600 });
      fs.writeFileSync(open, "x", { mode: 0o644 });
      const probe = path.join(ROOT, "src", ".checking-browser-probe");
      const as = (...argv: string[]) => Bun.spawnSync(asBrowserUser(argv)).exitCode;
      const id = Bun.spawnSync(asBrowserUser(["id", "-u"]))
        .stdout.toString()
        .trim();
      const readsOpen = as("cat", open);
      const refused = [
        ["reads a file closed to others", as("cat", closed)],
        ["appends to a file of ours", as("sh", "-c", `echo x >> ${open}`)],
        ["removes a file of ours", as("sh", "-c", `rm ${open}`)],
        ["makes a file in our folder", as("sh", "-c", `echo x > ${dir}/new`)],
        ["writes into the code", as("sh", "-c", `echo x > ${probe}`)],
        ["signals this process", as("sh", "-c", `kill -0 ${process.pid}`)],
      ] as const;
      await closeBrowser(undefined);
      try {
        fs.rmSync(probe, { force: true });
      } catch {
        // A read-only code folder refuses the write and this removal alike.
      }
      expect(id).toBe(String(BROWSER_USER.uid));
      expect(readsOpen).toBe(0);
      expect(refused.filter(([, code]) => code === 0).map(([what]) => what)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the browser user can write nothing in the image's own folders", async () => {
    // The code, the modules and the browsers, as the image holds them.
    const found = Bun.spawnSync(
      asBrowserUser(["find", ROOT, "-xdev", "-writable", "-not", "-type", "l", "-print"])
    );
    await closeBrowser(undefined);
    expect(found.stdout.toString().split("\n").filter(Boolean).slice(0, 20)).toEqual([]);
  }, 60_000);

  test("the boot step does not follow a link left where the debug page folder goes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-link-"));
    try {
      const elsewhere = path.join(dir, "elsewhere");
      fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.join(dir, "logs", "raw"));
      const db = path.join(dir, "plane-data.sqlite");
      fs.writeFileSync(db, "x");
      prepareCheckingBrowser({ dbPath: db, logDir: path.join(dir, "logs") });
      expect(fs.statSync(elsewhere).uid).toBe(0);
      expect(fs.lstatSync(path.join(dir, "logs", "raw")).uid).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clearing leftovers removes the browser user's own, as that user, and nothing of root's", async () => {
    const plan = checkingBrowserPlan() as Dropped;
    const tag = `cb-left-${process.pid}`;
    const rootsFile = path.join(os.tmpdir(), `${tag}-root`);
    const rootsFolder = fs.mkdtempSync(path.join(os.tmpdir(), `${tag}-rootdir-`));
    fs.writeFileSync(rootsFile, "x");
    fs.writeFileSync(path.join(rootsFolder, "keep"), "x");
    const as = (script: string) => Bun.spawnSync(asBrowserUser(["sh", "-c", script])).exitCode;
    try {
      // Its own file, its own folder, and links of its own to root's things.
      expect(
        as(
          `cd /tmp && touch ${tag}-f && mkdir ${tag}-d && touch ${tag}-d/x && ` +
            `ln -s ${rootsFolder} ${tag}-d/to-root && ln -s ${rootsFile} ${tag}-l`
        )
      ).toBe(0);
      await closeBrowser(undefined);
      // Root's own folder inside the user's: only root could remove what is in it,
      // so it stays exactly when the removal runs as the user.
      const nested = path.join("/tmp", `${tag}-d`, "roots");
      fs.mkdirSync(nested, { mode: 0o755 });
      fs.writeFileSync(path.join(nested, "keep"), "x");
      readHostFacts().clearLeftovers(plan);
      await closeBrowser(undefined);
      const left = fs.readdirSync("/tmp").filter((n) => n.startsWith(tag));
      expect(left.sort()).toEqual(
        [path.basename(rootsFile), path.basename(rootsFolder), `${tag}-d`].sort()
      );
      expect(fs.readdirSync(path.join("/tmp", `${tag}-d`))).toEqual(["roots"]);
      expect(fs.readdirSync(nested)).toEqual(["keep"]);
      expect(fs.readdirSync(rootsFolder)).toEqual(["keep"]);
    } finally {
      fs.rmSync(path.join("/tmp", `${tag}-d`), { recursive: true, force: true });
      fs.rmSync(rootsFile, { force: true });
      fs.rmSync(rootsFolder, { recursive: true, force: true });
    }
  });

  test("leftovers stay while any process of the browser user runs", async () => {
    const plan = checkingBrowserPlan() as Dropped;
    const mark = path.join("/tmp", `cb-busy-${process.pid}`);
    const busy = Bun.spawn(asBrowserUser(["sh", "-c", `touch ${mark} && exec sleep 30`]), {
      stdio: ["ignore", "ignore", "ignore"],
    });
    try {
      for (let i = 0; i < 100 && !fs.existsSync(mark); i++) await Bun.sleep(20);
      expect(fs.statSync(mark).uid).toBe(BROWSER_USER.uid);
      readHostFacts().clearLeftovers(plan);
      expect(fs.existsSync(mark)).toBe(true);
    } finally {
      busy.kill();
      await busy.exited;
      await closeBrowser(undefined);
      fs.rmSync(mark, { force: true });
    }
  });

  test("the boot step hands the debug page folder to the browser user", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-raw-"));
    try {
      const db = path.join(dir, "plane-data.sqlite");
      fs.writeFileSync(db, "x");
      prepareCheckingBrowser({ dbPath: db, logDir: path.join(dir, "logs") });
      const raw = fs.statSync(path.join(dir, "logs", "raw"));
      expect(raw.uid).toBe(BROWSER_USER.uid);
      expect(fs.statSync(path.join(dir, "logs")).uid).toBe(0);
      expect(fs.statSync(db).uid).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
