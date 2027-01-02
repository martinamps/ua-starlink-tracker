/**
 * One notice when no plane has joined an airline's list for longer than is
 * ordinary, and one when planes join again.
 *
 * Every read of a list can succeed while the list stands still, so no source
 * in database/source-health.ts goes quiet then. When it is too long is the
 * pages' own rule (getListQuietSince): the notice goes out on the day they
 * begin to date the count by its newest plane. A list nobody could read has its
 * own notice within hours (source-health.ts), so this one waits its week.
 */

import type { Database } from "bun:sqlite";
import { AIRLINES } from "../airlines/registry";
import {
  GROWS_BY_THE_DAY,
  LIST_QUIET_DAYS,
  getListQuietSince,
  isLongQuiet,
} from "../database/count-date";
import { getMeta, setMeta } from "../database/database";
import { type QuietEpisode, announceQuiet } from "../database/source-health";
import { GAUGES, metrics, normalizeScopeTag } from "../observability/metrics";
import { type JobHandle, startJob } from "../utils/job-runner";
import { error as logError } from "../utils/logger";
import { SLACK_MENTION, notifySlack } from "../utils/notify";

/** Beside the sources' own tags on source.quiet, so one monitor covers both. */
const TAG = "list_growth";
/** Kept in `meta`, so a restart neither repeats a notice nor forgets one. */
const META_KEY = "list_quiet";
const NO_EPISODE: QuietEpisode = { quietSince: null, alarmSent: false };

function readEpisode(db: Database, airline: string): QuietEpisode {
  const stored = getMeta(db, META_KEY, airline);
  return stored ? { ...NO_EPISODE, ...(JSON.parse(stored) as Partial<QuietEpisode>) } : NO_EPISODE;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const daysSince = (ms: number) => Math.floor((Date.now() - ms) / 86_400_000);

export async function checkListGrowth(
  db: Database,
  notify: (text: string) => Promise<boolean> = notifySlack
): Promise<void> {
  for (const airline of GROWS_BY_THE_DAY) {
    if (!AIRLINES[airline]?.enabled) continue;
    try {
      const { name } = AIRLINES[airline];
      const quiet = getListQuietSince(db, airline);
      const since = quiet && isLongQuiet(quiet) ? quiet : null;
      metrics.gauge(GAUGES.SOURCE_QUIET, since ? 1 : 0, {
        source: TAG,
        airline: normalizeScopeTag(airline),
      });
      await announceQuiet({
        name: TAG,
        episode: readEpisode(db, airline),
        quietFrom: since ? Date.parse(since) : null,
        save: (episode) => setMeta(db, META_KEY, JSON.stringify(episode), airline),
        quietNotice: (from, mention = SLACK_MENTION) =>
          `🔇 *No new planes:* none has joined the ${name} list since ${dayOf(from)}, ${daysSince(from)} days ago (notice after ${LIST_QUIET_DAYS}). Until one does, the pages date the count by that day. \`${TAG}\` ${mention}`.trim(),
        backNotice: (from) =>
          `✅ *New planes again:* the ${name} list has grown for the first time since ${dayOf(from)}, ${daysSince(from)} days ago. \`${TAG}\``,
        notify,
      });
    } catch (err) {
      logError(`list-notice: check failed for ${airline}`, err);
    }
  }
}

export function startListNoticeJob(db: Database): JobHandle {
  return startJob({
    name: "list_notice",
    intervalMs: 5 * 60 * 1000,
    // As the source check: after the boot-time reads have had their turn.
    initialDelayMs: 2 * 60 * 1000,
    run: () => checkListGrowth(db),
  });
}
