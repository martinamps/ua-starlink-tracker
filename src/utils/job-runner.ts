/**
 * One scheduler for every background job. Replaces six hand-rolled
 * setInterval loops that had three different overlap/stuck policies — the
 * 2026-05-20 19h wedge happened because the stuck-run escape existed in only
 * two of them.
 *
 * Policy: ticks never overlap; a run past stuckTimeoutMs is abandoned (the
 * orphan keeps awaiting but loses the flag, so the next tick proceeds and the
 * orphan's eventual settle can't clear its successor's flag); a throwing run
 * is logged and never kills the interval.
 *
 * Restarts: a run is stamped when it starts, so a boot inside the interval
 * waits for the next due time. A run the restart cut is lost for that hour
 * unless the job says how to tell (`resume`): then the new process finishes
 * it, as a run that moves neither the stamp nor the schedule.
 */

import { error, info, warn } from "./logger";

export interface JobClock {
  now(): number;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearInterval(t: ReturnType<typeof setInterval>): void;
  clearTimeout(t: ReturnType<typeof setTimeout>): void;
}

const REAL_CLOCK: JobClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearInterval: (t) => clearInterval(t),
  clearTimeout: (t) => clearTimeout(t),
};

const DEFAULT_STUCK_TIMEOUT_MS = 15 * 60 * 1000;

export interface JobRunContext {
  /** False once the runner has abandoned this run (stuck escape). An orphan
   * settling late must not mutate state its successor reads — guard breaker
   * feeds and failure counters on this. */
  isCurrent(): boolean;
  /** True on a run that finishes one a restart cut (JobOptions.resume). */
  resuming?: boolean;
  /** On such a run: when the next scheduled run is due, epoch ms. Still
   * running then, it would make that run skip. */
  nextRunAt?: number;
}

/** What a job with `resume` answers about the run its stamp records:
 * "resume" = it was cut and nobody is at it; "wait" = it is unfinished but
 * may still be running in the process this one replaces, so ask again;
 * "none" = it finished, or can't be taken up. */
export type ResumeVerdict = "resume" | "wait" | "none";

export interface JobResume {
  check(): ResumeVerdict;
  /** How long after a "wait" to ask again. */
  recheckMs: number;
  /** No resume starts closer than this to the next scheduled run, which does
   * the whole job anyway; a resume still running then would make it skip. */
  minLeadMs: number;
}

export interface JobOptions {
  name: string;
  intervalMs: number;
  /** Delay before the first tick. Omit for interval-only (first run after intervalMs). */
  initialDelayMs?: number;
  stuckTimeoutMs?: number;
  run: (ctx: JobRunContext) => unknown | Promise<unknown>;
  clock?: JobClock;
  /** Remembers when each run started, across restarts. With it, a boot inside
   * the interval waits until last start + intervalMs instead of re-running at
   * initialDelayMs, and the interval counts from that first run. */
  stamps?: JobStampStore;
  /** Only with `stamps`, and only asked on a boot the stamp holds back: the
   * first question comes at the usual boot delay. A resumed run gets
   * ctx.resuming and shares the no-overlap guard with scheduled runs. */
  resume?: JobResume;
}

/** Last run start per job name, in epoch ms; null when never run or unreadable. */
export interface JobStampStore {
  read(name: string): number | null;
  write(name: string, ms: number): void;
}

/** A stamp up to this far ahead of now is clock skew between writer and
 * reader, and counts as a run that just started. */
export const STAMP_SKEW_TOLERANCE_MS = 60_000;

/** The stamp to schedule from, or null to run on the usual boot delay. A stamp
 * further ahead than the skew tolerance was written while the clock ran ahead,
 * or by a bad write; trusting it would hold the job back past its due time on
 * every restart until real time caught up. */
export function usableStampMs(lastStartMs: number | null, nowMs: number): number | null {
  if (lastStartMs === null || !Number.isFinite(lastStartMs)) return null;
  if (lastStartMs > nowMs + STAMP_SKEW_TOLERANCE_MS) return null;
  return Math.min(lastStartMs, nowMs);
}

/** First tick after boot: the usual delay, or later if the last run started
 * less than an interval ago. */
export function bootDelayMs(
  baseDelayMs: number,
  lastStartMs: number | null,
  intervalMs: number,
  nowMs: number
): number {
  const last = usableStampMs(lastStartMs, nowMs);
  if (last === null) return baseDelayMs;
  return Math.max(baseDelayMs, last + intervalMs - nowMs);
}

export interface JobHandle {
  /** One scheduling decision + run. Never rejects — tests drive this directly. */
  tick(): Promise<void>;
  stop(): void;
}

