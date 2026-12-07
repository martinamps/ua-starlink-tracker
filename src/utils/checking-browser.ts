/**
 * The one place a browser is launched for a site we read, and the one place
 * that decides which user it runs as and what environment it is given.
 *
 * The image runs the server as root, and a browser reads pages other people
 * write. So where the process is root and the image's `browser` user exists,
 * the browser is started as that user through scripts/browser-as-user.sh, and
 * the United check's helper process the same way. Where that user exists and
 * the switch to it cannot be made, no browser and no helper is started at all:
 * never as root. Everywhere else (a laptop, CI) it starts as the current user,
 * as before. In every case it is handed a short list of environment names
 * instead of the server's whole environment.
 *
 * Nothing here changes what a site is sent: the launch options, the binary
 * and its arguments pass through untouched (tests/checking-browser.test.ts).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser, LaunchOptions } from "playwright";
import { info, error as logError, warn } from "./logger";

/** The Dockerfile makes this user; tests/dockerfile-init.test.ts keeps the two in step. */
export const BROWSER_USER = { name: "browser", uid: 10001, gid: 10001 } as const;

const WRAPPER_PATH = path.resolve(import.meta.dir, "../../scripts/browser-as-user.sh");

/**
 * setpriv's flags for becoming the browser user for good: no supplementary
 * groups, no capability to inherit or regain, and no setuid program can raise
 * it again. Bun 1.3.13 ignores `uid`/`gid` on spawn without an error, so the
 * drop is a command, never a spawn option. The wrapper script repeats these.
 */
export function dropFlags(uid: number, gid: number): string[] {
  return [
    `--reuid=${uid}`,
    `--regid=${gid}`,
    "--clear-groups",
    "--no-new-privs",
    "--inh-caps=-all",
    "--bounding-set=-all",
  ];
}

// ── The environment a browser or the checker is given ───────────────────────

/** Refused whatever list it is on, so a later edit cannot let a credential through. */
const SECRET_NAME = /KEY|SECRET|TOKEN|WEBHOOK|PASSWORD/i;

// What a browser reads from its environment that a site could tell apart: the
// time zone, the locale, and a proxy if the host sets one (Chromium reads these
// names itself, in either case; dropping one would change the address a site sees).
const PROXY_NAMES = [
  "http_proxy",
  "https_proxy",
  "ftp_proxy",
  "all_proxy",
  "auto_proxy",
  "no_proxy",
  "socks_server",
  "socks_version",
];
const BROWSER_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TZ",
  "LANG",
  "LANGUAGE",
  ...PROXY_NAMES,
  ...PROXY_NAMES.map((n) => n.toUpperCase()),
]);

// The checker reads these itself, on top of what its browser needs. The DD_
// names are the tracer's settings, none of them a credential.
const CHECKER_ENV_NAMES = new Set([
  ...BROWSER_ENV_NAMES,
  "PLAYWRIGHT_BROWSERS_PATH",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
  "LOG_DIR",
  "NODE_ENV",
  "DD_ENV",
  "DD_SERVICE",
  "DD_VERSION",
  "DD_TRACE_ENABLED",
  "DD_TRACE_AGENT_HOSTNAME",
  "DD_TRACE_AGENT_PORT",
  "DD_AGENT_HOST",
  "DD_DOGSTATSD_PORT",
  "DD_GIT_COMMIT_SHA",
  "DD_GIT_REPOSITORY_URL",
  "DD_RUNTIME_METRICS_ENABLED",
]);

type Env = Record<string, string | undefined>;

function pick(source: Env, names: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || SECRET_NAME.test(name)) continue;
    if (names.has(name) || /^LC_[A-Z]+$/.test(name)) out[name] = value;
  }
  return out;
}

/**
 * As the browser user, the home is its own, temporary files go to /tmp, and
 * Bun's cache of compiled code is its own too, never one it shares with root.
 */
function asBrowserUserEnv(env: Record<string, string>, plan: DropPlan): Record<string, string> {
  if (plan.state !== "dropped") return env;
  const { TMPDIR: _rootsOwn, BUN_RUNTIME_TRANSPILER_CACHE_PATH: _rootsToo, ...rest } = env;
  return { ...rest, HOME: plan.home };
}

