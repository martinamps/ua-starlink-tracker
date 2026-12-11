/**
 * The pages' words on "verified", held to what the code does.
 *
 * "Verified" is one tier rule (sql/equipped.ts equippedTier): a settled
 * reading of ours names Starlink on the tail. A read that has not settled
 * leaves a counted tail "listed, not yet verified". Each sentence here once
 * said more than that: one sighting verifies, any check of ours wins, we
 * confirm each aircraft, a listed tail in the install log with no mark, and a
 * forum list "checked continuously" that no job reads.
 *
 * Reads go through applyUnitedObservation, the path the verifier and discovery
 * both write by. No test here opens united.com or any other host.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { AIRLINES, verifierReadsWifi } from "../src/airlines/registry";
import { PROVIDER_LABEL } from "../src/components/fleet/providers";
import {
  NO_LONGER_READ,
  UA_RECONCILE_SENTENCE,
  UA_REPORTED_CASES,
  UA_VERIFIED_SENTENCE,
  cadenceWords,
  methodologySources,
  reportedCasesReadme,
} from "../src/components/methodology-page";
import {
  LISTED_DATE_NOTE,
  listedNotYetVerified,
  listedNote,
} from "../src/components/newly-equipped-page";
import { countStarlinkPlanes, getFleetStats, getRecentInstalls } from "../src/database/database";
import { equippedTier, isEquipped, tailEvidence } from "../src/database/sql/equipped";
import { ALASKA_TRACKER_INTERVAL_MS } from "../src/scripts/alaska-tracker";
import { applyUnitedObservation, classifyCheckResult } from "../src/scripts/united-verdict";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  makeFreshDb,
  makeSyntheticDb,
  openSnapshot,
  readableText,
  req,
  utc,
} from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const ROOT = join(import.meta.dir, "..");
const DAY = 24 * 3600;
const T0 = utc("2026-11-01T00:00:00Z");

afterEach(() => setSystemTime());
afterAll(() => setSystemTime());

const text = async (db: Database, path: string, host = UA_HOST) => {
  const res = await createApp(db).dispatch(req(path, host));
  expect(res.status).toBe(200);
  return readableText(await res.text())
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
};

/** One reading of united.com for the tail, a day after the last one. */
let clock = T0;
function read(db: Database, tail: string, provider: string) {
  clock += DAY;
  setSystemTime(new Date(clock * 1000));
  return applyUnitedObservation(
    db,
    classifyCheckResult(
      {
        hasStarlink: provider === "Starlink",
        wifiProvider: provider,
        tailNumber: tail,
        shipNumber: null,
        aircraftType: "737-900",
        flightNumber: "UA100",
        date: "2026-11-01",
        origin: "SFO",
        destination: "EWR",
      },
      tail,
      new Map()
    ),
    { flightNumber: "UA100", aircraftType: "737-900" }
  );
}

/** A sheet listing our checks have settled nothing on, on the roster as unknown. */
function listedTail(db: Database, tail: string): void {
  addPlane(db, tail, null);
  addFleet(db, tail, "unknown", { verifiedAt: null });
}

/** The tier the one rule gives the tail, read from its stored rows. */
function tierOf(db: Database, tail: string) {
  const listing = db
    .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ?")
    .get(tail) as { verified_wifi: string | null } | null;
  const fleet = db
    .query("SELECT verified_wifi FROM united_fleet WHERE tail_number = ?")
    .get(tail) as { verified_wifi: string | null } | null;
  return equippedTier({
    listedVerified: listing?.verified_wifi === "Starlink",
    fleetWifi: fleet?.verified_wifi,
  });
}

describe("United's methodology: when an aircraft is verified", () => {
  const TAIL = "N777ZZ";
  const fresh = () => {
    clock = T0;
    const db = makeFreshDb();
    listedTail(db, TAIL);
    return db;
  };

  test("one Starlink read does not verify, and the page says so", async () => {
    const db = fresh();
    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("listed");
    expect(UA_VERIFIED_SENTENCE).toContain("One Starlink read is not enough");
    expect(UA_VERIFIED_SENTENCE).not.toMatch(/We saw Starlink listed/);
    expect(await text(db, `/fleet/${TAIL}`)).toContain("Yes, not yet verified");
  });

  test("two Starlink reads verify a tail with no other reads: 'at least two'", async () => {
    const db = fresh();
    read(db, TAIL, "Starlink");
    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("verified");
    expect(UA_VERIFIED_SENTENCE).toContain("it takes at least two");
    expect(await text(db, `/fleet/${TAIL}`)).not.toContain("not yet verified");
  });

  test("after reads of another system two are not enough: 'and more'", () => {
    const db = fresh();
    read(db, TAIL, "Viasat");
    read(db, TAIL, "Viasat");
    read(db, TAIL, "Starlink");
    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("listed");
    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("verified");
    expect(UA_VERIFIED_SENTENCE).toContain(
      "and more where earlier checks read another Wi-Fi system"
    );
  });

  test("the page prints the sentence", async () => {
    const page = await text(openSnapshot(), "/methodology");
    expect(page).toContain(UA_VERIFIED_SENTENCE);
    expect(page).toContain(UA_RECONCILE_SENTENCE);
  });
});

