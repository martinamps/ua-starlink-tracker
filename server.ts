// Tracer must be imported FIRST before any other imports
import "./src/observability/tracer";
import "dotenv/config";

import { checkNewPlanes, startFlightUpdater } from "./src/api/flight-updater";
import { closeFR24Transport } from "./src/api/fr24-browser-transport";
import { admitBtsTails } from "./src/database/bts-tails";
import {
  archivePastDepartures,
  expirePassengerDedupeKeys,
  keepSideFiles,
  keepSortsInMemory,
  metaJobStamps,
  migrate,
  openDatabase,
  pruneCrashRows,
  prunePassengerReports,
  recordFirstFlights,
  refreshSheetOwnedFleetMeta,
  warmAircraftTypePages,
} from "./src/database/database";
import { emptyWriteAheadLog } from "./src/database/erased-bytes";
import { reconcileFitLineListings } from "./src/database/fit-line-listing";
import { clearOldReportsFromLog } from "./src/database/old-reports";
import { createReaderFactory } from "./src/database/reader";
import { eraseReportFlights } from "./src/database/report-flights";
import { admitSightedTails, retireStaleSightedTails } from "./src/database/sighted-tails";
import { startSourceHealthJob } from "./src/database/source-health";
import { pruneSpeedSamples } from "./src/database/speed-samples";
import { startAdsbSweepJob } from "./src/scripts/adsb-sweep";
import { startAlaskaFieldReportJob } from "./src/scripts/alaska-field-report";
import { startAlaskaTrackerJob } from "./src/scripts/alaska-tracker";
import { startAlaskaVerifier } from "./src/scripts/alaska-verifier";
import { startAnswerRecordJobs } from "./src/scripts/answer-record";
import { appJobs } from "./src/scripts/app-jobs";
import { startBtsSyncJob } from "./src/scripts/bts-sync";
import {
  loadStoredCloudflareRanges,
  startCloudflareRangesJob,
} from "./src/scripts/cloudflare-ranges";
import { startFreshnessEmitter } from "./src/scripts/data-freshness";
import { startFaaRegistryJob } from "./src/scripts/faa-registry";
import { startFleetDiscovery } from "./src/scripts/fleet-discovery";
import { startFleetProgressJob } from "./src/scripts/fleet-progress";
import { startFleetProgressTailsJob } from "./src/scripts/fleet-progress-tails";
import { startFleetSync } from "./src/scripts/fleet-sync";
import { ensureIndexNowKey, indexNowOn } from "./src/scripts/indexnow";
import { startListNoticeJob } from "./src/scripts/list-notice";
import { startOddsCalibrationJob } from "./src/scripts/odds-calibration";
import { startQatarScheduleIngester } from "./src/scripts/qatar-schedule-ingester";
import { startRouteBacktestJob } from "./src/scripts/route-backtest";
import { startSecAnchorsJob } from "./src/scripts/sec-anchors";
import { runSheetScrape } from "./src/scripts/sheet-scrape";
import { startSheetWatch } from "./src/scripts/sheet-watch";
import { startGeofeedJob } from "./src/scripts/starlink-geofeed";
import { startStarlinkVerifier } from "./src/scripts/starlink-verifier";
import { syncShipNumbers } from "./src/scripts/sync-ship-numbers";
import { createApp } from "./src/server/app";
import { createLifecycle, createShutdown } from "./src/server/lifecycle";
import { passengerVerifyEnabled } from "./src/server/passenger-detect";
import {
  DEDUPE_KEY_SWEEP_INTERVAL_SEC,
  DEDUPE_WINDOW_SEC,
  MAX_REPORT_ROWS,
  REPORT_FLIGHT_WINDOW_SEC,
} from "./src/server/passenger-report-fields";
import { SERVE_OPTIONS, sizedBodies } from "./src/server/request-body";
import { MAX_SPEED_SAMPLE_ROWS, SPEED_KEEP_DAYS } from "./src/server/speed-check";
import { eraseLapsedSpeedHolds, settleSpeedSamples } from "./src/server/speed-settle";
import { prepareCheckingBrowser } from "./src/utils/checking-browser";
import { ASSET_ARCHIVE_DIR, DB_PATH } from "./src/utils/constants";
import { type JobHandle, type JobRunContext, startJob } from "./src/utils/job-runner";
import { LOG_DIR, info, error as logError } from "./src/utils/logger";
import { BUILD_COMMIT, PROCESS_STARTED } from "./src/utils/running-build";
import { zoneTableRelease } from "./src/utils/zone-table";

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logError("Unhandled Rejection", err);
});
process.on("uncaughtException", (err) => logError("Uncaught Exception", err));