export function browserLaunchEnv(
  source: Env = process.env,
  plan: DropPlan = checkingBrowserPlan()
): Record<string, string> {
  const env = asBrowserUserEnv(pick(source, BROWSER_ENV_NAMES), plan);
  if (plan.state !== "dropped") return env;
  // For the wrapper alone; it unsets them before it starts the browser.
  return {
    ...env,
    CHECKING_BROWSER_BIN: plan.binary,
    CHECKING_BROWSER_SETPRIV: plan.setpriv,
    CHECKING_BROWSER_UID: String(plan.uid),
    CHECKING_BROWSER_GID: String(plan.gid),
  };
}

export function checkerChildEnv(
  source: Env = process.env,
  plan: DropPlan = checkingBrowserPlan()
): Record<string, string> {
  return { ...asBrowserUserEnv(pick(source, CHECKER_ENV_NAMES), plan), SUBPROCESS_MODE: "1" };
}

// ── Whether this process can start the browser as its own user ──────────────

const DROP_REASONS = [
  // No browser user to switch to: launches run as the current user.
  "not_linux",
  "not_root",
  "no_user",
  // The image's user is there and the switch cannot be made: nothing launches.
  // As root on Linux an unreadable user list is one of these: whether the user
  // is there cannot be told, so nothing launches rather than as root.
  "no_user_list",
  "no_setpriv",
  "no_wrapper",
  "no_binary",
  "preflight_failed",
  // The plan was to drop, and a started process was found under another user.
  "not_taken",
] as const;
export type DropReason = (typeof DROP_REASONS)[number];
export const DROP_REASON_WORDS: readonly string[] = DROP_REASONS;

export interface Dropped {
  state: "dropped";
  uid: number;
  gid: number;
  home: string;
  /** The headless shell itself: what Playwright starts when no path is given. */
  binary: string;
  wrapper: string;
  setpriv: string;
}
export type DropPlan =
  | Dropped
  | { state: "same_user"; reason: DropReason }
  | { state: "refused"; reason: DropReason };

/** What a launch or a helper spawn throws while the plan is refused. */
export class CheckingBrowserRefused extends Error {
  constructor(readonly reason: DropReason) {
    super(
      `Checking browser refused (${reason}): the image's browser user is there and the switch to it failed, so nothing is started as the server's own user`
    );
    this.name = "CheckingBrowserRefused";
  }
}

/** Where the start-up check stopped, for the log: the gauge says preflight_failed. */
export type PreflightOutcome = "passed" | "no_temp_folder" | "browser_refused" | "helper_refused";

export interface HostFacts {
  platform: string;
  uid: number | null;
  /** /etc/passwd, or null where it could not be read (out of descriptors, say). */
  passwd: string | null;
  setpriv: string | null;
  /** The wrapper script, where it can be run. */
  wrapper: string | null;
  /** The headless shell this Playwright starts, where it is installed (one, or none). */
  binaries: string[];
  /** Tries, once, what the plan would have every launch and every check do. */
  preflight(candidate: Dropped): PreflightOutcome;
  /** Removes, as the browser user, what it left at the top of the temp folders. */
  clearLeftovers(candidate: Dropped): void;
  pause(ms: number): void;
}

/**
 * The build this Playwright starts, from its own list. With it the wrapper can
 * only ever exec the binary a plain launch would; a folder left by another
 * Playwright version is not taken for it.
 */
function headlessShellRevision(): string | null {
  try {
    const pkg = Bun.resolveSync("playwright-core/package.json", import.meta.dir);
    const list = JSON.parse(fs.readFileSync(path.join(path.dirname(pkg), "browsers.json"), "utf8"));
    const entry = (list.browsers as { name: string; revision: string }[]).find(
      (b) => b.name === "chromium-headless-shell"
    );
    return entry?.revision ?? null;
  } catch {
    return null;
  }
}

/**
 * By folder name, never chromium.executablePath(): that names the full Chrome,
 * and `headless: true` runs the headless shell, so a wrapper pointed there
 * would swap the binary a site meets.
 */
