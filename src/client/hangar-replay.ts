/**
 * The hangar's replay of the rollout on United's /fleet: every square starts
 * unlit, and each Starlink aircraft lights on the day this tracker first
 * listed it, with the date and the running count beside the Play button,
 * ending on today's count (on Dec 31's, where the replay's address plays the
 * year just ended). The page draws the control hidden, with the days
 * in a data block (components/fleet/replay.tsx); this shows it, so a reader
 * with no script never meets a button that does nothing.
 *
 * With reduced motion asked for, Play steps a month at a time with no pop on
 * the squares, and the slider still reaches any day.
 *
 * A data import (the days /install-rate draws as one) is marked, not played
 * as a day's installs: Play holds on its frame with a label saying what it
 * is, its squares light without the pop, and every frame before it says one
 * is still to come, since those counts are short by the aircraft it adds.
 */
import { fmt, shortDate } from "../components/ui/format";
import { HANGAR_ID, countHangarReplay } from "./view-count";

/** The page's data block for the replay. */
export const HANGAR_REPLAY_DATA_ID = "hangar-replay-data";

/** The replay's own address: /fleet, opened on the hangar, ready to play the
 * year, with a link preview of the year's counts. One address, not a family. */
export const REPLAY_PATH = "/fleet/replay";

export interface HangarReplayData {
  /** The first listing day, YYYY-MM-DD (UTC): the replay's first frame, with
   * that day's aircraft lit. */
  from: string;
  /** Today, YYYY-MM-DD (UTC): the last frame, today's count. */
  to: string;
  /** Days after `from`, ascending, each with the tails first listed that day,
   * space-separated. Tails with no listing day are on `to`'s. */
  days: Array<[day: number, tails: string]>;
  /** How many of those tails had no listing day. */
  undated: number;
  /** Data import days, as days after `from`, ascending, each with how many of
   * the replay's aircraft it listed. */
  imports: Array<[day: number, aircraft: number]>;
  /** Set only on the replay's own address (/fleet/replay): the day the page
   * opens on, ready for Play, and the day Replay starts over from, as days
   * after `from`. */
  cue?: number;
  /** Set only on the replay's own address while it plays the year just ended
   * (January): the frame Play ends on, Dec 31, as days after `from`, so the
   * bar ends on the count the link preview states. The slider still reaches today. */
  stop?: number;
}

/** About as long as a short clip: the whole span, played through, in this many ms. */
export const REPLAY_MS = 14_000;
/** Reduced motion: one month a step, this far apart. */
export const STEP_MS = 900;
/** More squares than this lit by one draw (a slider jump) light without the
 * pop: a hundred popping at once is a flash, not a rollout. */
export const QUIET_OVER = 24;
/** Play stands this long on an import's frame, so its label can be read. */
export const IMPORT_HOLD_MS = 2_400;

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

/**
 * What the bar says beside a frame's date about the imports: on an import's
 * day, what it is; before the next one, that it is still to come. "" after
 * the last.
 */
export function importNote(
  from: string,
  imports: HangarReplayData["imports"],
  day: number
): string {
  const on = imports.find(([d]) => d === day);
  if (on) return `Data import: ${fmt(on[1])} listed at once, fitted earlier`;
  const next = imports.find(([d]) => d > day);
  return next ? `${fmt(next[1])} more come in a data import on ${replayDate(from, next[0])}` : "";
}

/** The first import day after `day` and no later than `to`, else null. */
export function importBetween(
  imports: HangarReplayData["imports"],
  day: number,
  to: number
): number | null {
  const hit = imports.find(([d]) => d > day && d <= to);
  return hit ? hit[0] : null;
}

/** The frame Play ends on: the data's stop where it lies inside the span, else today's. */
export function playEnd(data: HangarReplayData): number {
  const last = spanDays(data.from, data.to);
  const stop = data.stop;
  return typeof stop === "number" && Number.isInteger(stop) && stop > 0 && stop < last
    ? stop
    : last;
}

