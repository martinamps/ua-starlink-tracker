/**
 * The in-process caches the request path keeps: a synchronous TTL memo, its
 * stale-while-revalidate twin, and a promise cache whose entries live as long
 * as their outcome deserves. One clock for all three: unix seconds, passed as
 * `nowSec` so a test's injected clock and the TTL compare share a timebase.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { unixNow } from "../database/sql/windows";

interface MemoOptions {
  ttlSec: number;
  /** Past this many entries a write first sweeps the expired ones. */
  maxEntries: number;
}

/**
 * A synchronous value memo. A key recomputes once its entry is `ttlSec` old.
 * `warm` recomputes a key that is missing or will expire within `withinSec`,
 * so a timer can pay for the rebuild before a request finds the entry
 * expired; it says whether it did. `due` asks the same and recomputes nothing,
 * for a rebuild done in steps and handed to `warm` once it is whole.
 */
export function memo<T>(opts: MemoOptions) {
  const entries = new Map<string, { value: T; at: number }>();
  const put = (key: string, value: T, nowSec: number) => {
    if (entries.size >= opts.maxEntries) {
      for (const [k, e] of entries) if (nowSec - e.at >= opts.ttlSec) entries.delete(k);
    }
    entries.set(key, { value, at: nowSec });
  };
  const read = (key: string, compute: () => T, nowSec = unixNow()): T => {
    const hit = entries.get(key);
    if (hit && nowSec - hit.at < opts.ttlSec) return hit.value;
    const value = compute();
    put(key, value, nowSec);
    return value;
  };
  const due = (key: string, withinSec: number, nowSec = unixNow()): boolean => {
    const hit = entries.get(key);
    return !hit || nowSec - hit.at >= opts.ttlSec - withinSec;
  };
  const warm = (key: string, compute: () => T, withinSec: number, nowSec = unixNow()): boolean => {
    if (!due(key, withinSec, nowSec)) return false;
    put(key, compute(), nowSec);
    return true;
  };
  return Object.assign(read, { warm, due });
}

/**
 * A TTL cache with a hard ceiling: at `maxEntries` a write evicts the entry
 * read longest ago, expired or not. For values a caller's URL can mint (drawn
 * pictures), where `memo`'s sweep-the-expired bound would let a crawler that
 * outruns the TTL grow the map without limit.
 */
export function lruCache<T>(opts: MemoOptions) {
  const entries = new Map<string, { value: T; at: number }>();
  return {
    get(key: string, nowSec = unixNow()): T | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      if (nowSec - hit.at >= opts.ttlSec) return undefined;
      // Re-insert: a Map iterates in insertion order, so the first key is
      // always the one read longest ago.
      entries.set(key, hit);
      return hit.value;
    },
    set(key: string, value: T, nowSec = unixNow()): void {
      entries.delete(key);
      while (entries.size >= opts.maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      if (opts.maxEntries > 0) entries.set(key, { value, at: nowSec });
    },
    get size(): number {
      return entries.size;
    },
  };
}

/**
 * Stale-while-revalidate, single-flight: a cold key computes inline; an
 * expired one is served as-is while one rebuild runs after the response. A
 * failed rebuild keeps the stale value and lets the next request retry.
 */
export function memoStale<T>(opts: {
  ttlSec: number;
  onError?: (key: string, err: unknown) => void;
}) {
  const entries = new Map<string, { value: T; at: number; refreshing: boolean }>();
  return (key: string, compute: () => T, nowSec = unixNow()): T => {
    const hit = entries.get(key);
    if (!hit) {
      const value = compute();
      entries.set(key, { value, at: nowSec, refreshing: false });
      return value;
    }
    if (nowSec - hit.at >= opts.ttlSec && !hit.refreshing) {
      hit.refreshing = true;
      setTimeout(() => {
        try {
          entries.set(key, { value: compute(), at: unixNow(), refreshing: false });
        } catch (err) {
          hit.refreshing = false;
          opts.onError?.(key, err);
        }
      }, 0);
    }
    return hit.value;
  };
}

/**
 * One `make()` per owner object, released with it: per-app caches keyed on
 * something the app holds (its reader factory) so two apps in one process —
 * tests, mainly — never share entries.
 */
export function perOwner<O extends object, V>(make: () => V): (owner: O) => V {
  const byOwner = new WeakMap<O, V>();
  return (owner) => {
    let v = byOwner.get(owner);
    if (v === undefined) {
      v = make();
      byOwner.set(owner, v);
    }
    return v;
  };
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Keyed in-flight promises: concurrent callers share one fetch, and once it
 * settles `ttlFor` sets how long its outcome is replayed (0 evicts). A
 * rejection is always handled here, so a cached promise never surfaces as an
 * unhandled rejection.
 */
export function memoPromise<T>(opts: MemoOptions) {
  interface Entry {
    promise: Promise<T>;
    at: number;
    ttl: number;
  }
  const entries = new Map<string, Entry>();

  return {
    get(key: string, nowSec: number): Promise<T> | undefined {
      const e = entries.get(key);
      return e && nowSec - e.at < e.ttl ? e.promise : undefined;
    },

    set(
      key: string,
      promise: Promise<T>,
      nowSec: number,
      ttlFor: (s: Settled<T>) => number = () => opts.ttlSec
    ): void {
      if (entries.size > opts.maxEntries) {
        for (const [k, e] of entries) if (nowSec - e.at >= e.ttl) entries.delete(k);
      }
      const entry: Entry = { promise, at: nowSec, ttl: opts.ttlSec };
      entries.set(key, entry);
      const settle = (s: Settled<T>) => {
        if (entries.get(key) !== entry) return;
        // A throwing ttlFor would reject the handler chain unobserved; an
        // outcome we cannot price is not replayed.
        try {
          entry.ttl = ttlFor(s);
        } catch {
          entry.ttl = 0;
        }
        if (entry.ttl <= 0) entries.delete(key);
      };
      promise.then(
        (value) => settle({ ok: true, value }),
        (error) => settle({ ok: false, error })
      );
    },

    clear(): void {
      entries.clear();
    },
  };
}

const requestScope = new AsyncLocalStorage<WeakMap<object, Map<string, unknown>>>();

/**
 * Runs one read-only request with its own memo for `requestMemo`. A page that
 * asks the same question several times (the hub's per-airline rows, its
 * compare links and its stat sentence each read every airline's stats) reads
 * the database once, and nothing outlives the response.
 */
export function withRequestMemo<T>(run: () => T): T {
  return requestScope.run(new WeakMap(), run);
}

/**
 * `compute()` once per owner and key inside a `withRequestMemo` run; outside
 * one (jobs, scripts, writes) it always computes. The owner is the database
 * handle, so two apps in one process never share an answer.
 */
export function requestMemo<T>(owner: object, key: string, compute: () => T): T {
  const scope = requestScope.getStore();
  if (!scope) return compute();
  let entries = scope.get(owner);
  if (!entries) {
    entries = new Map();
    scope.set(owner, entries);
  }
  if (entries.has(key)) return entries.get(key) as T;
  const value = compute();
  entries.set(key, value);
  return value;
}