function headlessShells(browsersPath: string | undefined, revision: string | null): string[] {
  if (!browsersPath) return [];
  try {
    return fs
      .readdirSync(browsersPath)
      .filter((d) =>
        revision
          ? d === `chromium_headless_shell-${revision}`
          : d.startsWith("chromium_headless_shell-")
      )
      .flatMap((build) =>
        // chrome-headless-shell-linux64, or -linux-arm64 on that machine.
        fs
          .readdirSync(path.join(browsersPath, build))
          .filter((d) => d.startsWith("chrome-headless-shell-"))
          .map((d) => path.join(browsersPath, build, d, "chrome-headless-shell"))
      )
      .filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

const CHECKER_SCRIPT = path.resolve(import.meta.dir, "../scripts/united-starlink-checker.ts");
const PREFLIGHT_TIMEOUT_MS = 10_000;
const LEFTOVERS_TIMEOUT_MS = 20_000;

/**
 * Two things as the browser user, each as the real launch does it, so a host
 * that would fail every launch or every check is found here, before any
 * launch. Neither starts a browser or opens a page.
 *
 * No pipes: Bun 1.3.13 closes a child's pipe descriptors twice.
 */
function preflight(candidate: Dropped): PreflightOutcome {
  const asUser = [candidate.setpriv, ...dropFlags(candidate.uid, candidate.gid), "--"];
  const ran = (argv: string[], env: Record<string, string>) =>
    spawnSync(argv[0], argv.slice(1), { stdio: "ignore", timeout: PREFLIGHT_TIMEOUT_MS, env })
      .status === 0;

  // The browser: the wrapper hands it a profile folder Playwright made as root,
  // in the same temp folder, so one the browser user has filled fails here too.
  let profile: string | undefined;
  try {
    try {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), "checking-browser-preflight-"));
    } catch {
      return "no_temp_folder";
    }
    fs.lchownSync(profile, candidate.uid, candidate.gid);
    const browserEnv = asBrowserUserEnv(pick(process.env, BROWSER_ENV_NAMES), candidate);
    const browserCan = ran(
      [...asUser, "/bin/sh", "-c", 'test -x "$1" && test -w "$2"', "sh", candidate.binary, profile],
      browserEnv
    );
    if (!browserCan) return "browser_refused";
  } catch {
    return "browser_refused";
  } finally {
    if (profile) fs.rmSync(profile, { recursive: true, force: true });
  }

  // The United check's helper: it must load its own code and modules.
  const load = `await import(${JSON.stringify(CHECKER_SCRIPT)}); process.exit(0);`;
  return ran([...asUser, "bun", "-e", load], checkerChildEnv(process.env, candidate))
    ? "passed"
    : "helper_refused";
}

/** Whether any process runs as `uid`, in this container, whoever started it. */
function anyProcessOf(uid: number): boolean {
  try {
    return fs.readdirSync("/proc").some((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try {
        const m = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/^Uid:\s+(\d+)\s+(\d+)/m);
        return m !== null && (Number(m[1]) === uid || Number(m[2]) === uid);
      } catch {
        return false;
      }
    });
  } catch {
    return true;
  }
}

/**
 * The browser user's own files and folders at the top of the temp folders,
 * removed as that user: it can remove nothing it could not remove itself, and
 * no link it left can lead a removal elsewhere. Only while no process of that
 * user runs, so no live browser's profile goes (one started by another
 * process, a script run by hand, included) and nothing races the removal.
 */
function clearLeftovers(candidate: Dropped): void {
  if (anyProcessOf(candidate.uid)) {
    warn("Checking browser: the browser user's leftovers are kept, a process of it still runs");
    return;
  }
  const folders = [...new Set([os.tmpdir(), "/tmp", "/var/tmp"])].filter((d) => fs.existsSync(d));
  if (folders.length === 0) return;
  const find = [...folders, "-xdev", "-mindepth", "1", "-maxdepth", "1"];
  const own = ["-user", String(candidate.uid), "-exec", "rm", "-rf", "--", "{}", "+"];
  spawnSync(
    candidate.setpriv,
    [...dropFlags(candidate.uid, candidate.gid), "--", "find", ...find, ...own],
    { stdio: "ignore", timeout: LEFTOVERS_TIMEOUT_MS, env: { PATH: "/usr/bin:/bin" } }
  );
}

function readUserList(): string | null {
  try {
    return fs.readFileSync("/etc/passwd", "utf8");
  } catch {
    return null;
  }
}