describe("United's methodology: whose word wins", () => {
  const TAIL = "N778ZZ";

  test("one contrary read leaves a listing counted; a settled reading takes it out", () => {
    clock = T0;
    const db = makeFreshDb();
    listedTail(db, TAIL);
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    read(db, TAIL, "Viasat");
    expect(countStarlinkPlanes(db, "UA")).toBe(1);

    db.query(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat' WHERE tail_number = ?"
    ).run(TAIL);
    expect(countStarlinkPlanes(db, "UA")).toBe(0);

    // So "our own checks win" is too wide, and "a settled reading" is the rule.
    expect(UA_RECONCILE_SENTENCE).toMatch(/A settled reading of ours wins/);
    expect(UA_RECONCILE_SENTENCE).not.toMatch(/Our own checks win/);
  });

  test("the one definition agrees: settled out, unsettled in", () => {
    const listed = { verified_wifi: null };
    const settled = tailEvidence({ listed, fleet: { starlink_status: "negative" } });
    const unsettled = tailEvidence({ listed, fleet: { starlink_status: "unknown" } });
    expect(isEquipped(settled)).toBe(false);
    expect(isEquipped(unsettled)).toBe(true);
  });
});

describe("the cases of a reported aircraft: the words fit the evidence", () => {
  // Each kind of evidence, and the words its case must carry. Swapping two
  // cases' words, or dropping "settled" from the counted one, fails here.
  const WORDS: Record<string, RegExp> = {
    listed: /no settled reading against it .*not settled/,
    settled_negative: /settled reading of another Wi-Fi system, or of none/,
    in_mod: /note says the aircraft is still being fitted/,
    shop_exit: /flight data shows it leaving a Starlink installation line on a ferry flight/,
  };

  test.each(UA_REPORTED_CASES.map((c) => [tailEvidence(c.evidence), c] as const))(
    "%s",
    (kind, c) => {
      expect(WORDS[kind]).toBeDefined();
      expect(c.when).toMatch(WORDS[kind]);
    }
  );

  test("a tail read once is the counted case, so that case may not say 'no reading'", () => {
    clock = T0;
    const db = makeFreshDb();
    listedTail(db, "N779ZZ");
    read(db, "N779ZZ", "Starlink");
    expect(countStarlinkPlanes(db, "UA")).toBe(1);
    expect(tierOf(db, "N779ZZ")).toBe("listed");
    const countedCase = UA_REPORTED_CASES.filter((c) => isEquipped(tailEvidence(c.evidence)));
    expect(countedCase.length).toBeGreaterThan(0);
    for (const c of countedCase) expect(c.when).not.toMatch(/hold no reading/);
  });

  test("the README carries the same cases, built from the same rule, and the same rule for verified", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain(reportedCasesReadme());
    const rule = UA_VERIFIED_SENTENCE.match(/One Starlink read is not enough: [^.]+\./)?.[0];
    expect(rule).toBeDefined();
    expect(readme.toLowerCase()).toContain((rule as string).toLowerCase());
  });
});

describe("United's home page: how the tracker works", () => {
  test("with a counted aircraft our checks have not settled, the answer does not say we confirm each", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N12345", "Starlink");
    addFleet(db, "N12345", "confirmed", { verifiedWifi: "Starlink" });
    listedTail(db, "N777ZZ");
    const stats = getFleetStats(db, "UA");
    expect(stats.express.unverified + stats.mainline.unverified).toBeGreaterThan(0);

    const page = await text(db, "/");
    const answer = page.slice(page.indexOf("How does this tracker work?")).slice(0, 500);
    expect(answer).toContain("not yet verified");
    expect(answer).not.toMatch(/confirm each aircraft/);
  });
});

