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
 * On /fleet the replay also starts once on its own, so a reader who never
 * presses Play still sees the rollout move: when the hangar's squares have
 * been on the screen (HANGAR_SEEN_PX of them) for AUTO_DWELL_MS, and only where
 * reduced motion is not asked for, the page did not open at the replay's
 * own address (which waits for Play, as its link preview promises), nothing
 * on the bar has been touched, and this browser has not played it in the
 * last AUTO_AGAIN_MS. Pause and the slider stop it like any play, and so
 * does keyboard focus arriving anywhere in the bar, as a carousel stops: a
 * reader at the controls never has one change under them, and focus there
 * before the start means it never begins. It says nothing to a screen reader
 * while it runs, and, untouched, it holds on today's frame for
 * AUTO_SETTLE_MS and hands the hangar back as it was, with Replay on the
 * button. It is counted apart from a pressed Play.
 *
 * Unasked, it moves nothing on the page: the bar keeps the lines it has at
 * rest, and each type's heading keeps today's figure, so the squares under
 * them hold still. Done, the import line and the headings' running counts,
 * which at large text can each add a line, wait until the reader takes the
 * replay over; an import's day is named on the date's own line instead, in
 * fewer words where the full ones would be cut off.
 *
 * A data import (the days /install-rate draws as one) is marked, not played
 * as a day's installs: Play holds on its frame with a label saying what it
 * is, its squares light without the pop, and every frame before it says one
 * is still to come, since those counts are short by the aircraft it adds.
 */
import { fmt, monthDay, shortDate } from "../components/ui/format";
import { HANGAR_ID, HANGAR_SEEN_PX, countHangarReplay } from "./view-count";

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

/** The squares stand in view this long before the replay starts on its own,
 * so a page scrolled past them doesn't set it off. */
export const AUTO_DWELL_MS = 700;
/** A replay that began on its own stands on today's frame this long before
 * the hangar is handed back. */
export const AUTO_SETTLE_MS = 1_800;
/** A browser that played the replay, by Play or on its own, isn't shown it
 * unasked again for this long: a regular reader comes for today's hangar. */
export const AUTO_AGAIN_MS = 30 * 86_400_000;
/** Where this browser keeps when it last played the replay: a time, kept on
 * this device only and never sent. */
export const AUTO_SEEN_KEY = "hangar-replay-played";

const DAY_MS = 86_400_000;
const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

/** Whole days from `from` to `to`. */
export const spanDays = (from: string, to: string) =>
  Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

/** The date `offset` days after `from`, as the page writes a date. */
export const replayDate = (from: string, offset: number) =>
  shortDate((dayMs(from) + offset * DAY_MS) / 1000);

/** An import's day on the date's own line, longest first: the bar writes the
 * first that fits on one line. */
export const importDateLines = (from: string, offset: number): string[] => [
  `${replayDate(from, offset)} · data import`,
  `${replayDate(from, offset)} · import`,
  `${monthDay((dayMs(from) + offset * DAY_MS) / 1000)} · import`,
];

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

/**
 * Whether the replay may start on its own on this page: never with reduced
 * motion, on the replay's own address (a cue), or in a browser that played it
 * less than AUTO_AGAIN_MS ago. `lastPlayed` is the stored time, or null.
 */
export function mayStartOnItsOwn(o: {
  reducedMotion: boolean;
  cue: number | null;
  lastPlayed: number | null;
  now: number;
}): boolean {
  if (o.reducedMotion || o.cue !== null) return false;
  if (o.lastPlayed === null || !Number.isFinite(o.lastPlayed)) return true;
  // A time ahead of the clock (a clock set back) is no reason to hold off forever.
  return o.lastPlayed > o.now || o.now - o.lastPlayed >= AUTO_AGAIN_MS;
}

