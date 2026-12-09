// Tracer must be imported FIRST before any other imports
import "./src/observability/tracer";
import "dotenv/config";

import { checkNewPlanes, startFlightUpdater } from "./src/api/flight-updater";
import { closeFR24Transport } from "./src/api/fr24-browser-transport";
import {
  archivePastDepartures,
  expirePassengerDedupeKeys,
  metaJobStamps,
  migrate,
  openDatabase,
  pruneCrashRows,
  prunePassengerReports,
  recordFirstFlights,
  refreshSheetOwnedFleetMeta,
  warmAircraftTypePages,
} from "./src/database/database";
import { sendFlightNotices } from "./src/database/flight-notice";
import { startSourceHealthJob } from "./src/database/source-health";
import { pruneSpeedSamples } from "./src/database/speed-samples";
import { startAdsbSweepJob } from "./src/scripts/adsb-sweep";
import { startAlaskaFieldReportJob } from "./src/scripts/alaska-field-report";
import { startAlaskaTrackerJob } from "./src/scripts/alaska-tracker";
import { startAlaskaVerifier } from "./src/scripts/alaska-verifier";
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
import {
  activateIndexNow,
  announceFlightPages,
  ensureIndexNowKey,
  indexNowOn,
} from "./src/scripts/indexnow";
import { startQatarScheduleIngester } from "./src/scripts/qatar-schedule-ingester";
import { startRouteBacktestJob } from "./src/scripts/route-backtest";
import { startSecAnchorsJob } from "./src/scripts/sec-anchors";
import { runSheetScrape } from "./src/scripts/sheet-scrape";
import { startSheetWatch } from "./src/scripts/sheet-watch";
import { startGeofeedJob } from "./src/scripts/starlink-geofeed";
import { PLANNER_WARM_INTERVAL_SEC } from "./src/scripts/starlink-predictor";
import { startStarlinkVerifier } from "./src/scripts/starlink-verifier";
import { syncShipNumbers } from "./src/scripts/sync-ship-numbers";
import { HOME_WARM_INTERVAL_SEC, HOME_WARM_WITHIN_SEC, createApp } from "./src/server/app";
import { countNotice } from "./src/server/flight-notice";
import { createLifecycle, createShutdown } from "./src/server/lifecycle";
import { passengerVerifyEnabled } from "./src/server/passenger-detect";
import {
  DEDUPE_KEY_SWEEP_INTERVAL_SEC,
  DEDUPE_WINDOW_SEC,
  MAX_REPORT_ROWS,
} from "./src/server/passenger-report-fields";
import { SERVE_OPTIONS, sizedBodies } from "./src/server/request-body";
import { MAX_SPEED_SAMPLE_ROWS, SPEED_KEEP_DAYS } from "./src/server/speed-check";
import { prepareCheckingBrowser } from "./src/utils/checking-browser";
import { ASSET_ARCHIVE_DIR, DB_PATH } from "./src/utils/constants";
import { type JobHandle, type JobRunContext, startJob } from "./src/utils/job-runner";
import { LOG_DIR, info, error as logError } from "./src/utils/logger";
import { BUILD_COMMIT, PROCESS_STARTED } from "./src/utils/running-build";

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  logError("Unhandled Rejection", err);
});
process.on("uncaughtException", (err) => logError("Uncaught Exception", err));

const PORT = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 3000;
const JOBS_ENABLED = process.env.DISABLE_JOBS !== "1";