const PORT = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 3000;
const JOBS_ENABLED = process.env.DISABLE_JOBS !== "1";

// One handle for the server and every in-process job; migrations run once, here.
const db = openDatabase();
keepSideFiles(db);
migrate(db);
keepSortsInMemory(db);
// After the open, so the database's side files exist; before any job launches a browser.
prepareCheckingBrowser({
  dbPath: DB_PATH,
  logDir: LOG_DIR,
  alsoClosed: ASSET_ARCHIVE_DIR ? [ASSET_ARCHIVE_DIR] : [],
});
refreshSheetOwnedFleetMeta(db);
// Before the first request: Cloudflare ranges earlier reads added.
loadStoredCloudflareRanges(db);
// Before createApp: the app reads the key once, to serve its key file.
const indexNowKey = indexNowOn() ? ensureIndexNowKey(db) : null;
const app = createApp(db);

info(
  `Server starting on port ${PORT}. Environment: ${process.env.NODE_ENV || "development"}. Commit: ${BUILD_COMMIT}, started ${PROCESS_STARTED}`
);

const lifecycle = createLifecycle();
const server = Bun.serve({
  port: PORT,
  ...SERVE_OPTIONS,
  fetch: sizedBodies((req, srv) => lifecycle.health(req) ?? app.dispatch(req, srv), {
    scope: app.bodyScope,
  }),
});

// Off the listen path; after this, stale-while-revalidate keeps it warm.
setTimeout(() => {
  try {
    warmAircraftTypePages(db);
  } catch (err) {
    logError("Aircraft type page warm-up failed", err);
  }
}, 0);

// ─────────────────────────────────────────────────────────────────────────────
// Background jobs (raw db; not request-scoped)
// ─────────────────────────────────────────────────────────────────────────────

// The hourly job and the sheet watch share one read: never two at once. A
// read older than the job runner's stuck limit no longer holds the next one
// back, as the hourly job alone allowed.
const SHEET_READ_STUCK_MS = 15 * 60 * 1000;
let sheetReadStartedAt: number | null = null;
const sheetReadRunning = () =>
  sheetReadStartedAt !== null && Date.now() - sheetReadStartedAt < SHEET_READ_STUCK_MS;

async function updateStarlinkData(ctx?: JobRunContext) {
  if (sheetReadRunning()) {
    info("Sheet read already running; this one skipped");
    return null;
  }
  const startedAt = Date.now();
  sheetReadStartedAt = startedAt;
  try {
    const result = await runSheetScrape(db, undefined, ctx);
    // A refused roster replace still scanned/healed; only a hard error (sheet
    // fetch threw) or an abandoned (stuck-escaped) run skips the discovery pass.
    if (result.outcome === "success" || result.outcome === "refused") {
      await checkNewPlanes(db).catch((err) => logError("Error checking new planes", err));
    }
    return result;
  } finally {
    if (sheetReadStartedAt === startedAt) sheetReadStartedAt = null;
  }
}

const jobs: JobHandle[] = [];
const track = (handle?: JobHandle) => {
  if (handle) jobs.push(handle);
};