function store(): Storage | null {
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function lastPlayed(): number | null {
  try {
    const raw = store()?.getItem(AUTO_SEEN_KEY);
    return raw ? Number(raw) : null;
  } catch {
    return null;
  }
}

function notePlayed(): void {
  try {
    store()?.setItem(AUTO_SEEN_KEY, String(Date.now()));
  } catch {
    // A browser that can't keep it shows the replay unasked again next time.
  }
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
  // The replay that is running began on its own and nobody has touched it.
  let auto = false;
  let autoEnded = false;
  let autoStopped = false;
  // Anything done to the bar: after that the replay never starts on its own.
  let touched = false;
  let settle: number | undefined;

  const dateText = (d: number) => (d >= last ? "Today" : replayDate(data.from, d));
  // Today's figure is the hangar's; a past frame's is what was listed by then.
  const nounText = (d: number) => (d >= last ? "with Starlink" : "listed");
  const noteText = (d: number) => (d >= last ? "" : importNote(data.from, data.imports, d));
  // Unasked, the import's day is named where the date is, not on a line of
  // its own, in the most words that fit: a cut-off label explains nothing.
  const writeDate = (d: number) => {
    if (!(auto && importDays.has(d) && d < last)) {
      date.textContent = dateText(d);
      return;
    }
    for (const line of importDateLines(data.from, d)) {
      date.textContent = line;
      if (date.scrollWidth <= date.clientWidth) return;
    }
  };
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
    writeDate(at);
    if (noun) noun.textContent = nounText(at);
    const note = noteText(at);
    if (flag) {
      flag.textContent = note;
      flag.hidden = note === "" || auto;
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
    if (settle !== undefined) clearTimeout(settle);
    frame = undefined;
    timer = undefined;
    settle = undefined;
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

  // A visitor's own act on the bar: an unasked replay that was running is
  // theirs from here on, and counted as stopped.
  const takeOver = () => {
    touched = true;
    if (!auto) return;
    auto = false;
    grid.classList.remove("replay-unasked");
    if (!autoStopped) {
      autoStopped = true;
      countHangarReplay("autostop");
    }
    // Theirs now, so the bar shows all it shows a pressed Play.
    done.hidden = false;
    draw(day);
  };

  const reachedEnd = () => {
    stop();
    draw(end);
    setButton("replay");
    if (auto) {
      auto = false;
      if (!autoEnded) {
        autoEnded = true;
        countHangarReplay("autoend");
      }
      // Today's frame, held a moment, then the hangar as the page drew it.
      // Keyboard focus stops the run and Done waits for a reader's act, so
      // focus should never be on Done here; were it, it goes to Play rather
      // than falling to the page as Done is hidden.
      settle = window.setTimeout(() => {
        settle = undefined;
        exit(document.activeElement === done);
        setButton("replay");
      }, AUTO_SETTLE_MS);
      return;
    }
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
  const start = (unasked = false) => {
    stop();
    enter();
    auto = unasked;
    grid.classList.toggle("replay-unasked", unasked);
    done.hidden = unasked;
    if (day >= end) draw(restart);
    if (unasked) countHangarReplay("auto");
    else if (!started && (day === 0 || (cue !== null && day === cue))) {
      started = true;
      countHangarReplay(cue !== null ? "linked" : "started");
    }
    notePlayed();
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
        if (!auto) say();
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

  const exit = (focus = true) => {
    stop();
    for (const el of order) el.classList.remove("replay-lit");
    grid.classList.remove("replaying", "replay-unasked");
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
    if (focus) play.focus();
  };

  play.addEventListener("click", () => {
    takeOver();
    if (playing()) pause();
    else start();
  });
  done.addEventListener("click", () => {
    takeOver();
    exit();
  });
  scrub.addEventListener("input", () => {
    takeOver();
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

  if (
    typeof IntersectionObserver === "undefined" ||
    !mayStartOnItsOwn({ reducedMotion: calm(), cue, lastPlayed: lastPlayed(), now: Date.now() })
  ) {
    return;
  }
  // Started once the squares have stood in view for AUTO_DWELL_MS on a
  // visible tab; a tab in the background waits until it is brought forward.
  let inView = false;
  let wait: number | undefined;
  const arm = () => {
    if (wait !== undefined || !inView) return;
    wait = window.setTimeout(() => {
      wait = undefined;
      if (touched || calm() || root.contains(document.activeElement)) {
        seen.disconnect();
        return;
      }
      if (!inView) return;
      if (document.visibilityState !== "visible") {
        document.addEventListener("visibilitychange", arm, { once: true });
        return;
      }
      seen.disconnect();
      start(true);
    }, AUTO_DWELL_MS);
  };
  const seen = new IntersectionObserver(
    (entries) => {
      inView = entries.some((e) => e.isIntersecting);
      if (touched) seen.disconnect();
      else if (inView) arm();
      else if (wait !== undefined) {
        clearTimeout(wait);
        wait = undefined;
      }
    },
    // In view by the rule that counts the hangar as on a screen, so a start
    // on its own and fleet_page.view's part:hangar count the same readers.
    { rootMargin: `0px 0px -${HANGAR_SEEN_PX}px 0px` }
  );
  seen.observe(grid);

  // Focus in the bar is a reader at the controls. Before the start, any
  // focus is a touch. During an unasked run, keyboard focus stops it where
  // it is, counted as stopped; a press or a tap focuses too, but its own
  // click or input already takes the run over, and pausing here first would
  // turn that press of Pause into one of Play.
  root.addEventListener("focusin", (e) => {
    if (auto) {
      if (keyboardFocus(e.target)) {
        takeOver();
        pause();
      }
      return;
    }
    touched = true;
    if (wait !== undefined) clearTimeout(wait);
    wait = undefined;
    seen.disconnect();
  });
}

function keyboardFocus(el: EventTarget | null): boolean {
  try {
    return el instanceof Element && el.matches(":focus-visible");
  } catch {
    // A browser without :focus-visible keeps the run going, as it did.
    return false;
  }
}