// One handle for the server and every in-process job; migrations run once, here.
const db = openDatabase();
migrate(db);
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

  // "Tell me if this changes": posts notices the aircraft log's writer left
  // waiting. Sends nothing unless meta ALL:flight_notice_enabled is "1".
  // A tick with the switch off only drops departed subscriptions.
  track(
    startJob({
      name: "flight_notice_sender",
      intervalMs: 30 * 1000,
      initialDelayMs: 30 * 1000,
      run: async () => {
        const tally = await sendFlightNotices(db, {
          decide: app.noticeAnswer,
          onResult: countNotice,
        });
        if (tally.expired > 0) countNotice("ALL", "expired");
      },
    })
  );

  track(
    startJob({
      name: "archive_departures",
      intervalMs: 5 * 60 * 1000,
      run: () => archivePastDepartures(db),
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

  // The planner's in-memory tables, rebuilt here before they expire so that
  // no visitor's plan waits for the rebuild (warmPlanner). The first run is a
  // few seconds after listen: a deploy's first answers go out before it.
  let plannerWarmed = false;
  track(
    startJob({
      name: "planner_warm",
      intervalMs: PLANNER_WARM_INTERVAL_SEC * 1000,
      initialDelayMs: 3000,
      run: async () => {
        const started = performance.now();
        const passes = await app.warmPlanner();
        if (plannerWarmed) return;
        plannerWarmed = true;
        for (const p of passes) {
          info(
            `Planner warm-up ${p.airline}: ${p.rebuilt.join(", ") || "nothing"} rebuilt, ${p.priced} legs priced, ${Math.round(performance.now() - started)} ms with yields`
          );
        }
      },
    })
  );

  // Each site's homepage reads, rebuilt before they expire (app.warmHome), so
  // a visit never pays for a 60 s memo's rebuild. Yields between sites.
  track(
    startJob({
      name: "home_warm",
      intervalMs: HOME_WARM_INTERVAL_SEC * 1000,
      initialDelayMs: 2000,
      run: async () => {
        await app.warmHome(HOME_WARM_WITHIN_SEC);
      },
    })
  );

  // Each flight page's answer key, rebuilt with the page's own reads: the
  // sitemap dates a flight by when its answer last changed (datedAnswer), so
  // the date moves when the page says something new, not on every schedule
  // refresh or rotation of the leg it shows. A pass
  // took ~17 s for 2,500 flights on a stand-in, in batches that yield. The
  // pages whose answer turned go to IndexNow, capped (src/scripts/indexnow.ts).
  track(
    startJob({
      name: "flight_answer_watch",
      intervalMs: 60 * 60 * 1000,
      initialDelayMs: 5 * 60 * 1000,
      run: async () => {
        for (const r of await app.recordFlightAnswers()) {
          info(
            `Flight answers ${r.airline}: ${r.changed} changed of ${r.seen}, ${r.turned.length} turned, ${r.dated} dated`
          );
          // Only Starlink flips on the same leg, never a first sighting or a new leg:
          // a no-op unless the IndexNow submitter below is active.
          if (r.turned.length > 0) await announceFlightPages(r.airline, r.turned, r.sides);
        }
      },
    })
  );

  // IndexNow: every source that lists a tail (sheet, discovery, verifiers,
  // fleet sync) writes the same table, so one look at it catches them all.
  // The timer only reads the database; a submission happens when a tail has
  // newly joined a list, and for the pages that changed with it. The same
  // pass compares the deployed rollout facts with the last recorded ones and
  // submits the hub /timeline and airline pages of any that changed, and
  // compares each live site's fixed sitemap pages with the ones recorded and
  // submits a page that is new there, once.
  if (indexNowKey) {
    const indexNow = activateIndexNow({
      db,
      key: indexNowKey,
      dispatch: app.dispatch,
      fixedPages: app.fixedSitemapPages,
    });
    track(
      startJob({
        name: "indexnow_new_tails",
        intervalMs: 5 * 60 * 1000,
        initialDelayMs: 60 * 1000,
        // Tails first: they are what the cap is kept for.
        run: async () => {
          await indexNow.announceNewTails();
          await indexNow.announceFactChanges();
        },
      })
    );
  }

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
  // row limits, and drops speed checks older than a year.
  track(
    startJob({
      name: "expire_passenger_dedupe_keys",
      intervalMs: DEDUPE_KEY_SWEEP_INTERVAL_SEC * 1000,
      initialDelayMs: 5 * 60 * 1000,
      run: () => {
        expirePassengerDedupeKeys(db, DEDUPE_WINDOW_SEC);
        const pruned = prunePassengerReports(db, MAX_REPORT_ROWS);
        if (pruned > 0) info(`Pruned ${pruned} passenger reports past the row limit`);
        const samples = pruneSpeedSamples(
          db,
          MAX_SPEED_SAMPLE_ROWS,
          Math.floor(Date.now() / 1000) - SPEED_KEEP_DAYS * 86400
        );
        if (samples > 0) info(`Pruned ${samples} onboard speed checks past their age or row limit`);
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

info(`Server running at http://localhost:${PORT}`);