export function startJob(opts: JobOptions): JobHandle {
  const { name, intervalMs, initialDelayMs, run } = opts;
  const stuckTimeoutMs = opts.stuckTimeoutMs ?? DEFAULT_STUCK_TIMEOUT_MS;
  const clock = opts.clock ?? REAL_CLOCK;
  const stamps = opts.stamps;

  let runSeq = 0;
  let active: { id: number; startedAt: number } | null = null;

  const tick = async (resumeBefore?: number): Promise<void> => {
    const resuming = resumeBefore !== undefined;
    if (active) {
      const elapsed = clock.now() - active.startedAt;
      if (elapsed < stuckTimeoutMs) {
        warn(`[job:${name}] skipping tick — previous run still in progress`);
        return;
      }
      error(
        `[job:${name}] run stuck for ${Math.round(elapsed / 60000)}min — abandoning it and starting a new run`
      );
    }
    const id = ++runSeq;
    active = { id, startedAt: clock.now() };
    // Stamped on start, not success, so a crash-looping deploy can't re-run it.
    // A resumed run is the stamped run's remainder: it keeps that stamp, so the
    // schedule's phase doesn't drift by the length of every restart.
    if (stamps && !resuming) {
      try {
        stamps.write(name, active.startedAt);
      } catch (err) {
        error(`[job:${name}] could not store run stamp`, err);
      }
    }
    try {
      await run({ isCurrent: () => active?.id === id, resuming, nextRunAt: resumeBefore });
    } catch (err) {
      error(`[job:${name}] run failed`, err);
    } finally {
      if (active?.id === id) active = null;
    }
  };

  const safeTick = (resumeBefore?: number) => {
    tick(resumeBefore).catch((err) => error(`[job:${name}] scheduler error`, err));
  };

  if (stamps) {
    let last: number | null = null;
    try {
      last = stamps.read(name);
    } catch (err) {
      error(`[job:${name}] could not read run stamp; running on the boot schedule`, err);
    }
    const bootNow = clock.now();
    if (last !== null && Number.isFinite(last) && usableStampMs(last, bootNow) === null) {
      warn(
        `[job:${name}] run stamp ${new Date(last).toISOString()} is ahead of now; ignoring it and running on the boot schedule`
      );
      last = null;
    }
    const delay = bootDelayMs(initialDelayMs ?? intervalMs, last, intervalMs, bootNow);
    if (last !== null && delay > (initialDelayMs ?? intervalMs)) {
      info(
        `[job:${name}] last run ${Math.round((bootNow - last) / 60000)}min ago; next in ${Math.round(delay / 60000)}min`
      );
    }
    let interval: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    const initial = clock.setTimeout(() => {
      if (stopped) return;
      safeTick();
      interval = clock.setInterval(() => safeTick(), intervalMs);
    }, delay);

    const baseDelay = initialDelayMs ?? intervalMs;
    const resume = opts.resume;
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    if (resume && last !== null && delay > baseDelay) {
      const nextRunAt = bootNow + delay;
      const ask = () => {
        resumeTimer = null;
        if (stopped || clock.now() + resume.minLeadMs > nextRunAt) return;
        let verdict: ResumeVerdict = "none";
        try {
          verdict = resume.check();
        } catch (err) {
          error(`[job:${name}] could not tell whether the last run was cut`, err);
        }
        if (verdict === "wait") {
          resumeTimer = clock.setTimeout(ask, resume.recheckMs);
        } else if (verdict === "resume") {
          info(`[job:${name}] last run was cut short; finishing it now`);
          safeTick(nextRunAt);
        }
      };
      resumeTimer = clock.setTimeout(ask, baseDelay);
    }
    return {
      tick: () => tick(),
      stop: () => {
        stopped = true;
        clock.clearTimeout(initial);
        if (resumeTimer !== null) clock.clearTimeout(resumeTimer);
        if (interval !== null) clock.clearInterval(interval);
      },
    };
  }

  const interval = clock.setInterval(() => safeTick(), intervalMs);
  const initial =
    initialDelayMs !== undefined ? clock.setTimeout(() => safeTick(), initialDelayMs) : null;

  return {
    tick: () => tick(),
    stop: () => {
      clock.clearInterval(interval);
      if (initial !== null) clock.clearTimeout(initial);
    },
  };
}

export type BreakerOutcome = "success" | "failure" | "neutral";

export interface OutageBreaker {
  /** Call after selecting work for a tick; true = sit this tick out. */
  shouldSkip(): boolean;
  /** Feed each run's outcome; returns true the moment the breaker trips.
   * "neutral" = the run never reached the vendor — streak untouched. */
  record(outcome: BreakerOutcome): boolean;
}

/**
 * Tick-count breaker for vendor outages: after `threshold` consecutive
 * failures, skip the next `skipTicks` consults. Distinct from flight-updater's
 * wall-clock circuit breaker (30-min reset, shared across two call paths).
 */
export function createOutageBreaker(threshold: number, skipTicks: number): OutageBreaker {
  let failures = 0;
  let skipRemaining = 0;
  return {
    shouldSkip(): boolean {
      if (skipRemaining > 0) {
        skipRemaining--;
        return true;
      }
      return false;
    },
    record(outcome: BreakerOutcome): boolean {
      if (outcome === "failure") {
        failures++;
        if (failures >= threshold) {
          failures = 0;
          skipRemaining = skipTicks;
          return true;
        }
      } else if (outcome === "success") {
        failures = 0;
      }
      return false;
    },
  };
}
