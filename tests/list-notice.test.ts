/**
 * The notice that no plane has joined United's list for over a week
 * (list-notice.ts), on a moved clock and with Slack recorded.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getListQuietSince } from "../src/database/count-date";
import { setMeta } from "../src/database/database";
import { recordSourceSuccess } from "../src/database/source-health";
import { metrics } from "../src/observability/metrics";
import { checkListGrowth } from "../src/scripts/list-notice";
import { addPlane, makeFreshDb, openFileDb } from "./helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-27T14:00:00.000Z");
const at = (iso: string) => Date.parse(iso);

const webhook = process.env.SLACK_WEBHOOK_URL;
beforeEach(() => {
  setSystemTime(new Date(START));
  process.env.SLACK_WEBHOOK_URL = "https://hooks.slack.invalid/test";
});
afterEach(() => {
  setSystemTime();
  if (webhook === undefined) Reflect.deleteProperty(process.env, "SLACK_WEBHOOK_URL");
  else process.env.SLACK_WEBHOOK_URL = webhook;
});

let tails = 0;
/** A plane listed on the day the clock reads. */
function joins(db: Database, airline = "UA"): void {
  const tail = `N${200 + tails++}SY`;
  addPlane(db, tail, "Starlink", { airline });
  db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(
    new Date().toISOString().slice(0, 10),
    tail
  );
}

/** Each notice with the moment it went out; Slack takes it while `up`. */
function slack() {
  const box = {
    up: true,
    sent: [] as { at: number; text: string }[],
    notify: async (text: string) => {
      box.sent.push({ at: Date.now(), text });
      return box.up;
    },
  };
  return box;
}

/** Check every hour up to `end`; `each` runs before every check. */
async function run(
  db: () => Database,
  box: ReturnType<typeof slack>,
  end: number,
  each: () => void = () => {}
): Promise<void> {
  for (let now = Date.now() + HOUR; now <= end; now += HOUR) {
    setSystemTime(new Date(now));
    each();
    await checkListGrowth(db(), box.notify);
  }
}

describe("a list that stands still", () => {
  test("is told once in a month, though the server restarts every day", async () => {
    const path = join(tmpdir(), `list-notice-${process.pid}.sqlite`);
    let db = openFileDb(path);
    try {
      joins(db);
      const box = slack();
      let checks = 0;
      await run(
        () => db,
        box,
        START + 30 * DAY,
        () => {
          if (++checks % 24 === 0) {
            db.close();
            db = openFileDb(path);
          }
        }
      );
      expect(box.sent.length).toBe(1);
      // The first check of the day on which the pages begin to say so.
      expect(box.sent[0].at).toBe(at("2027-01-04T00:00:00.000Z"));
      expect(box.sent[0].text).toContain("since 2026-12-27, 8 days ago");

      // Planes join again: one all-clear, then nothing while they keep coming.
      joins(db);
      await run(() => db, box, Date.now() + 6 * DAY);
      expect(box.sent.length).toBe(2);
      expect(box.sent[1].text).toContain("New planes again");
      expect(box.sent[1].text).toContain("since 2026-12-27, 30 days ago");

      // And stop again: a new silence, a new notice.
      await run(() => db, box, Date.now() + 20 * DAY);
      expect(box.sent.length).toBe(3);
      expect(box.sent[2].text).toContain("since 2027-01-26, 8 days ago");
    } finally {
      db.close();
      for (const side of ["", "-wal", "-shm"]) rmSync(`${path}${side}`, { force: true });
    }
  });

  test("a list read for the last time a week after it grew is told once, and stays open", async () => {
    const db = makeFreshDb();
    joins(db);
    setMeta(db, "lastUpdated", new Date(START).toISOString(), "UA");
    const box = slack();
    // Every read up to the 3rd succeeds, and none after it.
    await run(
      () => db,
      box,
      at("2027-01-06T14:00:00.000Z"),
      () => {
        if (Date.now() < at("2027-01-03T10:00:00.000Z"))
          recordSourceSuccess(db, "sheet_scrape", "UA", Date.now());
      }
    );
    expect(getListQuietSince(db, "UA")).toBe("2026-12-27");
    expect(box.sent.map((m) => m.text.includes("since 2026-12-27, 8 days ago"))).toEqual([true]);
    db.close();
  });

  test("a list nobody can read waits the same week: its source had a notice of its own", async () => {
    const db = makeFreshDb();
    joins(db);
    setMeta(db, "lastUpdated", new Date(START).toISOString(), "UA");
    recordSourceSuccess(db, "sheet_scrape", "UA", START);
    const box = slack();
    await run(() => db, box, at("2027-01-03T23:00:00.000Z"));
    expect(getListQuietSince(db, "UA")).toBe("2026-12-27");
    expect(box.sent).toEqual([]);
    await run(() => db, box, at("2027-01-04T02:00:00.000Z"));
    expect(box.sent.length).toBe(1);
    expect(box.sent[0].text).toContain("since 2026-12-27, 8 days ago");
    db.close();
  });

  test("a notice Slack did not take is sent again until it does", async () => {
    const db = makeFreshDb();
    joins(db);
    const box = slack();
    box.up = false;
    await run(() => db, box, at("2027-01-04T02:00:00.000Z"));
    expect(box.sent.length).toBe(3);
    box.up = true;
    await run(() => db, box, START + 20 * DAY);
    expect(box.sent.length).toBe(4);
    db.close();
  });
});

describe("no notice", () => {
  test("while planes keep joining, a week apart at most", async () => {
    const db = makeFreshDb();
    joins(db);
    const box = slack();
    let joined = Date.now();
    await run(
      () => db,
      box,
      START + 60 * DAY,
      () => {
        if (Date.now() - joined < 7 * DAY) return;
        joined = Date.now();
        joins(db);
      }
    );
    expect(box.sent).toEqual([]);
    db.close();
  });

  test("for the other airlines, nor any gauge", async () => {
    const db = makeFreshDb();
    for (const airline of ["AS", "HA", "QR", "AF"]) joins(db, airline);
    const box = slack();
    const gauge = spyOn(metrics, "gauge");
    try {
      await run(() => db, box, START + 30 * DAY);
      expect(getListQuietSince(db, "UA")).toBeNull();
      expect(box.sent).toEqual([]);
      const tags = gauge.mock.calls.map(([, , t]) => `${t?.source} ${t?.airline}`);
      expect([...new Set(tags)]).toEqual(["list_growth united"]);
    } finally {
      gauge.mockRestore();
      db.close();
    }
  });

  test("without a webhook, and none is owed once planes join", async () => {
    Reflect.deleteProperty(process.env, "SLACK_WEBHOOK_URL");
    const db = makeFreshDb();
    joins(db);
    const box = slack();
    await run(() => db, box, START + 10 * DAY);
    joins(db);
    await run(() => db, box, START + 12 * DAY);
    expect(box.sent).toEqual([]);
    db.close();
  });
});