if (JOBS_ENABLED) {
  const jobStamps = metaJobStamps(db);
  // updateStarlinkData (Google Sheets scrape) is UA-only — no other airline has
  // a community sheet. updateDatabase() is airline-scoped so HA rows survive.
  track(
    startJob({
      name: "sheet_scrape",
      stamps: jobStamps,
      intervalMs: 60 * 60 * 1000,
      initialDelayMs: 0,
      run: async (ctx) => {
        info("Running scheduled update...");
        await updateStarlinkData(ctx);
      },
    })
  );
  // Between those reads: the sheet's summary tab, every ten minutes, and a
  // read as soon as it moves (src/scripts/sheet-watch.ts).
  track(
    startSheetWatch(db, {
      scrape: (ctx) => updateStarlinkData(ctx),
      scrapeRunning: sheetReadRunning,
    })
  );

  track(startFlightUpdater(db));
  // United verifier + discovery: UA-only Playwright path.
  track(startStarlinkVerifier(db));
  track(startFleetDiscovery(db, "maintenance"));
  // alaska-json verifier: serves HA (type-deterministic confirmation) and AS
  // (tail/type oracle until alaskaair.com exposes per-tail wifi).
  track(startAlaskaVerifier(db));
  // Daily list of the field names in Alaska's flight data that our code does
  // not read, from the verifier's own answers: no request of its own.
  track(startAlaskaFieldReportJob(db, jobStamps));
  // Daily read of Alaska's own per-type install tracker (newsroom, refreshed
  // monthly): official per-type counts, and complete types settled per tail.
  track(startAlaskaTrackerJob(db));
  // Qatar schedule ingester: pulls per-flight equipment from QR's flight-status
  // API for top routes; populates qatar_schedule which /api/check-flight reads.
  track(startQatarScheduleIngester(db));
  // Fleet sync iterates enabledAirlines() internally.
  track(startFleetSync(db));

  // Data-freshness gauges: derived from MAX(timestamp) in the DB, not a
  // ran-at heartbeat — catches "loop alive but writes nothing" silent failures.
  track(startFreshnessEmitter(db));

  // Per-source last success/failure, kept in meta: gauges every 5 minutes and
  // one Slack notice when a source passes its quiet threshold, one when it
  // returns (the freshness gauges above have no memory and no voice).
  track(startSourceHealthJob(db));
  // The same kind of notice when no plane has joined a list for too long.
  track(startListNoticeJob(db));

  track(
    startJob({
      name: "archive_departures",
      intervalMs: 5 * 60 * 1000,
      run: () => archivePastDepartures(db),
    })
  );

  // Our own fit-line listings (src/database/fit-line-listing.ts): written and
  // taken away as lookups and sheet reads come in, and here too, so one whose
  // five days have run out goes within minutes, not at the next sheet read.
  track(
    startJob({
      name: "fit_line_listings",
      intervalMs: 5 * 60 * 1000,
      run: () => {
        reconcileFitLineListings(db);
      },
    })
  );

  // A tail our lookups saw on a United number gets a fleet row, so discovery
  // reads it before FR24's list or the sheet names it, and the row goes once
  // those sightings are a window old and nothing else holds it (sighted-tails.ts).
  // So does a partner's plane that the government's flight file names (bts-tails.ts).
  track(
    startJob({
      name: "sighted_tails",
      intervalMs: 10 * 60 * 1000,
      run: () => {
        admitSightedTails(db, "UA");
        admitBtsTails(db, "UA");
        retireStaleSightedTails(db, "UA");
      },
    })
  );

  // Shares archive_departures' cadence because it races the same deadline:
  // both read a departure that has just passed out of upcoming_flights, and
  // updateFlights DELETEs a tail's rows wholesale when its 1–8h cache expires.
  // Slower than that and a newly equipped tail's first flight is gone unseen.
  track(
    startJob({
      name: "first_flight_watch",
      intervalMs: 5 * 60 * 1000,
      run: () => {
        for (const f of recordFirstFlights(db)) {
          info(
            `First flight for ${f.tail_number} (${f.airline}): ${f.flight_number} ${f.origin}→${f.destination}`
          );
        }
      },
    })
  );

  // The jobs that run on the app's own functions (src/scripts/app-jobs.ts):
  // flight notices, planner and home warm-ups, the hourly flight-answer pass
  // and IndexNow.
  for (const job of appJobs(db, app, { indexNowKey })) track(startJob(job));

  // Daily UA ship→tail sheet sync.
  track(
    startJob({
      name: "ship_number_sync",
      stamps: jobStamps,
      intervalMs: 24 * 3600 * 1000,
      initialDelayMs: 10 * 60 * 1000,
      run: () => syncShipNumbers({ db }),
    })
  );

  // Daily UA install-pipeline counts from the fleet-site progress workbooks.
  track(startFleetProgressJob(db));

  // Daily per-tail pipeline states from the same workbooks' cell colors
  // (Sheets API; no-ops without SHEETS_API_KEY).
  track(startFleetProgressTailsJob(db));

  // Daily FAA registry slice: existence/dereg hygiene + Mode-S hex per tail.
  track(startFaaRegistryJob(db));

  // Daily SEC filings watcher: keeps the officially-reported anchors seeded and
  // flags new UAL/SkyWest/Republic filings for review.
  track(startSecAnchorsJob(db));

  // ADS-B shadow sweep: compares live callsigns against FR24-derived
  // assignments, metrics-only — FR24 stays the serving source.
  track(startAdsbSweepJob(db));

  // Daily replay of the outlook's route months on a sample of routes: logs and
  // gauges only, so its error is readable without database access.
  track(startRouteBacktestJob(db, jobStamps));

  // Daily replay of United's flight odds as priced days before departure,
  // against the plane that flew: logs and gauges only, like the route replay.
  track(startOddsCalibrationJob(db, jobStamps));

  // The yes that stood a day before each United flight, kept as it was given
  // and counted once a day against the plane that flew: logs and gauges only.
  for (const job of startAnswerRecordJobs(db, jobStamps)) track(job);

  // BTS FGK monthly shadow ingest (daily check; ingests when a new month posts).
  track(startBtsSyncJob(db));

  // Cloudflare's published edge ranges, read twice a day: a range Cloudflare
  // adds is trusted without a deploy (src/server/cloudflare-ranges.ts).
  track(startCloudflareRangesJob(db));

  // Starlink RFC 8805 geofeed → backs the passenger-verify dark-launch probe.
  if (passengerVerifyEnabled) track(startGeofeedJob(db));

  // Blanks report dedupe keys past their window when no new report has done
  // it; the banner tells visitors the key is gone within a day. Not gated on
  // PASSENGER_VERIFY: switching the probe off must not strand the last keys.
  // The same pass holds the reports and the onboard speed checks to their
  // row limits, drops speed checks older than a year, and names the plane of
  // each check stored without one, once our flight log holds its flight
  // (src/server/speed-settle.ts).
  // The held flights of speed checks and the flights of reports are erased
  // first, here at boot and at the top of each run, so the banner's two days
  // hold however long the server was down or whatever fails later in the run.
  const speedReaders = createReaderFactory(db);
  const eraseSpeedHolds = () => {
    const lapsed = eraseLapsedSpeedHolds(db, Math.floor(Date.now() / 1000));
    if (lapsed > 0) info(`Erased ${lapsed} onboard speed checks' held flights past their window`);
  };
  const eraseOldReportFlights = () => {
    const erased = eraseReportFlights(db, REPORT_FLIGHT_WINDOW_SEC);
    if (erased > 0) info(`Erased the flight from ${erased} on-flight reports past their window`);
  };
  try {
    eraseSpeedHolds();
  } catch (err) {
    logError("Could not erase lapsed speed-check holds at boot", err);
  }
  try {
    eraseOldReportFlights();
  } catch (err) {
    logError("Could not erase the flights of old on-flight reports at boot", err);
  }
  track(
    startJob({
      name: "expire_passenger_dedupe_keys",
      intervalMs: DEDUPE_KEY_SWEEP_INTERVAL_SEC * 1000,
      initialDelayMs: 5 * 60 * 1000,
      run: () => {
        // Neither waits on the other: one that throws still lets the other run.
        try {
          eraseSpeedHolds();
        } finally {
          eraseOldReportFlights();
        }
        expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC);
        // The log can still hold what this run erased. It never waits: if the
        // database is busy, the next run empties it.
        emptyWriteAheadLog(db);
        const pruned = prunePassengerReports(db, MAX_REPORT_ROWS);
        if (pruned > 0) info(`Pruned ${pruned} passenger reports past the row limit`);
        const samples = pruneSpeedSamples(
          db,
          MAX_SPEED_SAMPLE_ROWS,
          Math.floor(Date.now() / 1000) - SPEED_KEEP_DAYS * 86400
        );
        if (samples > 0) info(`Pruned ${samples} onboard speed checks past their age or row limit`);
        const settled = settleSpeedSamples(db, speedReaders, Math.floor(Date.now() / 1000));
        if (settled.placed + settled.full + settled.lapsed + settled.failed > 0) {
          info(
            `Onboard speed checks with no plane: ${settled.placed} named from the flight log, ${settled.full} past their plane's day, ${settled.lapsed} lapsed, ${settled.failed} failed, ${settled.waiting} waiting`
          );
        }
        // Last, so nothing above waits on it. Here and not at boot, when the
        // previous process may still have the database open.
        clearOldReportsFromLog(db);
      },
    })
  );

  // Daily prune of subprocess-crash log rows (no observation, just noise).
  track(
    startJob({
      name: "prune_crash_rows",
      intervalMs: 24 * 3600 * 1000,
      initialDelayMs: 60 * 60 * 1000,
      run: () => {
        const n = pruneCrashRows(db);
        if (n > 0) info(`Pruned ${n} stale crash rows from verification log`);
      },
    })
  );
} else {
  info("Background jobs disabled (DISABLE_JOBS=1)");
}

// Container deploys send SIGTERM about five seconds after the new container
// starts (src/server/lifecycle.ts has why each step is here). Job timers are
// cleared at once; a run already in flight keeps the drain's seconds to finish
// and is otherwise cut with the process, as before. The FR24 browser transport
// is a child Chromium; close it so a deploy doesn't leave it orphaned, but
// never let a hung close hold the exit. SIGINT (a local Ctrl-C) skips the
// drain, and a second signal exits at once.
const shutdown = createShutdown({
  lifecycle,
  server,
  stopJobs: () => {
    for (const job of jobs) job.stop();
    return jobs.length;
  },
  closeTransport: closeFR24Transport,
  log: info,
  exit: (code) => process.exit(code),
});
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

const zones = zoneTableRelease();
if (zones) info(`Time zone table: ${zones}`);
else logError("No time zone table on this machine: airport times follow Bun's own, older one");
info(`Server running at http://localhost:${PORT}`);