export function readHostFacts(browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH): HostFacts {
  let wrapper: string | null = null;
  try {
    fs.accessSync(WRAPPER_PATH, fs.constants.X_OK);
    wrapper = WRAPPER_PATH;
  } catch {}
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? null,
    passwd: readUserList(),
    setpriv: Bun.which("setpriv"),
    wrapper,
    binaries: headlessShells(browsersPath, headlessShellRevision()),
    preflight,
    clearLeftovers,
    pause: (ms) => Bun.sleepSync(ms),
  };
}

function homeOfBrowserUser(passwd: string | null): string | null {
  for (const line of passwd?.split("\n") ?? []) {
    const [name, , uid, gid, , home] = line.split(":");
    if (name !== BROWSER_USER.name) continue;
    return Number(uid) === BROWSER_USER.uid && Number(gid) === BROWSER_USER.gid && home
      ? home
      : null;
  }
  return null;
}

type Identity = Pick<HostFacts, "platform" | "uid" | "passwd">;

/**
 * Why there is no browser user to switch to here, or null where there is one
 * or, as root on Linux, where the user list could not be read: a moment out of
 * file descriptors is no proof the user is gone, so it is never taken for one.
 */
function noUserReason(facts: Identity): DropReason | null {
  if (facts.platform !== "linux") return "not_linux";
  if (facts.uid !== 0) return "not_root";
  if (facts.passwd === null) return null;
  return homeOfBrowserUser(facts.passwd) ? null : "no_user";
}

/** How often the start-up check runs before the plan is refused, and the pause between. */
export const PREFLIGHT_TRIES = 2;
const PREFLIGHT_RETRY_PAUSE_MS = 1000;

export function planDrop(facts: HostFacts = readHostFacts()): DropPlan {
  const noUser = noUserReason(facts);
  if (noUser) return { state: "same_user", reason: noUser };
  // From here the image's user is there, so the drop is meant. A missing piece
  // or a failed check starts nothing: never the browser as root instead.
  const refuse = (reason: DropReason): DropPlan => ({ state: "refused", reason });
  if (facts.passwd === null) return refuse("no_user_list");
  const home = homeOfBrowserUser(facts.passwd) as string;
  if (!facts.setpriv) return refuse("no_setpriv");
  if (!facts.wrapper) return refuse("no_wrapper");
  // Not installed, or one machine type's folder beside another's: not ours to guess.
  if (facts.binaries.length !== 1) return refuse("no_binary");
  const candidate: Dropped = {
    state: "dropped",
    uid: BROWSER_USER.uid,
    gid: BROWSER_USER.gid,
    home,
    binary: facts.binaries[0],
    wrapper: facts.wrapper,
    setpriv: facts.setpriv,
  };
  for (let attempt = 1; ; attempt++) {
    const outcome = facts.preflight(candidate);
    if (outcome === "passed") return candidate;
    warn(
      `Checking browser: start-up check failed (${outcome}), try ${attempt} of ${PREFLIGHT_TRIES}`
    );
    if (attempt >= PREFLIGHT_TRIES) return refuse("preflight_failed");
    // The browser user can fill the temp folder's file slots and leave them
    // for the next boot of the same container; what it left is not needed.
    if (outcome === "no_temp_folder") facts.clearLeftovers(candidate);
    facts.pause(PREFLIGHT_RETRY_PAUSE_MS);
  }
}

/** A refused plan is worked out again on the first use after this long. */
export const REFUSED_RECHECK_MS = 10 * 60_000;

let readFacts: () => HostFacts = readHostFacts;
let plan: DropPlan | undefined;
let refusedAt = 0;
// Set once a started browser or helper is found under another user: from then
// on nothing more is started by this process.
let foundUnderAnotherUser = false;

/** Tests only: work the plan out from these facts, from a clean slate. */
export function useHostFacts(facts: (() => HostFacts) | null): void {
  readFacts = facts ?? readHostFacts;
  plan = undefined;
  refusedAt = 0;
  foundUnderAnotherUser = false;
}

