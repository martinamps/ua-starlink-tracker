/**
 * United's fleet list at full size: 1,642 aircraft in the fifteen types and
 * Wi-Fi mix the live hangar drew on 6 Dec 2026, an install pipeline with its
 * hangar notes and last 14 days, so a layout test measures the page a phone
 * meets rather than the example database's handful of rows.
 */
import type { Database } from "bun:sqlite";

type Mix = Partial<Record<"Starlink" | "Viasat" | "Panasonic" | "Thales" | "None" | "", number>>;

const TYPES: Array<[type: string, fleet: "express" | "mainline", mix: Mix]> = [
  ["ERJ-175", "express", { Starlink: 252, "": 1 }],
  ["CRJ-550", "express", { Starlink: 105, None: 1 }],
  ["Airbus A321neo", "mainline", { Starlink: 73, Viasat: 8, "": 1 }],
  ["Boeing 737-824", "mainline", { Starlink: 119, Viasat: 19, Thales: 3 }],
  ["Boeing 737-924(ER)", "mainline", { Starlink: 102, Viasat: 43, Thales: 3 }],
  ["Boeing 737 MAX 9", "mainline", { Starlink: 77, Viasat: 115, "": 1 }],
  ["Boeing 737 MAX 8", "mainline", { Starlink: 20, Viasat: 103 }],
  ["Boeing 777-222(ER)", "mainline", { Starlink: 7, Panasonic: 83, "": 6 }],
  ["Boeing 787-9 Dreamliner", "mainline", { Starlink: 3, Panasonic: 95 }],
  ["Boeing 767-322(ER)", "mainline", { Starlink: 1, Panasonic: 52 }],
  ["CRJ-200", "express", { None: 73, "": 17 }],
  ["Airbus A319-131", "mainline", { Panasonic: 63, Viasat: 12, "": 1 }],
  ["Airbus A320-232", "mainline", { Panasonic: 68, "": 3 }],
  ["Boeing 757-224", "mainline", { Panasonic: 52, Viasat: 9 }],
  ["Boeing 737-724", "mainline", { Viasat: 40, "": 9, None: 2 }],
];

const isoDay = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);
const DAY_MS = 86_400_000;

/** Seeds United's fleet into a migrated database; returns the tails without Starlink. */
export function seedFullFleet(db: Database): { unequipped: string[] } {
  const fleetRow = db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, fleet, first_seen_source, first_seen_at,
       last_seen_at, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?, ?, ?, 'test', 1, 1, ?, ?, ?, 'UA')`
  );
  const planeRow = db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, airline)
     VALUES (?, 'StrLnk', '2026-01-01', ?, 'United Airlines', ?, 'Starlink', 'UA')`
  );
  const unequipped: string[] = [];
  let n = 10000;
  db.transaction(() => {
    for (const [type, fleet, mix] of TYPES) {
      for (const [wifi, count] of Object.entries(mix)) {
        for (let i = 0; i < (count ?? 0); i++) {
          const tail = `N${n++}`;
          const starlink = wifi === "Starlink";
          fleetRow.run(
            tail,
            type,
            fleet,
            starlink ? "confirmed" : null,
            wifi || null,
            wifi ? 1_700_000_000 : null
          );
          if (starlink) planeRow.run(type, tail, fleet);
          else unequipped.push(tail);
        }
      }
    }
  })();
  seedPipeline(db, unequipped);
  return { unequipped };
}

function seedPipeline(db: Database, unequipped: string[]): void {
  const now = Math.floor(Date.now() / 1000);
  const progress = db.query(
    `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
       verification_needed, sheet_updated, fetched_at)
     VALUES ('UA', ?, 'Totals', ?, ?, ?, ?, '12/06/2026 09:00', ?)`
  );
  progress.run("express", 459, 357, 4, 2, now);
  progress.run("mainline_nb", 980, 395, 12, 5, now);
  progress.run("mainline_wb", 203, 11, 3, 1, now);
  const inPipe = unequipped.slice(0, 12);
  const pipeTail = db.query(
    `INSERT INTO fleet_progress_tails (airline, segment, type_code, tail, state, mod_location,
       sheet_updated, fetched_at)
     VALUES ('UA', 'mainline_nb', '73M', ?, ?, 'MLB', '12/06/2026 09:00', ?)`
  );
  inPipe.forEach((tail, i) => {
    pipeTail.run(
      tail,
      i % 3 === 0 ? "scheduled" : i % 3 === 1 ? "in_mod" : "verification_needed",
      now
    );
  });
  const event = db.query(
    `INSERT INTO pipeline_events (airline, tail, type_code, segment, event, mod_location, observed_at)
     VALUES ('UA', ?, '73M', 'mainline_nb', ?, 'MLB', ?)`
  );
  inPipe.slice(0, 10).forEach((tail, i) => {
    event.run(tail, i % 2 ? "entered_mod" : "to_verification", now - (i + 1) * 86_400);
  });
  // The fleet sheet's hangar notes: the list that ran 2,306 px on an iPhone SE.
  const note = db.query(
    `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure,
       holds_until, read_at, induction)
     VALUES ('UA', ?, ?, ?, ?, 0, ?, ?, 0)`
  );
  const stations = ["MLB", "GYR", "IAB", "MIA", "SAL"];
  unequipped.slice(12, 38).forEach((tail, i) => {
    note.run(
      tail,
      stations[i % stations.length],
      isoDay((i % 20) * DAY_MS),
      isoDay(-(10 + i) * DAY_MS),
      isoDay(-(60 + i) * DAY_MS),
      now
    );
  });
}
