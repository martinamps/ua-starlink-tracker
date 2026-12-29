import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBrowser } from "./helpers";

const repo = join(import.meta.dir, "..");

function commitStep(): string {
  const workflow = Bun.YAML.parse(
    readFileSync(join(repo, ".github", "workflows", "og-images.yml"), "utf8")
  ) as { jobs: { generate: { steps: { name?: string; run?: string }[] } } };
  const run = workflow.jobs.generate.steps.find((s) => s.name === "Commit if changed")?.run;
  if (!run) throw new Error("og-images.yml has no commit step");
  return run;
}

// Advance main just before the workflow pushes, as a concurrent merge would.
const gitWrapper = `#!/bin/bash
set -e
if [ "$1" = push ]; then
  n=$(cat "$TEST_DIR/attempts" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$TEST_DIR/attempts"
  [ "$TEST_REJECT" != 1 ] || exit 1
  if [ "$n" -le "$TEST_RACES" ]; then
    "$REAL_GIT" -C "$TEST_DIR/other" pull --quiet --rebase "$TEST_DIR/remote.git" main
    echo "change $n" > "$TEST_DIR/other/$TEST_FILE"
    "$REAL_GIT" -C "$TEST_DIR/other" add .
    "$REAL_GIT" -C "$TEST_DIR/other" commit --quiet -m "concurrent $n"
    "$REAL_GIT" -C "$TEST_DIR/other" push --quiet "$TEST_DIR/remote.git" main
  fi
fi
exec "$REAL_GIT" "$@"
`;

const scenario = `set -e
export REAL_GIT="$(command -v git)"
git init --quiet --bare --initial-branch=main remote.git
mkdir other
git -C other init --quiet --initial-branch=main
mkdir other/static
echo old > other/static/social-image.webp
echo card > other/static/share-card-ua.png
git -C other add .
git -C other commit --quiet -m initial
git -C other push --quiet "$TEST_DIR/remote.git" main
git clone --quiet --branch main remote.git job
echo new > job/static/social-image.webp

set +e
(cd job && PATH="$TEST_DIR/bin:$PATH" bash -e "$TEST_DIR/step.sh") > output 2>&1
echo $? > status
set -e

git --git-dir=remote.git show main:static/social-image.webp > image
git --git-dir=remote.git show "main:$TEST_FILE" > concurrent 2>/dev/null || true
git --git-dir=remote.git log -1 --format=%s main > subject`;

async function run(races: number, concurrentFile = "other.txt", reject = false) {
  const dir = mkdtempSync(join(tmpdir(), "og-push-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "step.sh"), commitStep());
    writeFileSync(join(dir, "bin", "git"), gitWrapper);
    chmodSync(join(dir, "bin", "git"), 0o755);
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith("GIT_")) env[k] = v;
    }
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      TEST_DIR: dir,
      TEST_RACES: String(races),
      TEST_FILE: concurrentFile,
      TEST_REJECT: reject ? "1" : "0",
    });
    const r = spawnSync("bash", ["-c", scenario], { cwd: dir, env, encoding: "utf8" });
    await closeBrowser(undefined);
    expect(r.status, r.stderr).toBe(0);
    const read = (name: string) => readFileSync(join(dir, name), "utf8").trim();
    return {
      status: Number(read("status")),
      output: read("output"),
      image: read("image"),
      concurrent: read("concurrent"),
      subject: read("subject"),
      attempts: Number(read("attempts")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("OG image workflow push", () => {
  test("keeps the new images and the commits that landed while they were generated", async () => {
    const r = await run(2);
    expect(r.status, r.output).toBe(0);
    expect(r.image).toBe("new");
    expect(r.concurrent).toBe("change 2");
    expect(r.subject).toBe("chore: refresh OG images [skip ci]");
  });

  test("fails after repeated rejections without losing the newer commits", async () => {
    const r = await run(10);
    expect(r.status).not.toBe(0);
    expect(r.attempts).toBe(3);
    expect(r.image).toBe("old");
    expect(r.concurrent).toBe("change 3");
  });

  test("stops at once when the push fails and main has not moved", async () => {
    const r = await run(0, "other.txt", true);
    expect(r.status).not.toBe(0);
    expect(r.attempts).toBe(1);
    expect(r.image).toBe("old");
  });

  test("does not overwrite an image that main changed meanwhile", async () => {
    const r = await run(1, "static/social-image.webp");
    expect(r.status).not.toBe(0);
    expect(r.image).toBe("change 1");
  });
});