export function checkingBrowserPlan(now = Date.now()): DropPlan {
  if (foundUnderAnotherUser) return { state: "refused", reason: "not_taken" };
  const before = plan;
  const wasRefused = before?.state === "refused";
  if (wasRefused && now - refusedAt >= REFUSED_RECHECK_MS) plan = undefined;
  if (!plan) {
    let facts: HostFacts | undefined;
    try {
      facts = readFacts();
      plan = planDrop(facts);
    } catch (err) {
      logError("Checking browser: could not work out the plan", err);
      const identity = facts ?? hostIdentity();
      const noUser = noUserReason(identity);
      plan = noUser
        ? { state: "same_user", reason: noUser }
        : {
            state: "refused",
            reason: identity.passwd === null ? "no_user_list" : "preflight_failed",
          };
    }
    // The browser user was meant when this process refused, and nothing that
    // a recheck reads can show it gone for good: stay refused, never as root.
    if (wasRefused && plan.state === "same_user") {
      warn(
        `Checking browser: the recheck found no browser user (${plan.reason}); a plan refused in this process stays refused`
      );
      plan = before as DropPlan;
    }
    if (plan.state === "refused") {
      refusedAt = now;
      // Said in every process, a hand-run script included (only the server has
      // the boot line and the gauge), and again at every recheck.
      logError(
        `Checking browser: refused (${plan.reason}); the browser user is there and the switch to it failed, so no browser or United check helper starts until it works`
      );
    } else if (wasRefused && plan.state === "dropped") {
      info(`Checking browser: the switch works again; dropped to user ${BROWSER_USER.name}`);
    }
  }
  return plan;
}

/** The three facts that say whether a browser user is meant, read directly. */
function hostIdentity(): Identity {
  return { platform: process.platform, uid: process.getuid?.() ?? null, passwd: readUserList() };
}

/**
 * For the jobs that check United: no check can run, so none is picked or
 * counted against the day's budget while this holds.
 */
export function checkingBrowserRefused(): boolean {
  return checkingBrowserPlan().state === "refused";
}

// ── Whether the drop took ───────────────────────────────────────────────────

/** For the gauge: the plan, which turns to refused (not_taken) once a process is seen under another user. */
export function checkingBrowserState(): { state: DropPlan["state"]; reason: DropReason | "none" } {
  const p = checkingBrowserPlan();
  return p.state === "dropped" ? { state: "dropped", reason: "none" } : p;
}

/**
 * The effective user of a started process when it is not the browser user,
 * from /proc's status and cmdline (readable for any process; environ and exe
 * are not, even by root). Null while setpriv is still the program: it has not
 * switched yet, and says nothing about what it will start.
 */
export function otherUserOf(status: string, cmdline: string): number | null {
  const m = status.match(/^Uid:\s+\d+\s+(\d+)/m);
  if (!m || Number(m[1]) === BROWSER_USER.uid) return null;
  if (path.basename(cmdline.split("\0")[0]) === "setpriv") return null;
  return Number(m[1]);
}

/** True when the process runs under another user; from then on nothing more is started. */
function noteProcess(what: string, pid: number | string): boolean {
  let uid: number | null;
  try {
    uid = otherUserOf(
      fs.readFileSync(`/proc/${pid}/status`, "utf8"),
      fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")
    );
  } catch {
    return false;
  }
  if (uid === null) return false;
  if (foundUnderAnotherUser) return true;
  foundUnderAnotherUser = true;
  logError(
    `Checking browser: ${what} runs as uid ${uid}, not as the browser user; it is stopped and no more browsers start (not_taken)`
  );
  return true;
}

/**
 * The checker's process, once setpriv has had time to become it. True when it
 * runs under another user: the caller kills it.
 */
export function noteCheckerProcess(pid: number | undefined, p: DropPlan): boolean {
  if (pid === undefined || p.state !== "dropped") return false;
  return noteProcess("the United check's helper", pid);
}

function noteBrowsersStartedHere(binary: string): boolean {
  let found = false;
  try {
    for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
      let stat: string;
      let argv0: string;
      try {
        stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        argv0 = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0];
      } catch {
        continue;
      }
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (parent === process.pid && argv0 === binary && noteProcess("a browser", pid)) found = true;
    }
  } catch {}
  return found;
}

// ── The launch ──────────────────────────────────────────────────────────────

interface Launcher {
  launch(options?: LaunchOptions): Promise<Browser>;
}

