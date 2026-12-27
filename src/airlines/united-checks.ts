/**
 * Whether the server checks planes on united.com, and what the pages say when
 * it doesn't.
 *
 * UNITED_CHECKS_STOP is the one switch. While it holds a time, neither the
 * server nor a script asks united.com for anything: the checker itself refuses
 * (united-starlink-checker.ts), so no later caller can either. The
 * jobs around it fall quiet, and every page, feed and tool answer dates what
 * united.com told us. Setting it to null turns all of that back at once:
 *
 *   export const UNITED_CHECKS_STOP: UnitedChecksStop | null = null;
 *
 * It is a line of code and not a setting on the server, so what runs is what
 * the repository says.
 *
 * The counting rules judge a plane on the 30 days of reads behind them. With
 * no new reads that window would empty by itself: a plane read Starlink, then
 * Viasat twice, would lose its yes on the day the Starlink read turned 30 days
 * old, though nobody had looked at it. So while the checks are stopped the
 * window ends at the last check united.com answered (unitedReadsClock), and a
 * verdict made from our reads stays the one the last read left.
 */

import { longDate } from "../components/ui/format";

export interface UnitedChecksStop {
  /** Unix seconds: the last check united.com answered. */
  lastAnsweredAt: number;
}

export const UNITED_CHECKS_STOP: UnitedChecksStop | null = {
  lastAnsweredAt: Date.parse("2026-12-25T17:42:11Z") / 1000,
};

let stop: UnitedChecksStop | null = UNITED_CHECKS_STOP;

/** The stop in force, or null while united.com is being checked. */
export function unitedChecksStop(): UnitedChecksStop | null {
  return stop;
}

/** Tests only: the jobs and the wording must work both ways. */
export function setUnitedChecksStop(next: UnitedChecksStop | null): void {
  stop = next;
}

/** `now`, or the last answered check once the checks have stopped: the clock
 * every rule that ages a united.com read goes by. */
export function unitedReadsClock(now: number): number {
  return stop ? Math.min(now, stop.lastAnsweredAt) : now;
}

/**
 * For the words: the day of our last check of `site` ("December 25, 2026")
 * where its checks are stopped, else null. Sentences that say a check goes on,
 * or promise one, ask this and give the stopped form its date.
 */
export function checksEndedOn(site: string): string | null {
  return stop && site === "united.com" ? (longDate(stop.lastAnsweredAt) ?? null) : null;
}

/** "our last check of united.com was on December 25, 2026", or null while it is checked. */
export function lastCheckClause(site: string): string | null {
  const day = checksEndedOn(site);
  return day && `our last check of ${site} was on ${day}`;
}

/**
 * For an answer that says no on a reading of ours: a plane fitted since our
 * last check of `site` would still read as it did then. "" while it is checked.
 */
export function noMayBeOldNote(site: string): string {
  const last = lastCheckClause(site);
  return last ? `Our${last.slice(3)}, so a newer Starlink install may not show.` : "";
}

/** "has no Starlink" inside a sentence, of a plane our checks read: with the day once they have stopped. */
export function hasNone(site: string): string {
  const day = checksEndedOn(site);
  return `has no Starlink${day ? ` by our last check of ${site}, on ${day}` : ""}`;
}

/** The "yet" of a label that says what our checks haven't done: only while one can still come. */
export function notYet(): string {
  return stop ? "" : " yet";
}

/** For a plane no check of ours has read. */
export function notCheckedLabel(): string {
  return `Not checked${notYet()}`;
}

export class UnitedChecksStopped extends Error {
  constructor() {
    super("Checks of united.com are stopped (UNITED_CHECKS_STOP in src/airlines/united-checks.ts)");
    this.name = "UnitedChecksStopped";
  }
}

/** For a script that only checks united.com: say so and leave. */
export function exitWhileUnitedChecksStopped(): void {
  if (!stop) return;
  console.error(new UnitedChecksStopped().message);
  process.exit(1);
}

export const isUnitedSite = (url: string) => /(^|\.)united\.com$/i.test(new URL(url).hostname);

/** Throws when a request to `url` would reach United's site while the checks are stopped. */
export function assertUnitedCheckAllowed(url: string): void {
  if (stop && isUnitedSite(url)) throw new UnitedChecksStopped();
}

/** noMayBeOldNote as the sentence after a no or a count, with its space; "" while the checks run. */
export function afterNo(site: string): string {
  const note = noMayBeOldNote(site);
  return note && ` ${note}`;
}
