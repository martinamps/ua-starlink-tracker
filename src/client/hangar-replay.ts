/**
 * The hangar's replay of the rollout on United's /fleet: every square starts
 * unlit, and each Starlink aircraft lights on the day this tracker first
 * listed it, with the date and the running count beside the Play button,
 * ending on today's count. The page draws the control hidden, with the days
 * in a data block (components/fleet/replay.tsx); this shows it, so a reader
 * with no script never meets a button that does nothing.
 *
 * With reduced motion asked for, Play steps a month at a time with no pop on
 * the squares, and the slider still reaches any day.
 */
import { fmt, shortDate } from "../components/ui/format";
import { HANGAR_ID, countHangarReplay } from "./view-count";

/** The page's data block for the replay. */
export const HANGAR_REPLAY_DATA_ID = "hangar-replay-data";

export interface HangarReplayData {
  /** The first listing day, YYYY-MM-DD (UTC): the replay's first frame, all unlit. */
  from: string;
  /** Today, YYYY-MM-DD (UTC): the last frame, today's count. */
  to: string;
  /** Days after `from`, ascending, each with the tails first listed that day,
   * space-separated. Tails with no listing day are on `to`'s. */
  days: Array<[day: number, tails: string]>;
  /** How many of those tails had no listing day. */
  undated: number;
}

/** About as long as a short clip: the whole span, played through, in this many ms. */
export const REPLAY_MS = 14_000;
/** Reduced motion: one month a step, this far apart. */
export const STEP_MS = 900;

const DAY_MS = 86_400_000;
const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

/** Whole days from `from` to `to`. */
export const spanDays = (from: string, to: string) =>
  Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

/** The date `offset` days after `from`, as the page writes a date. */
export const replayDate = (from: string, offset: number) =>
  shortDate((dayMs(from) + offset * DAY_MS) / 1000);