describe("United's home page: its own table carries the mark the answer speaks of", () => {
  const MARK = PROVIDER_LABEL.starlink_listed;
  /** Each row of the home table, by tail, as its own HTML. */
  const rows = async (db: Database, host: string) => {
    const res = await createApp(db).dispatch(req("/", host));
    expect(res.status).toBe(200);
    const html = readableText(await res.text());
    const table = html.slice(0, html.indexOf('id="list-empty"'));
    return new Map(
      table
        .split("js-aircraft-row")
        .slice(1)
        .map((row) => [row.match(/data-tail="([^"]+)"/)?.[1]?.toUpperCase() ?? "", row] as const)
    );
  };

  function seeded(): Database {
    const db = makeSyntheticDb();
    addPlane(db, "N12345", "Starlink");
    addFleet(db, "N12345", "confirmed", { verifiedWifi: "Starlink" });
    // Counted on its listing alone.
    listedTail(db, "N777ZZ");
    // The listing's verdict cleared while the roster's reading stands: verified.
    addPlane(db, "N778ZZ", null);
    addFleet(db, "N778ZZ", "confirmed", { verifiedWifi: "Starlink" });
    // A roster status of confirmed with no reading that names Starlink: listed.
    addPlane(db, "N779ZZ", null);
    addFleet(db, "N779ZZ", "confirmed", { verifiedWifi: null });
    return db;
  }

  test("each row the tier rule calls listed is marked as on /fleet; verified rows are not", async () => {
    const db = seeded();
    const table = await rows(db, UA_HOST);
    expect([...table.keys()].sort()).toEqual(["N12345", "N777ZZ", "N778ZZ", "N779ZZ"]);
    for (const [tail, row] of table) {
      const listed = tierOf(db, tail) === "listed";
      expect(`${tail} ${row.includes(MARK)}`).toBe(`${tail} ${listed}`);
    }
    expect(tierOf(db, "N777ZZ")).toBe("listed");
    expect(tierOf(db, "N778ZZ")).toBe("verified");
    expect(tierOf(db, "N779ZZ")).toBe("listed");
  });

  test("the answer says 'marked' only while the page's own listed rows are", async () => {
    const db = seeded();
    const page = await text(db, "/");
    const answer = page.slice(page.indexOf("How does this tracker work?")).slice(0, 500);
    expect(answer).toMatch(/is marked "not yet verified"/);
    const table = await rows(db, UA_HOST);
    const unmarked = [...table].filter(
      ([tail, row]) => tierOf(db, tail) === "listed" && !row.includes("not yet verified")
    );
    expect(unmarked.map(([tail]) => tail)).toEqual([]);
  });

  test("on the snapshot the table marks exactly the rows the rule calls listed", async () => {
    const db = openSnapshot();
    for (const [tail, row] of await rows(db, UA_HOST)) {
      expect(`${tail} ${row.includes(MARK)}`).toBe(`${tail} ${tierOf(db, tail) === "listed"}`);
    }
  });

  test("an airline whose check reads no Wi-Fi has no such mark on its home table", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N555AS", null, { airline: "AS", aircraft: "Boeing 737 MAX 9" });
    const table = await rows(db, AS_HOST);
    expect(table.has("N555AS")).toBe(true);
    for (const row of table.values()) expect(row).not.toContain("not yet verified");
  });
});

