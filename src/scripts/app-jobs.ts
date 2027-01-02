/**
 * The background jobs that run on the app's own functions, as server.ts
 * starts them. Kept out of server.ts so a test can build them from
 * createApp(db) and run each tick: the hourly flight-answer pass was once
 * handed a same-named function of app.ts's own, and every test that called
 * the pass's helper directly with the right one passed (tests/app-jobs.test.ts).
 */

import type { Database } from "bun:sqlite";
import { sendFlightNotices } from "../database/flight-notice";
import { type App, HOME_WARM_INTERVAL_SEC, HOME_WARM_WITHIN_SEC } from "../server/app";
import { countNotice } from "../server/flight-notice";
import type { JobOptions } from "../utils/job-runner";
import { info } from "../utils/logger";
import {
  type IndexNow,
  type IndexNowDeps,
  activateIndexNow,
  announceFlightPages,
} from "./indexnow";
import { PLANNER_WARM_INTERVAL_SEC } from "./starlink-predictor";

export interface AppJobOptions {
  /** The IndexNow key; null leaves the submitter and its job out. */
  indexNowKey: string | null;
  /** Tests only: a stand-in push service for the notice sender. */
  pushFetch?: typeof fetch;
  /** Tests only: builds the submitter from the deps server.ts gives it, in
   * place of activating the process's own. */
  indexNow?: (deps: IndexNowDeps) => Pick<IndexNow, "announceNewTails" | "announceFactChanges">;
}

export function appJobs(db: Database, app: App, opts: AppJobOptions): JobOptions[] {
  const jobs: JobOptions[] = [];

  // "Tell me if this changes": posts notices the aircraft log's writer left
  // waiting. Sends nothing unless meta ALL:flight_notice_enabled is "1".
  // A tick with the switch off only drops departed subscriptions.
  jobs.push({
    name: "flight_notice_sender",
    intervalMs: 30 * 1000,
    initialDelayMs: 30 * 1000,
    run: async () => {
      const tally = await sendFlightNotices(db, {
        decide: app.noticeAnswer,
        onResult: countNotice,
        fetch: opts.pushFetch,
      });
      if (tally.expired > 0) countNotice("ALL", "expired");
    },
  });

  // The planner's in-memory tables, rebuilt here before they expire so that
  // no visitor's plan waits for the rebuild (warmPlanner). The first run starts
  // with the server: a deploy's first visitors come some seconds after, once
  // the proxy has seen the container healthy (src/server/lifecycle.ts).
  let plannerWarmed = false;
  jobs.push({
    name: "planner_warm",
    intervalMs: PLANNER_WARM_INTERVAL_SEC * 1000,
    initialDelayMs: 0,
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
  });

  // Each site's homepage reads, rebuilt before they expire (app.warmHome), so
  // a visit never pays for a 60 s memo's rebuild. Yields between sites.
  jobs.push({
    name: "home_warm",
    intervalMs: HOME_WARM_INTERVAL_SEC * 1000,
    initialDelayMs: 2000,
    run: async () => {
      await app.warmHome(HOME_WARM_WITHIN_SEC);
    },
  });

  // Each flight page's answer key, rebuilt with the page's own reads: the
  // sitemap dates a flight by when its answer last changed (answer-key's
  // datedAnswer), so the date moves when the page says something new, not on
  // every schedule refresh or rotation of the leg it shows. A pass took ~17 s
  // for 2,500 flights on a stand-in, in batches that yield. The pages whose
  // answer turned go to IndexNow, capped (src/scripts/indexnow.ts).
  jobs.push({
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
  });

  // IndexNow: every source that lists a tail (sheet, discovery, verifiers,
  // fleet sync) writes the same table, so one look at it catches them all.
  // The timer only reads the database; a submission happens when a tail has
  // newly joined a list, and for the pages that changed with it. The same
  // pass compares the deployed rollout facts with the last recorded ones and
  // submits the hub /timeline and airline pages of any that changed, and
  // compares each live site's fixed sitemap pages with the ones recorded and
  // submits a page that is new there, once.
  if (opts.indexNowKey) {
    const indexNow = (opts.indexNow ?? activateIndexNow)({
      db,
      key: opts.indexNowKey,
      dispatch: app.dispatch,
      fixedPages: app.fixedSitemapPages,
    });
    jobs.push({
      name: "indexnow_new_tails",
      intervalMs: 5 * 60 * 1000,
      initialDelayMs: 60 * 1000,
      // Tails first: they are what the cap is kept for.
      run: async () => {
        await indexNow.announceNewTails();
        await indexNow.announceFactChanges();
      },
    });
  }

  return jobs;
}