/** How many of the ascending `dayAt` fall on or before `day`. */
export function litThrough(dayAt: readonly number[], day: number): number {
  let lo = 0;
  let hi = dayAt.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dayAt[mid] <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The reduced-motion step after `offset`: the first day of the next month, or `last`. */
export function nextMonth(from: string, offset: number, last: number): number {
  const d = new Date(dayMs(from) + offset * DAY_MS);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return Math.min(last, Math.round((next - dayMs(from)) / DAY_MS));
}

function readData(): HangarReplayData | null {
  const el = document.getElementById(HANGAR_REPLAY_DATA_ID);
  if (!el?.textContent) return null;
  try {
    const data = JSON.parse(el.textContent) as HangarReplayData;
    return Array.isArray(data.days) && spanDays(data.from, data.to) > 0 ? data : null;
  } catch {
    return null;
  }
}

export function initHangarReplay(): void {
  const root = document.querySelector<HTMLElement>(".js-replay");
  const grid = document.querySelector<HTMLElement>(`#${HANGAR_ID} .fam-container`);
  const data = readData();
  if (!root || !grid || !data) return;
  const play = root.querySelector<HTMLButtonElement>(".js-replay-play");
  const done = root.querySelector<HTMLButtonElement>(".js-replay-done");
  const scrub = root.querySelector<HTMLInputElement>(".js-replay-scrub");
  const label = root.querySelector<HTMLElement>(".js-replay-label");
  const glyph = root.querySelector<HTMLElement>(".js-replay-glyph");
  const count = root.querySelector<HTMLElement>(".js-replay-count");
  const date = root.querySelector<HTMLElement>(".js-replay-date");
  const status = root.querySelector<HTMLElement>(".js-replay-status");
  if (!play || !done || !scrub || !label || !glyph || !count || !date || !status) return;

  const note = document.querySelector<HTMLElement>(".js-replay-note");

  // Each square by tail, with its type's block: the block's running count
  // stands in for today's figure while the replay plays.
  const byTail = new Map<string, { el: HTMLElement; fam: number }>();
  const famText: Array<HTMLElement | null> = [];
  const famTotal: number[] = [];
  for (const block of grid.querySelectorAll<HTMLElement>(".fam-grid")) {
    const fam = famText.length;
    const squares = block.querySelectorAll<HTMLAnchorElement>(":scope > a");
    famText.push(block.parentElement?.parentElement?.querySelector(".js-fam-replay") ?? null);
    famTotal.push(squares.length);
    for (const a of squares) {
      const href = a.getAttribute("href") ?? "";
      const at = href.indexOf("#t-");
      if (at >= 0) byTail.set(href.slice(at + 3), { el: a, fam });
    }
  }
  const famLit = famTotal.map(() => 0);
  // Squares in the order they light, the day each does, and its block.
  const order: HTMLElement[] = [];
  const famOf: number[] = [];
  const dayAt: number[] = [];
  for (const [day, tails] of data.days) {
    for (const tail of tails.split(" ")) {
      const sq = byTail.get(tail);
      if (!sq) continue;
      order.push(sq.el);
      famOf.push(sq.fam);
      dayAt.push(day);
    }
  }
  if (order.length === 0) return;
  const famFigure = (f: number) => {
    const el = famText[f];
    if (el) el.textContent = `${fmt(famLit[f])}/${fmt(famTotal[f])}`;
  };

  const last = spanDays(data.from, data.to);
  const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let day = last;
  let shown = 0;
  let replaying = false;
  let timer: number | undefined;
  let frame: number | undefined;
  let started = false;
  let finished = false;

  const dateText = (d: number) => (d >= last ? "Today" : replayDate(data.from, d));
  const say = () => {
    status.textContent = `${dateText(day)}: ${fmt(shown)} aircraft with Starlink.`;
  };
  const setButton = (state: "play" | "pause" | "replay") => {
    glyph.textContent = state === "pause" ? "❚❚" : state === "replay" ? "↺" : "▶";
    label.textContent = state === "pause" ? "Pause" : state === "replay" ? "Replay" : "Play";
  };

  const draw = (d: number) => {
    day = Math.max(0, Math.min(last, d));
    const k = litThrough(dayAt, Math.floor(day));
    const moved = new Set<number>();
    while (shown < k) {
      famLit[famOf[shown]]++;
      moved.add(famOf[shown]);
      order[shown++].classList.add("replay-lit");
    }
    while (shown > k) {
      order[--shown].classList.remove("replay-lit");
      famLit[famOf[shown]]--;
      moved.add(famOf[shown]);
    }
    for (const f of moved) famFigure(f);
    count.textContent = fmt(shown);
    date.textContent = dateText(Math.floor(day));
    scrub.value = String(Math.floor(day));
    scrub.setAttribute("aria-valuetext", `${dateText(Math.floor(day))}, ${fmt(shown)} aircraft`);
  };

  const stop = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (timer !== undefined) clearInterval(timer);
    frame = undefined;
    timer = undefined;
  };
  const playing = () => frame !== undefined || timer !== undefined;

  const enter = () => {
    if (replaying) return;
    replaying = true;
    shown = 0;
    famLit.fill(0);
    famTotal.forEach((_, f) => famFigure(f));
    grid.classList.add("replaying");
    done.hidden = false;
  };

  const reachedEnd = () => {
    stop();
    draw(last);
    setButton("replay");
    say();
    if (!finished) {
      finished = true;
      countHangarReplay("finished");
    }
  };

  const start = () => {
    enter();
    if (day >= last) draw(0);
    if (day === 0 && !started) {
      started = true;
      countHangarReplay("started");
    }
    setButton("pause");
    if (calm()) {
      // The first day's frame stands a step before the first month moves.
      timer = window.setInterval(() => {
        const next = nextMonth(data.from, Math.floor(day), last);
        if (next >= last) reachedEnd();
        else draw(next);
      }, STEP_MS);
      return;
    }
    const msPerDay = REPLAY_MS / last;
    let prev: number | undefined;
    const tick = (now: number) => {
      // A tab in the background pauses frames; time away is not played.
      const dt = prev === undefined ? 0 : Math.min(now - prev, 100);
      prev = now;
      const next = day + dt / msPerDay;
      if (next >= last) {
        reachedEnd();
        return;
      }
      draw(next);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  };

  const pause = () => {
    stop();
    setButton(day >= last ? "replay" : "play");
    say();
  };

  const exit = () => {
    stop();
    for (const el of order) el.classList.remove("replay-lit");
    grid.classList.remove("replaying");
    replaying = false;
    shown = order.length;
    day = last;
    count.textContent = fmt(order.length);
    date.textContent = dateText(last);
    scrub.value = String(last);
    done.hidden = true;
    setButton("play");
    play.focus();
  };

  play.addEventListener("click", () => (playing() ? pause() : start()));
  done.addEventListener("click", exit);
  scrub.addEventListener("input", () => {
    stop();
    enter();
    draw(Number(scrub.value));
    setButton(day >= last ? "replay" : "play");
  });
  scrub.addEventListener("change", say);

  shown = order.length;
  count.textContent = fmt(shown);
  root.hidden = false;
  if (note) note.hidden = false;
}
