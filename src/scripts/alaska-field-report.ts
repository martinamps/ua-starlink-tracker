/**
 * The daily report of field names in Alaska's flight-status data that our
 * code does not read (src/api/alaska-fields.ts says why). The verifier hands
 * over each answer's names as it reads it; they are kept in one `meta` row
 * with the time each was first seen, and once a day the list goes to the log
 * and three gauges. No request is made here, and no value is read or kept.
 */

import type { Database } from "bun:sqlite";
import { KNOWN_ALASKA_FIELDS, WIFI_LIKE_FIELD } from "../api/alaska-fields";
import { getMeta, setMeta } from "../database/database";
import { GAUGES, metrics } from "../observability";
import { type JobHandle, type JobStampStore, startJob } from "../utils/job-runner";
import { info, warn } from "../utils/logger";

const META_KEY = "alaska_status_fields";
const META_AIRLINE = "AS";
const DAY_SEC = 86_400;
/** The data is a stranger's: the row stops growing at a size no real payload comes near. */
const MAX_STORED = 500;

/** Path → the unix second it was first seen. */
type Seen = Record<string, number>;

function readSeen(db: Database): Seen {
  try {
    const parsed: unknown = JSON.parse(getMeta(db, META_KEY, META_AIRLINE) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const seen: Seen = {};
    for (const [path, at] of Object.entries(parsed)) {
      if (typeof at === "number" && Number.isFinite(at)) seen[path] = at;
    }
    return seen;
  } catch {
    return {};
  }
}

/**
 * Keeps the paths not seen before, with the time. Writes only when there is
 * one, so the verifier's every call does not touch the table. Returns the new
 * paths.
 */
export function noteAlaskaFields(db: Database, paths: string[], nowSec: number): string[] {
  const seen = readSeen(db);
  const fresh: string[] = [];
  for (const path of paths) {
    if (path in seen || Object.keys(seen).length >= MAX_STORED) continue;
    seen[path] = nowSec;
    fresh.push(path);
  }
  if (fresh.length > 0) setMeta(db, META_KEY, JSON.stringify(seen), META_AIRLINE);
  return fresh;
}

export interface AlaskaFieldReport {
  /** Paths ever seen, known ones included. */
  seen: number;
  /** The store holds all it will: a name not seen before is no longer kept. */
  full: boolean;
  /** Paths our code does not read, by name. */
  unknown: string[];
  /** Of those, the ones first seen in the last `windowSec`. */
  fresh: string[];
  /** Of the unknown ones, those whose name could be about Wi-Fi. */
  wifiLike: string[];
}

/** The report, from what the verifier's calls have left in `meta`. */
export function alaskaFieldReport(
  db: Database,
  nowSec: number,
  windowSec = DAY_SEC
): AlaskaFieldReport {
  const seen = readSeen(db);
  const unknown = Object.keys(seen)
    .filter((path) => !KNOWN_ALASKA_FIELDS.has(path))
    .sort();
  return {
    seen: Object.keys(seen).length,
    full: Object.keys(seen).length >= MAX_STORED,
    unknown,
    fresh: unknown.filter((path) => seen[path] > nowSec - windowSec),
    wifiLike: unknown.filter((path) => WIFI_LIKE_FIELD.test(path)),
  };
}

/** The report as its log lines and gauges. A new name, or one that reads like
 * Wi-Fi, is a warning; the daily list of the rest is information. */
export function reportAlaskaFields(db: Database, nowSec: number): AlaskaFieldReport {
  const report = alaskaFieldReport(db, nowSec);
  const tags = { airline: "alaska" };
  metrics.gauge(GAUGES.ALASKA_STATUS_UNKNOWN_FIELDS, report.unknown.length, tags);
  metrics.gauge(GAUGES.ALASKA_STATUS_NEW_FIELDS, report.fresh.length, tags);
  metrics.gauge(GAUGES.ALASKA_STATUS_WIFI_LIKE_FIELDS, report.wifiLike.length, tags);
  if (report.seen === 0) {
    info("alaska-fields: no flight-status answer has been read yet, so no field names are held");
    return report;
  }
  if (report.full) {
    // A full store is silent about the one thing it exists for.
    warn(
      `alaska-fields: the list holds its ${MAX_STORED} names and keeps no new one, so a new field would go unseen: clear meta row ${META_AIRLINE}:${META_KEY} once the names below are read`
    );
  }
  if (report.wifiLike.length > 0) {
    warn(
      `alaska-fields: ${report.wifiLike.length} field name(s) in Alaska's flight data read like Wi-Fi and are not used: ${report.wifiLike.join(", ")}`
    );
  }
  if (report.fresh.length > 0) {
    warn(
      `alaska-fields: ${report.fresh.length} field name(s) first seen in the last day: ${report.fresh.join(", ")}`
    );
  }
  info(
    `alaska-fields: ${report.unknown.length} field name(s) our code does not read, of ${report.seen} seen: ${report.unknown.join(", ")}`
  );
  return report;
}

export function startAlaskaFieldReportJob(db: Database, stamps?: JobStampStore): JobHandle {
  return startJob({
    name: "alaska_field_report",
    stamps,
    intervalMs: 24 * 3600 * 1000,
    // After the verifier's first calls of this process, so a fresh database
    // has names to report.
    initialDelayMs: 20 * 60 * 1000,
    run: () => {
      reportAlaskaFields(db, Math.floor(Date.now() / 1000));
    },
  });
}
