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
import { FOUND_DATE_NOTE, listedNotYetVerified } from "../src/components/newly-equipped-page";
import { utcDay } from "../src/database/chart-bounds";
import {
  computeWifiConsensus,
  countStarlinkPlanes,
  getDailyInstalls,
  getFleetStats,
  getRecentInstalls,
  reconcileTypeDeterministicFleets,
  replaceFleetProgress,
} from "../src/database/database";
import {
  type TailEvidenceInput,
  equippedTier,
  isEquipped,
  tailEvidence,
} from "../src/database/sql/equipped";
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
    expect(await text(db, `/fleet/${TAIL}`)).toContain("probably has Starlink.");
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

  test("the exception: three Starlink reads over three days hold a listed aircraft, and no fewer", () => {
    // Reads at the given days from the first; the verdict a moment after the last.
    const verdictAfter = (starlinkDays: number[], listed: boolean, otherDays: number[]) => {
      const db = makeFreshDb();
      listedTail(db, TAIL);
      const readOn = (day: number, provider: string) => {
        clock = T0 + (day - 1) * DAY;
        read(db, TAIL, provider);
      };
      for (const day of starlinkDays) readOn(day, "Starlink");
      if (!listed) db.query("DELETE FROM starlink_planes WHERE TailNumber = ?").run(TAIL);
      for (const day of otherDays) readOn(day, "Viasat");
      const { verdict } = computeWifiConsensus(db, TAIL, { airline: "UA", now: clock });
      db.close();
      return verdict;
    };
    const daily = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

    expect(verdictAfter([0, 1, 3], true, daily(4, 40))).toBe("Starlink");
    // Two reads, or three inside two days, hold nothing.
    expect(verdictAfter([0, 3], true, daily(4, 40))).toBe("Viasat");
    expect(verdictAfter([0, 1, 2], true, daily(4, 40))).toBe("Viasat");

    // Unlisted: out at ten other reads and 30 days without Starlink, not at
    // nine, and not at 29 days.
    expect(verdictAfter([0, 1, 3], false, daily(24, 10))).toBe("Viasat");
    expect(verdictAfter([0, 1, 3], false, daily(25, 9))).toBe("Starlink");
    expect(verdictAfter([0, 1, 3], false, daily(23, 10))).toBe("Starlink");
    expect(UA_RECONCILE_SENTENCE).toContain(
      "read Starlink at least three times, over three days or more, stays in while the spreadsheet lists it"
    );
    expect(UA_RECONCILE_SENTENCE).toContain(
      "comes out after at least ten reads of another system, the newest of them 30 days or more after its last Starlink read"
    );
  });

  test("the ferry flights are named beside the exception: they too outrank a settled reading", () => {
    const ferry = UA_REPORTED_CASES.find((c) => c.evidence.shopExit);
    expect(ferry?.evidence.fleet?.starlink_status).toBe("negative");
    expect(isEquipped(tailEvidence(ferry?.evidence as TailEvidenceInput))).toBe(true);
    expect(UA_RECONCILE_SENTENCE).toContain("Apart from the ferry flights above, there is one");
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
    listed: /listed it for at least a day, and nothing below speaks against it/,
    settled_negative:
      /check, made after the spreadsheet listed it, read another Wi-Fi system, or none/,
    new: /listed it for less than a day/,
    workbook: /progress sheet has it in the shop, or waiting to be verified/,
    many_at_once: /listed unusually many aircraft within a day/,
    in_mod: /note says the aircraft is still being fitted/,
    shop_exit: /flight data shows it leaving a Starlink installation line on a ferry flight/,
  };

  test.each(UA_REPORTED_CASES.map((c) => [c.hold ?? tailEvidence(c.evidence), c] as const))(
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
    expect(answer).toContain('marked "Probably"');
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
    expect(answer).toMatch(/is marked "Probably"/);
    const table = await rows(db, UA_HOST);
    const unmarked = [...table].filter(
      ([tail, row]) => tierOf(db, tail) === "listed" && !row.includes("Probably")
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
    expect(listed).toContain(
      "The community fleet sheet has listed this aircraft with Starlink since January 1, 2026. We haven't verified it on united.com yet."
    );
    expect(rowOf(page, "N12345", "N777ZZ")).not.toContain(MARK);
    expect(page).toContain(FOUND_DATE_NOTE);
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
    expect(rowOf(page, "N777ZZ", "N778ZZ")).toContain(
      "The community fleet sheet has listed this aircraft with Starlink since January 1, 2026. We haven't verified it on united.com yet."
    );
    expect(rowOf(page, "N12345", "N777ZZ")).not.toContain(MARK);
    expect(rowOf(page, "N778ZZ")).not.toContain(MARK);
    expect(page.split(MARK).length - 1).toBe(capped.filter(listedNotYetVerified).length);
    expect(page).toContain(FOUND_DATE_NOTE);
  });

  test("the search description names the same date as the page: the day a plane joined our list", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N777ZZ", "Starlink");
    // The page's own sentence, so that neither can change alone.
    const date = /^Dates are (the day each) aircraft (joined our list)[,.]/.exec(FOUND_DATE_NOTE);
    expect(date).not.toBeNull();
    for (const host of [UA_HOST, HUB_HOST]) {
      const res = await createApp(db).dispatch(req("/newly-equipped", host));
      const page = await res.text();
      const said = /<meta name="description" content="([^"]*)"/.exec(page)?.[1] ?? "";
      expect(said).toContain(`tail, type and ${date?.[1]} ${date?.[2]}.`);
      expect(said).not.toContain("first seen");
      expect(page).toContain(FOUND_DATE_NOTE);
    }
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