describe("/newly-equipped: the 'listed, not yet verified' mark", () => {
  const MARK = PROVIDER_LABEL.starlink_listed;
  const rowOf = (page: string, tail: string, next?: string) => {
    const from = page.indexOf(` ${tail} `);
    expect(from).toBeGreaterThan(-1);
    const to = next ? page.indexOf(` ${next} `, from + 1) : -1;
    return page.slice(from, to > from ? to : from + 700);
  };

  function seeded(): Database {
    const db = makeSyntheticDb();
    addPlane(db, "N12345", "Starlink");
    addFleet(db, "N12345", "confirmed", { verifiedWifi: "Starlink" });
    db.query(
      "UPDATE starlink_planes SET DateFound = '2026-01-02' WHERE TailNumber = 'N12345'"
    ).run();
    listedTail(db, "N777ZZ");
    return db;
  }

  test("a tail counted on its listing alone carries /fleet's mark; a verified one does not", async () => {
    const db = seeded();
    expect(countStarlinkPlanes(db, "UA")).toBe(2);
    const page = await text(db, "/newly-equipped");
    const listed = rowOf(page, "N777ZZ");
    expect(listed).toContain(MARK);
    expect(listed).toContain(listedNote("united.com"));
    expect(rowOf(page, "N12345", "N777ZZ")).not.toContain(MARK);
    expect(page).toContain(LISTED_DATE_NOTE);
    // The same words as /fleet's square for the same tail.
    expect(await text(db, "/fleet")).toContain(MARK);
  });

  test("the mark is the tier rule's, row by row", () => {
    const db = seeded();
    // A listing whose verdict the sweep cleared while the roster's reading stands.
    addPlane(db, "N778ZZ", null);
    addFleet(db, "N778ZZ", "confirmed", { verifiedWifi: "Starlink" });
    const rows = getRecentInstalls(db, "UA", 50);
    expect(rows.length).toBe(3);
    for (const r of rows) {
      expect(r.tier).toBe(tierOf(db, r.TailNumber));
      expect(listedNotYetVerified(r)).toBe(r.tier === "listed");
    }
    expect(rows.find((r) => r.TailNumber === "N778ZZ")?.tier).toBe("verified");
  });

  test("the hub's page, read through the per-airline cap, carries the same marks", async () => {
    const db = seeded();
    addPlane(db, "N778ZZ", null);
    addFleet(db, "N778ZZ", "confirmed", { verifiedWifi: "Starlink" });
    // The hub's own query branch: every row still has the rule's tier.
    const capped = getRecentInstalls(db, undefined, 250, 50);
    expect(capped.map((r) => r.TailNumber).sort()).toEqual(["N12345", "N777ZZ", "N778ZZ"]);
    for (const r of capped)
      expect(`${r.TailNumber} ${r.tier}`).toBe(`${r.TailNumber} ${tierOf(db, r.TailNumber)}`);

    const page = await text(db, "/newly-equipped", HUB_HOST);
    expect(rowOf(page, "N777ZZ", "N778ZZ")).toContain(MARK);
    expect(rowOf(page, "N777ZZ", "N778ZZ")).toContain(listedNote("united.com"));
    expect(rowOf(page, "N12345", "N777ZZ")).not.toContain(MARK);
    expect(rowOf(page, "N778ZZ")).not.toContain(MARK);
    expect(page.split(MARK).length - 1).toBe(capped.filter(listedNotYetVerified).length);
    expect(page).toContain(LISTED_DATE_NOTE);
  });

  test("on the snapshot every row's tier is the rule's, and no verified row is marked", async () => {
    const db = openSnapshot();
    const rows = getRecentInstalls(db, "UA", 250);
    for (const r of rows) expect(r.tier).toBe(tierOf(db, r.TailNumber));
    const page = await text(db, "/newly-equipped");
    const marks = page.split(MARK).length - 1;
    expect(marks).toBe(rows.filter(listedNotYetVerified).length);
  });

  test("an airline whose check reads no Wi-Fi never says 'not yet'", async () => {
    expect(verifierReadsWifi(AIRLINES.AS)).toBe(false);
    const db = makeSyntheticDb();
    addPlane(db, "N555AS", null, { airline: "AS", aircraft: "Boeing 737 MAX 9" });
    const rows = getRecentInstalls(db, "AS", 50);
    expect(rows.map((r) => r.tier)).toEqual(["listed"]);
    expect(rows.some(listedNotYetVerified)).toBe(false);
    for (const host of [AS_HOST, HUB_HOST]) {
      const res = await createApp(db).dispatch(req("/newly-equipped", host));
      if (res.status !== 200) continue;
      expect(readableText(await res.text())).not.toContain("not yet verified");
    }
  });
});

describe("Alaska's methodology: each cadence is a job's own", () => {
  const sources = methodologySources("AS");

  test("no source claims to be checked continuously", async () => {
    const page = await text(openSnapshot(), "/methodology", AS_HOST);
    expect(page).not.toContain("checked continuously");
    for (const s of sources) expect(page).toContain(`${s.name} · ${s.cadence}`);
  });

  test("a source read by one job states that job's interval", () => {
    const timed = sources.filter((s) => s.everyMs !== undefined);
    expect(timed.length).toBeGreaterThan(0);
    for (const s of timed) {
      expect(cadenceWords(s.everyMs as number)).not.toBeNull();
      expect(s.cadence).toBe(cadenceWords(s.everyMs as number) as string);
    }
    expect(timed.map((s) => s.everyMs)).toContain(ALASKA_TRACKER_INTERVAL_MS);
  });

  test("the forum list is said to be no longer read while nothing writes it", () => {
    // Nothing under src writes a row from Alaska's forum list: its gid appears
    // only as a type. A writer added later fails here, and the words change.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(join(ROOT, "src"));
    const writers = files.filter(
      (f) =>
        !f.endsWith(join("src", "types.ts")) && readFileSync(f, "utf8").includes("flyertalk_as")
    );
    expect(writers).toEqual([]);

    const forum = sources.find((s) => /community/i.test(s.name));
    expect(forum).toBeDefined();
    expect(forum?.cadence).toBe(NO_LONGER_READ);
    expect(forum?.everyMs).toBeUndefined();
    expect(forum?.detail).toContain("no longer read");
  });
});
