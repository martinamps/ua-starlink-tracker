import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { countZombieChildren } from "../src/observability/zombies";
import { BROWSER_USER } from "../src/utils/checking-browser";

// Without an init as PID 1, the server is PID 1 and every orphaned Chromium
// helper from a United check stays a zombie until the container restarts
// (reports: ~1,700 a day, linear kernel-memory growth toward the task limit).
describe("Dockerfile runs the server under an init", () => {
  const lines = readFileSync(join(import.meta.dir, "..", "Dockerfile"), "utf8")
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim());

  test("ENTRYPOINT is tini, after the RUN that installs it", () => {
    const entry = lines.findLastIndex((l) => l.startsWith("ENTRYPOINT"));
    expect(entry).toBeGreaterThan(-1);
    expect(lines[entry]).toMatch(/^ENTRYPOINT \["\/usr\/bin\/tini", "--"\]$/);
    const install = lines.findIndex((l) => /^RUN .*apt-get install[^&]*\btini\b/.test(l));
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(entry);
  });

  test("CMD still starts the server with bun, not through a shell", () => {
    const cmd = lines.findLast((l) => l.startsWith("CMD"));
    expect(cmd).toBe('CMD ["bun", "--smol", "server.ts"]');
  });
});

// A tag is a label upstream can re-point, and a loose one ("slim", "1.4-slim")
// takes whatever Bun is newest on build day: either way two builds of one
// commit could run different runtimes.
describe("Dockerfile's base image is one exact image", () => {
  const from = readFileSync(join(import.meta.dir, "..", "Dockerfile"), "utf8")
    .split("\n")
    .filter((l) => /^FROM\s/.test(l));

  test("a single FROM names an exact Bun version and its digest", () => {
    expect(from).toHaveLength(1);
    expect(from[0]).toMatch(/^FROM oven\/bun:\d+\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/);
  });
});

// A plain install resolves package.json's ranges on build day, so production
// ran package versions no test had run under.
describe("Dockerfile installs what bun.lock holds", () => {
  const lines = readFileSync(join(import.meta.dir, "..", "Dockerfile"), "utf8")
    .split("\n")
    .map((l) => l.trim());
  const installs = lines.flatMap((l, i) => (/^RUN .*\bbun (install|i|add)\b/.test(l) ? [i] : []));

  test("the only install is frozen, after the lockfile is copied", () => {
    expect(installs).toHaveLength(1);
    // The sweep after it is the browser user's (the last describe below).
    expect(lines[installs[0]]).toBe(
      "RUN bun install --frozen-lockfile && find node_modules -perm -0002 ! -type l -exec chmod o-w {} +"
    );
    const copy = lines.findIndex((l) => /^COPY (?:.* )?bun\.lock .*\.\/$/.test(l));
    expect(copy).toBeGreaterThan(-1);
    expect(copy).toBeLessThan(installs[0]);
    expect(lines[copy]).toContain("package.json");
  });

  test("the browser comes from the installed Playwright, not a fresh download of the CLI", () => {
    const browser = lines.findIndex((l) => l === "RUN bunx playwright install chromium");
    expect(browser).toBeGreaterThan(installs[0]);
  });

  test(".dockerignore lets bun.lock into the build", () => {
    const ignored = readFileSync(join(import.meta.dir, "..", ".dockerignore"), "utf8")
      .split("\n")
      .map((l) => l.trim());
    expect(ignored).not.toContain("bun.lock");
    expect(ignored).not.toContain("*.lock");
  });
});

// The browser that reads other sites' pages is started as this user
// (src/utils/checking-browser.ts). The code looks for it by these ids, so a
// Dockerfile that makes it otherwise would quietly leave the browser as root.
describe("Dockerfile makes the user the checking browser runs as", () => {
  const lines = readFileSync(join(import.meta.dir, "..", "Dockerfile"), "utf8")
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim());
  const { name, uid, gid } = BROWSER_USER;

  test("with the ids the code looks for, a home, and no login shell", () => {
    const made = lines.filter((l) => /^RUN .*\buseradd\b/.test(l));
    expect(made).toEqual([
      `RUN groupadd --gid ${gid} ${name} && useradd --uid ${uid} --gid ${gid} --create-home --shell /usr/sbin/nologin ${name}`,
    ]);
  });

  test("before the code is copied in, so none of it is that user's", () => {
    const made = lines.findIndex((l) => /^RUN .*\buseradd\b/.test(l));
    const copied = lines.findIndex((l) => l === "COPY . .");
    expect(made).toBeGreaterThan(-1);
    expect(made).toBeLessThan(copied);
    expect(lines.filter((l) => /^COPY\b.*--chown/.test(l))).toEqual([]);
  });

  test("nothing under /app is left writable by other users, once everything is in place", () => {
    // The packages unpack some files as 0666: closed in the install's own step.
    expect(lines.filter((l) => /^RUN bun install\b/.test(l))).toEqual([
      "RUN bun install --frozen-lockfile && find node_modules -perm -0002 ! -type l -exec chmod o-w {} +",
    ]);
    // And once more for the whole folder, after every line that puts files there.
    const closed = lines.indexOf("RUN find /app -xdev -perm -0002 ! -type l -exec chmod o-w {} +");
    expect(closed).toBeGreaterThan(-1);
    const writers = lines
      .map((l, i) => (/^(?:COPY|ADD|RUN)\b/.test(l) ? i : -1))
      .filter((i) => i > closed);
    expect(writers).toEqual([]);
  });

  test("the server itself still starts as root: no USER line", () => {
    expect(lines.filter((l) => /^USER\b/i.test(l))).toEqual([]);
  });

  test("the wrapper script is in the image and can be run", () => {
    const wrapper = join(import.meta.dir, "..", "scripts", "browser-as-user.sh");
    expect(statSync(wrapper).mode & 0o111).toBe(0o111);
    const ignored = readFileSync(join(import.meta.dir, "..", ".dockerignore"), "utf8")
      .split("\n")
      .map((l) => l.trim());
    expect(ignored.filter((l) => /^\/?scripts\b/.test(l))).toEqual([]);
  });
});

describe("countZombieChildren", () => {
  const fake = (stats: Record<string, string>) => ({
    pids: () => Object.keys(stats),
    stat: (pid: string) => stats[pid] ?? null,
  });

  test("counts only zombies whose parent is the given pid", () => {
    const proc = fake({
      "10": "10 (chrome-headless) Z 1 10 1 0 -1",
      "11": "11 (chrome-headless) S 1 11 1 0 -1",
      "12": "12 (chrome-headless) Z 7 12 7 0 -1",
      "13": "13 (weird ) Z (name) Z 1 13 1 0 -1",
    });
    expect(countZombieChildren(1, proc)).toBe(2);
    expect(countZombieChildren(7, proc)).toBe(1);
    expect(countZombieChildren(99, proc)).toBe(0);
  });

  test("skips vanished and malformed entries", () => {
    const proc = {
      pids: () => ["1", "2"],
      stat: (pid: string) => (pid === "1" ? "garbage" : null),
    };
    expect(countZombieChildren(1, proc)).toBe(0);
  });

  test("reads the real /proc without throwing", () => {
    expect(countZombieChildren()).toBeGreaterThanOrEqual(0);
  });
});