describe("/install-rate: the months say which aircraft they leave out", () => {
  test("a list's first import and a type count are in no month, a later listing is", async () => {
    const db = makeSyntheticDb();
    const add = (tail: string, gid: string, found: string | null) => {
      addPlane(db, tail, null, { airline: "AS" });
      db.query("UPDATE starlink_planes SET sheet_gid = ?, DateFound = ? WHERE TailNumber = ?").run(
        gid,
        found,
        tail
      );
    };
    add("N801AK", "flyertalk_as", "2026-05-18");
    add("N802AK", "flyertalk_as", "2026-05-18");
    add("N803AK", "flyertalk_as", "2026-09-20");
    add("N601QX", "type_deterministic", null);
    expect(countStarlinkPlanes(db, "AS")).toBe(4);
    expect(getDailyInstalls(db, "AS")).toEqual([{ day: "2026-09-20", installs: 1 }]);
    const page = await text(db, "/install-rate", AS_HOST);
    expect(page).toContain("An aircraft counts in the month it joined our list.");
    expect(page).toContain("the ones we count by aircraft type");
    expect(page).toContain("the ones that came with a list's first import");
  });
});

describe("Alaska's methodology: each cadence is a job's own", () => {
  const sources = methodologySources("AS");

  test("no source claims to be checked continuously", async () => {
    const page = await text(openSnapshot(), "/methodology", AS_HOST);
    expect(page).not.toContain("checked continuously");
    for (const s of sources) expect(page).toContain(`${s.name} · ${s.cadence}`);
  });

  test("alaskaair.com is read once a week for each aircraft, not at the job's tick", () => {
    const site = sources.find((s) => s.name === "Alaskaair.com");
    expect(site?.cadence).toBe("each listed aircraft about once a week");
    const code = readFileSync(join(ROOT, "src", "database", "database.ts"), "utf8");
    expect(code).toMatch(/ALASKA_VERIFY_THRESHOLD_HOURS = 168;/);
  });

  test("an E175 counts by its type up to the tracker's own count, and the page says the rest wait", async () => {
    const db = makeSyntheticDb();
    const add = (tail: string) =>
      addFleet(db, tail, "unknown", {
        airline: "AS",
        aircraftType: "Embraer E175LR",
        verifiedAt: null,
      });
    const line = { segment: "express", in_mod: 0, verification_needed: 0 };
    const chart = { ...line, type_code: "E175", total: 2, starlink_complete: 2 };
    replaceFleetProgress(db, "AS", [{ ...chart, sheet_updated: utcDay(Date.now()) }], {
      wholeAirline: true,
    });
    const counted = () => {
      reconcileTypeDeterministicFleets(db);
      return countStarlinkPlanes(db, "AS");
    };
    add("N601QX");
    add("N602QX");
    expect(counted()).toBe(2);
    add("N603QX");
    expect(counted()).toBe(2);
    const page = await text(db, "/methodology", AS_HOST);
    expect(page).toContain("An E175 counts by its type");
    expect(page).toContain("the new ones wait until it counts them too");
    expect(page).not.toContain("Every E175 on our fleet list counts");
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