/**
 * Every launch for a site we read goes through here. The caller's options are
 * passed on as they are; only the environment and, when dropping, the path
 * Playwright execs (the wrapper, which execs the same headless shell) are set.
 * While the plan is refused it throws CheckingBrowserRefused and starts nothing.
 */
export async function launchCheckingBrowser(
  launcher: Launcher,
  options: LaunchOptions = {}
): Promise<Browser> {
  const p = checkingBrowserPlan();
  if (p.state === "refused") throw new CheckingBrowserRefused(p.reason);
  const env = browserLaunchEnv(process.env, p);
  if (p.state !== "dropped") return launcher.launch({ ...options, env });
  const browser = await launcher.launch({ ...options, env, executablePath: p.wrapper });
  if (noteBrowsersStartedHere(p.binary)) {
    await browser.close().catch(() => {});
    throw new CheckingBrowserRefused("not_taken");
  }
  return browser;
}

/**
 * The command line that runs `argv` as the browser user, or `argv` itself
 * where there is no such user. Throws CheckingBrowserRefused while refused.
 */
export function asBrowserUser(argv: string[], p: DropPlan = checkingBrowserPlan()): string[] {
  if (p.state === "refused") throw new CheckingBrowserRefused(p.reason);
  if (p.state !== "dropped") return argv;
  return [p.setpriv, ...dropFlags(p.uid, p.gid), "--", ...argv];
}

// ── Boot ────────────────────────────────────────────────────────────────────

const OTHERS_WRITE = 0o002;

/**
 * The browser user falls under "other" for every file of ours. Where a path
 * is writable by others the write bit is cleared; read bits are left alone
 * (something else on the host may read the data folder as a user of its own).
 */
function closeToOtherWriters(target: string, user: { uid: number; gid: number }): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return;
  }
  const groupWrites = stat.gid === user.gid && (stat.mode & 0o020) !== 0;
  if (stat.uid === user.uid || groupWrites) {
    warn(`Checking browser: ${target} is the browser user's to write, by its ids; left as it is`);
    return;
  }
  if (!(stat.mode & OTHERS_WRITE)) return;
  try {
    fs.chmodSync(target, stat.mode & 0o7777 & ~OTHERS_WRITE);
    info(`Checking browser: closed ${target} to writing by other users`);
  } catch (err) {
    warn(`Checking browser: could not close ${target} to writing by other users`, err);
  }
}

/**
 * Once, at server boot, after the database is open (so its -wal and -shm
 * exist): says which state the process is in and, where the browser user is
 * meant (dropping, or refused until a recheck passes), makes the files right
 * for it. The checker saves a page it could not read under
 * LOG_DIR/raw, so that one folder is the browser user's; the database, its
 * side files, its folder, the log folder and any other folder the server
 * writes (`alsoClosed`) must not be writable by it.
 */
export function prepareCheckingBrowser(
  paths: { dbPath: string; logDir: string; alsoClosed?: string[] },
  p: DropPlan = checkingBrowserPlan()
): DropPlan {
  if (p.state === "same_user") {
    info(`Checking browser: runs as the server's own user (${p.reason})`);
    return p;
  }
  const user = p.state === "dropped" ? p : BROWSER_USER;
  const rawDir = path.join(paths.logDir, "raw");
  try {
    fs.mkdirSync(rawDir, { recursive: true });
    // Never through a link: the folder is the browser user's from the first
    // boot on, and this runs as root at every later one.
    if (fs.lstatSync(rawDir).isDirectory()) fs.lchownSync(rawDir, user.uid, user.gid);
    else warn(`Checking browser: ${rawDir} is not a folder; left as it is`);
  } catch (err) {
    warn("Checking browser: could not hand the debug page folder to the browser user", err);
  }
  for (const target of [
    path.dirname(paths.dbPath),
    paths.dbPath,
    `${paths.dbPath}-wal`,
    `${paths.dbPath}-shm`,
    paths.logDir,
    path.join(paths.logDir, "app.log"),
    ...(paths.alsoClosed ?? []),
  ]) {
    closeToOtherWriters(target, user);
  }
  // checkingBrowserPlan has said so already, as an error.
  if (p.state === "refused") return p;
  info(
    `Checking browser: dropped to user ${BROWSER_USER.name} (uid ${p.uid}), environment cut to a short list`
  );
  return p;
}