function readData(): HangarReplayData | null {
  const el = document.getElementById(HANGAR_REPLAY_DATA_ID);
  if (!el?.textContent) return null;
  try {
    const data = JSON.parse(el.textContent) as HangarReplayData;
    if (!Array.isArray(data.days) || !(spanDays(data.from, data.to) > 0)) return null;
    return { ...data, imports: Array.isArray(data.imports) ? data.imports : [] };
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
  const noun = root.querySelector<HTMLElement>(".js-replay-noun");
  const flag = root.querySelector<HTMLElement>(".js-replay-import");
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
  const importDays = new Set(data.imports.map(([d]) => d));
  for (const [day, tails] of data.days) {
    for (const tail of tails.split(" ")) {
      const sq = byTail.get(tail);
      if (!sq) continue;
      if (importDays.has(day)) sq.el.classList.add("replay-imported");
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
  const end = playEnd(data);
  const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let day = last;
  let shown = 0;
  let replaying = false;
  let timer: number | undefined;
  let frame: number | undefined;
  let started = false;
  let finished = false;

  const dateText = (d: number) => (d >= last ? "Today" : replayDate(data.from, d));
  // Today's figure is the hangar's; a past frame's is what was listed by then.
  const nounText = (d: number) => (d >= last ? "with Starlink" : "listed");
  const noteText = (d: number) => (d >= last ? "" : importNote(data.from, data.imports, d));
  const say = () => {
    const d = Math.floor(day);
    const note = noteText(d);
    status.textContent = `${dateText(d)}: ${fmt(shown)} aircraft ${nounText(d)}.${note ? ` ${note}.` : ""}`;
  };
  const setButton = (state: "play" | "pause" | "replay") => {
    glyph.textContent = state === "pause" ? "❚❚" : state === "replay" ? "↺" : "▶";
    label.textContent = state === "pause" ? "Pause" : state === "replay" ? "Replay" : "Play";
  };

  const draw = (d: number) => {
    day = Math.max(0, Math.min(last, d));
    const k = litThrough(dayAt, Math.floor(day));
    const moved = new Set<number>();
    const quiet = k - shown > QUIET_OVER;
    while (shown < k) {
      famLit[famOf[shown]]++;
      moved.add(famOf[shown]);
      order[shown].classList.toggle("replay-quiet", quiet);
      order[shown++].classList.add("replay-lit");
    }
    while (shown > k) {
      order[--shown].classList.remove("replay-lit");
      famLit[famOf[shown]]--;
      moved.add(famOf[shown]);
    }
    for (const f of moved) famFigure(f);
    const at = Math.floor(day);
    count.textContent = fmt(shown);
    date.textContent = dateText(at);
    if (noun) noun.textContent = nounText(at);
    const note = noteText(at);
    if (flag) {
      flag.textContent = note;
      flag.hidden = note === "";
      flag.classList.toggle("is-import", importDays.has(at));
    }
    scrub.value = String(at);
    scrub.setAttribute(
      "aria-valuetext",
      `${dateText(at)}, ${fmt(shown)} aircraft${note ? `. ${note}` : ""}`
    );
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
    draw(end);
    setButton("replay");
    say();
    if (!finished) {
      finished = true;
      countHangarReplay("finished");
    }
  };

  // Opened from the replay's own address: its first play counts apart, from
  // the cue or from the first day, so plays that shared links bring can be
  // told from the rest.
  const cue = typeof data.cue === "number" && data.cue >= 0 && data.cue < last ? data.cue : null;
  // Replay starts over on the frame the page opened ready to play: the
  // address plays one year, so a second run tells the same Jan 1 → end story
  // as the first and as the link preview. The slider still reaches back.
  const restart = cue ?? 0;
  const start = () => {
    enter();
    if (day >= end) draw(restart);
    if (!started && (day === 0 || (cue !== null && day === cue))) {
      started = true;
      countHangarReplay(cue !== null ? "linked" : "started");
    }
    setButton("pause");
    if (calm()) {
      // The first day's frame stands a step before the first month moves; an
      // import's day is a step of its own, so its label is shown.
      timer = window.setInterval(() => {
        const at = Math.floor(day);
        const month = nextMonth(data.from, at, end);
        const next = importBetween(data.imports, at, month) ?? month;
        if (next >= end) reachedEnd();
        else draw(next);
      }, STEP_MS);
      return;
    }
    const msPerDay = REPLAY_MS / last;
    let prev: number | undefined;
    let holdUntil = 0;
    const tick = (now: number) => {
      // A tab in the background pauses frames; time away is not played.
      const dt = prev === undefined ? 0 : Math.min(now - prev, 100);
      prev = now;
      if (now < holdUntil) {
        frame = requestAnimationFrame(tick);
        return;
      }
      let next = day + dt / msPerDay;
      // Stop on an import's day rather than run through it in a frame.
      const held = importBetween(data.imports, Math.floor(day), Math.floor(Math.min(next, end)));
      if (held !== null) {
        next = held;
        holdUntil = now + IMPORT_HOLD_MS;
        draw(next);
        say();
        frame = requestAnimationFrame(tick);
        return;
      }
      if (next >= end) {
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
    setButton(day >= end ? "replay" : "play");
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
    if (noun) noun.textContent = nounText(last);
    if (flag) flag.hidden = true;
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
    setButton(day >= end ? "replay" : "play");
  });
  scrub.addEventListener("change", say);

  shown = order.length;
  count.textContent = fmt(shown);
  root.hidden = false;
  if (note) note.hidden = false;

  // The replay's address opens on the year's first frame with Play in view,
  // and waits: nothing moves until the visitor presses it.
  if (cue !== null) {
    enter();
    draw(cue);
    setButton("play");
    say();
    document.getElementById(HANGAR_ID)?.scrollIntoView({ block: "start" });
  }
}
