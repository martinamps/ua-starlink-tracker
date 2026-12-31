/**
 * The "since your last visit" line (components/since-visit.tsx): how many
 * planes /newly-equipped added since this browser's previous visit.
 *
 * What a visit saw is kept in this browser's localStorage and nowhere else: no
 * cookie, no request, no count. A visit is page views less than VISIT_GAP_MS
 * apart, so moving from the homepage to /fleet is still the same visit and the
 * line keeps comparing with the one before it.
 *
 * The log dates its rows by day (a UTC day, as its "Found" dates read), so a
 * visit is kept as the server's day then and how many rows that day had. New
 * since then: every row on a later day, and the rows its own day gained. That
 * is a number a reader can count on the log, because the counts are the log's
 * own rows (database/install-days.ts). A visit older than the counts reach
 * gets no line rather than a wrong one.
 */
import { fmt, wholeDates, zonedMonthDay } from "../components/ui/format";

export const SINCE_VISIT_ID = "since-visit";
export const SINCE_KEY = "since_visit_v1";
export const VISIT_GAP_MS = 30 * 60 * 1000;

/** What one visit saw: the server's UTC day, that day's rows, and when (ms). */
export interface VisitMark {
  day: string;
  n: number;
  at: number;
}

export interface SinceState {
  /** The visit before this one, once there was one. */
  prev?: VisitMark;
  /** This visit, as of its latest page view. */
  cur: VisitMark;
  /** The latest page view (ms): a gap of VISIT_GAP_MS starts a new visit. */
  last: number;
}

export type SinceStore = Pick<Storage, "getItem" | "setItem">;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const isMark = (v: unknown): v is VisitMark => {
  const m = v as VisitMark | null;
  return (
    !!m &&
    typeof m === "object" &&
    typeof m.day === "string" &&
    DAY_RE.test(m.day) &&
    Number.isInteger(m.n) &&
    m.n >= 0 &&
    Number.isFinite(m.at)
  );
};

export function readState(raw: string | null): SinceState | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as SinceState;
    if (!s || !isMark(s.cur) || !Number.isFinite(s.last)) return null;
    return { ...(isMark(s.prev) ? { prev: s.prev } : {}), cur: s.cur, last: s.last };
  } catch {
    return null;
  }
}

/** "2026-12-15:3 2026-12-14:1" → day → rows. Malformed pairs are dropped. */
export function parseDays(attr: string | null | undefined): Map<string, number> {
  const days = new Map<string, number>();
  for (const pair of (attr ?? "").split(/\s+/)) {
    const [day, n] = pair.split(":");
    const count = Number(n);
    if (day && DAY_RE.test(day) && Number.isInteger(count) && count > 0) days.set(day, count);
  }
  return days;
}

/**
 * The state after a page view at `now`, and the visit to compare with (null on
 * a first visit). A page drawn earlier than the one this browser last saw (a
 * cached copy) never moves the mark back.
 */
export function visit(
  stored: SinceState | null,
  now: number,
  today: string,
  days: Map<string, number>
): { next: SinceState; compare: VisitMark | null } {
  const seen: VisitMark = { day: today, n: days.get(today) ?? 0, at: now };
  if (!stored) return { next: { cur: seen, last: now }, compare: null };
  const sameVisit = now >= stored.last && now - stored.last < VISIT_GAP_MS;
  const base = stored.cur;
  const cur =
    today < base.day || (today === base.day && seen.n < base.n) ? { ...base, at: now } : seen;
  if (sameVisit) {
    return {
      next: { ...(stored.prev ? { prev: stored.prev } : {}), cur, last: now },
      compare: stored.prev ?? null,
    };
  }
  return { next: { prev: stored.cur, cur, last: now }, compare: stored.cur };
}

/** Planes the log gained since `since`; null when the counts don't reach back to it. */
export function newSince(since: VisitMark, days: Map<string, number>, from: string): number | null {
  if (!DAY_RE.test(from) || since.day < from) return null;
  let n = Math.max(0, (days.get(since.day) ?? 0) - since.n);
  for (const [day, count] of days) if (day > since.day) n += count;
  return n;
}

/** The line's two parts: the linked count and when. */
export function sinceWords(
  n: number,
  sinceMs: number,
  nowMs: number,
  zone: string
): { count: string; when: string } {
  const then = zonedMonthDay(Math.floor(sinceMs / 1000), zone, Math.floor(nowMs / 1000));
  const today = zonedMonthDay(Math.floor(nowMs / 1000), zone, Math.floor(nowMs / 1000));
  return {
    count: `${fmt(n)} more ${n === 1 ? "plane" : "planes"} got Starlink`,
    when:
      then === today
        ? " since your last visit earlier today."
        : wholeDates(` since your last visit on ${then}.`),
  };
}

function browserStore(): SinceStore | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Fill the line in, or leave it hidden. Any storage failure leaves the page as it was. */
export function wireSinceVisit(
  store: SinceStore | null = browserStore(),
  now = Date.now(),
  zone = browserZone()
): void {
  const line = document.getElementById(SINCE_VISIT_ID);
  const today = line?.dataset.today;
  if (!line || !store || !today || !DAY_RE.test(today)) return;
  const days = parseDays(line.dataset.found);
  let compare: VisitMark | null;
  try {
    const step = visit(readState(store.getItem(SINCE_KEY)), now, today, days);
    store.setItem(SINCE_KEY, JSON.stringify(step.next));
    compare = step.compare;
  } catch {
    return;
  }
  const n = compare && newSince(compare, days, line.dataset.from ?? "");
  const count = line.querySelector<HTMLElement>("[data-since-count]");
  const when = line.querySelector<HTMLElement>("[data-since-when]");
  if (!compare || !n || !count || !when) return;
  const words = sinceWords(n, compare.at, now, zone);
  count.textContent = words.count;
  when.textContent = words.when;
  line.hidden = false;
}
