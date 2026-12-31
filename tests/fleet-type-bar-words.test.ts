/**
 * A /fleet type bar named its planes in United's words on every host: on the
 * Alaska and multi-airline sites a bar said "1 Not checked yet" and "3
 * Starlink (listed, not yet verified)" of planes whose own squares, a little
 * further down, said "No per-aircraft data" (or "No data yet") and "Starlink,
 * listed or by aircraft type, not checked plane by plane". No check of ours
 * reads those airlines' planes, so "not checked yet" promised one. A bar now
 * takes the page's own words, the ones its squares use; United's are
 * unchanged, and the words move no count.
 *
 * A bar whose type holds both a plane never read and one our checks have
 * read but not settled names the first in the page's words too, beside
 * "Checked but not settled": that row is drawn by its own branch.
 *
 * On a copy of the snapshot, with one plane of each kind added so no host's
 * bars can pass by holding none.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { PROVIDER_LABEL, UNSETTLED_LABEL, providerLabels } from "../src/components/fleet/providers";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, req, sectionOf, snapshotInMemory } from "./helpers";

const HOSTS = {
  united: SITES.united.canonicalHost,
  alaska: SITES.alaska.canonicalHost,
  hub: SITES.airline.canonicalHost,
};

const decode = (s: string) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** Each bar's "n words, n words" detail, from its spoken label. */
function barDetails(html: string): string[] {
  const bars = sectionOf(html, "Starlink by aircraft type");
  return [...bars.matchAll(/role="img" aria-label="([^"]*)"/g)].flatMap((m) => {
    const detail = decode(m[1]).match(/ with Starlink \([^)]*\)\. (.*)$/)?.[1];
    return detail ? [detail] : [];
  });
}

/** Each "n words" a type bar names, from its spoken label. */
function barWords(html: string): string[] {
  return barDetails(html).flatMap((d) =>
    d.split(/, (?=\d)/).map((part) => part.replace(/^[\d,]+ /, ""))
  );
}

/** Each square's own Wi-Fi words ("N613AS · No per-aircraft data · ..."). */
function squareWords(html: string): Set<string> {
  return new Set(
    [...html.matchAll(/<a href="#t-[^"]*"[^>]* title="([^"]*)"/g)].map(
      (m) => decode(m[1]).split(" · ")[1]
    )
  );
}

let db: Database;
const pages: Record<keyof typeof HOSTS, string> = { united: "", alaska: "", hub: "" };

beforeAll(async () => {
  db = snapshotInMemory();
  // Never read: a plane of each airline in the "unknown" bucket.
  addFleet(db, "N9TBUA", "unknown", { verifiedAt: null });
  addFleet(db, "N9TBAS", "unknown", {
    airline: "AS",
    aircraftType: "Boeing 737-900",
    verifiedAt: null,
  });
  // Listed for Alaska, never confirmed plane by plane.
  addPlane(db, "N9TLAS", null, { airline: "AS", aircraft: "Boeing 737-900" });
  addFleet(db, "N9TLAS", "unknown", {
    airline: "AS",
    aircraftType: "Boeing 737-900",
    verifiedAt: null,
  });
  // Read once, nothing settled: beside the never-read plane of its airline
  // and type, so the bar's row splits the bucket.
  for (const [tail, airline] of [
    ["N9TRUA", "UA"],
    ["N9TRAS", "AS"],
  ]) {
    addFleet(db, tail, "unknown", { airline, aircraftType: "Boeing 737-900", verifiedAt: null });
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
       VALUES (?, 'test', ?, 0, 'Viasat', 'Boeing 737-900', NULL, NULL, 1, ?)`
    ).run(tail, Math.floor(Date.now() / 1000) - 3600, airline);
  }
  const app = createApp(db);
  for (const [key, host] of Object.entries(HOSTS) as Array<[keyof typeof HOSTS, string]>) {
    const r = await app.dispatch(
      req("/fleet", host, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
    );
    expect(r.status, host).toBe(200);
    pages[key] = await r.text();
  }
});

describe("/fleet: a type bar names its planes as their squares do", () => {
  for (const key of ["alaska", "hub"] as const) {
    test(`${key}: no bar says "Not checked yet" or "not yet verified"`, () => {
      const words = barWords(pages[key]);
      expect(words.length).toBeGreaterThan(0);
      expect(words).not.toContain(PROVIDER_LABEL.unknown);
      expect(words).not.toContain(PROVIDER_LABEL.starlink_listed);
    });

    test(`${key}: every word a bar uses is one its squares use`, () => {
      const squares = squareWords(pages[key]);
      const words = barWords(pages[key]);
      // The added Alaska plane in the bucket, and its row, are both there.
      expect(squares.size).toBeGreaterThan(1);
      expect(words.some((w) => squares.has(w) && /data/i.test(w))).toBe(true);
      for (const w of words) {
        if (w === capital(UNSETTLED_LABEL)) continue;
        expect(squares.has(w), `${key} bar says "${w}"`).toBe(true);
      }
    });
  }

  // Alaska's readings show which aircraft flies, never its Wi-Fi.
  test("alaska: a plane its site named is no plane we checked", () => {
    expect(barWords(pages.alaska)).toContain(providerLabels("type").unknown);
    expect(pages.alaska.toLowerCase()).not.toContain(UNSETTLED_LABEL);
  });

  for (const [key, scope] of [["hub", "mixed"]] as const) {
    test(`${key}: beside "${capital(UNSETTLED_LABEL)}", a never-read plane keeps the page's words`, () => {
      const unknown = providerLabels(scope).unknown;
      expect(unknown).not.toBe(PROVIDER_LABEL.unknown);
      const split = barDetails(pages[key]).filter((d) =>
        new RegExp(`(^|, )\\d+ ${capital(UNSETTLED_LABEL)}(,|$)`).test(d)
      );
      // The seeded type's bar holds both, so its row takes the split branch.
      expect(split.length).toBeGreaterThan(0);
      expect(
        split.some((d) =>
          new RegExp(`(^|, )\\d+ ${unknown}, \\d+ ${capital(UNSETTLED_LABEL)}`).test(d)
        )
      ).toBe(true);
      for (const d of split)
        expect(d, `${key} bar says "${d}"`).not.toContain(PROVIDER_LABEL.unknown);
    });
  }

  test("united: the bars keep United's words", () => {
    const words = barWords(pages.united);
    expect(words).toContain(PROVIDER_LABEL.unknown);
    expect(squareWords(pages.united).has(PROVIDER_LABEL.unknown)).toBe(true);
    const own = new Set([...Object.values(PROVIDER_LABEL), capital(UNSETTLED_LABEL)]);
    for (const w of words) expect(own.has(w), `united bar says "${w}"`).toBe(true);
    expect(sectionOf(pages.united, "Starlink by aircraft type").replace(/<!-- -->/g, "")).toContain(
      `Empty track: no Wi-Fi or ${PROVIDER_LABEL.unknown.toLowerCase()}`
    );
  });
});

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
