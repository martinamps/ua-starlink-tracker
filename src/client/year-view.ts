/**
 * The year page's play-back (/timeline/{YYYY}): a chart of the year that is
 * also its slider, and one small plane per aircraft in the fleet, by type,
 * which lights on the day we listed it with Starlink. The page draws the last
 * frame, so it reads as a picture with no script; this adds Play, the drag and
 * the plane under a finger or a pointer.
 *
 * Played, each new plane flies from the day on the chart to its stand, and the
 * run stands a moment on the days that made the year. With reduced motion
 * asked for nothing flies and Play steps a month at a time. The page plays
 * once on its own when the view has stood on the screen for AUTO_DWELL_MS;
 * Pause, a drag, a tap on the planes or keyboard focus in the bar ends that.
 *
 * The geometry is shared with the page (components/timeline-year-page.tsx) and
 * the share picture (share/card.ts), so all three draw one frame one way.
 */
import { fmt, shortDate } from "../components/ui/format";

export const YEAR_DATA_ID = "year-data";

/** Side of a plane's stand, in the drawing's own units. */
export const STAND = 10;

/** Stands in a row: fewer for bigger planes, so they are drawn bigger. */
export const STANDS_ACROSS = { regional: 46, narrowbody: 42, widebody: 32 } as const;
export type YearBody = keyof typeof STANDS_ACROSS;

/** A plane from above, nose up, on a STAND by STAND square: x, y, … */
export const PLANE: readonly number[] = [
  5, 0.4, 5.7, 1.5, 5.75, 3.5, 9.7, 6, 9.7, 7.4, 5.7, 6.2, 5.55, 7.8, 7.1, 8.9, 7.1, 9.8, 5, 9.3,
  2.9, 9.8, 2.9, 8.9, 4.45, 7.8, 4.3, 6.2, 0.3, 7.4, 0.3, 6, 4.25, 3.5, 4.3, 1.5,
];

export const planePath = (() => {
  const pairs: string[] = [];
  for (let i = 0; i < PLANE.length; i += 2) pairs.push(`${PLANE[i]} ${PLANE[i + 1]}`);
  return `M${pairs.join("L")}Z`;
})();

/** The stands `from` up to `to` of a block, as at most three rectangles. */
export function standsPath(from: number, to: number, across: number): string {
  let d = "";
  const box = (col: number, row: number, cols: number, rows: number) => {
    d += `M${col * STAND} ${row * STAND}h${cols * STAND}v${rows * STAND}h${-cols * STAND}z`;
  };
  let at = from;
  while (at < to) {
    const col = at % across;
    const row = Math.floor(at / across);
    const rows = col === 0 ? Math.floor((to - at) / across) : 0;
    if (rows > 0) {
      box(0, row, across, rows);
      at += rows * across;
    } else {
      const n = Math.min(across - col, to - at);
      box(col, row, n, 1);
      at += n;
    }
  }
  return d;
}

export interface YearViewType {
  name: string;
  body: YearBody;
  /** Planes lit on 1 January. */
  start: number;
  /** Lit planes in the order they light, space-separated. */
  tails: string;
  /** The day each one after `start` lights, ascending. */
  at: number[];
}

export interface YearViewData {
  year: number;
  /** The last frame's day of the year. */
  last: number;
  /** Days in the year: the chart's width. */
  days: number;
  types: YearViewType[];
  /** What to say from a day on, ascending; Play stands on each. An event is
   * over the day after, where the others hold until the next note. */
  notes: Array<[day: number, text: string, event: 0 | 1]>;
}

/** The whole year's run without the holds. */
export const YEAR_PLAY_MS = 14_000;
/** How long Play stands on a day worth reading. */
export const NOTE_HOLD_MS = 1_500;
/** Reduced motion: one month a step, this far apart. */
export const MONTH_STEP_MS = 1_100;
export const AUTO_DWELL_MS = 1_200;
const FLIGHT_MS = 750;
/** Past this many in the air, a new plane lights on its stand at once. */
const MAX_ALOFT = 40;

const yearStart = (year: number) => Date.UTC(year, 0, 1) / 1000;
const dayStamp = (year: number, day: number) => yearStart(year) + day * 86_400;

/** How many of the ascending `at` are on or before `day`. */
export function litBy(at: readonly number[], day: number): number {
  let n = 0;
  while (n < at.length && (at[n] as number) <= day) n++;
  return n;
}

/** Lit planes per type on `day`, and the two totals beside the chart. */
export function yearFrame(data: Pick<YearViewData, "types">, day: number) {
  let regional = 0;
  let mainline = 0;
  const lit = data.types.map((t) => {
    const n = t.start + litBy(t.at, day);
    if (t.body === "regional") regional += n;
    else mainline += n;
    return n;
  });
  return { lit, regional, mainline };
}

/** The note for `day`: the latest on or before it. Its date and the counter's
 * are one only on its own day, so an event after that is said to be the last. */
export function noteOn(notes: YearViewData["notes"], day: number): string {
  let text = "";
  for (const [d, t, event] of notes) if (d <= day) text = event && d < day ? `Latest, ${t}` : t;
  return text;
}

/** The first note to stand on after `day` and by `to`. */
export function heldBetween(notes: YearViewData["notes"], day: number, to: number): number | null {
  return notes.find(([d]) => d > day && d <= to)?.[0] ?? null;
}

/** The first day of the month after `day`'s, or `last`. */
export function nextMonthDay(year: number, day: number, last: number): number {
  const d = new Date(dayStamp(year, day) * 1000);
  const next = Date.UTC(year, d.getUTCMonth() + 1, 1) / 1000;
  return Math.min(last, Math.round((next - yearStart(year)) / 86_400));
}

/** A place on the chart, as CSS. */
export const chartPlace = (at: number, of: number) => `${(at / of) * 100}%`;

/** A running total as a line across the chart, `days` wide and 100 high. */
export function yearLine(types: readonly YearViewType[], last: number, max: number): string {
  const y = (n: number) => Math.round((100 - (n / max) * 100) * 100) / 100;
  const start = types.reduce((n, t) => n + t.start, 0);
  const added = types.flatMap((t) => t.at).sort((a, b) => a - b);
  let d = `M0 ${y(start)}`;
  let n = start;
  for (let i = 0; i < added.length; ) {
    const day = added[i] as number;
    while (added[i] === day) {
      n++;
      i++;
    }
    d += `H${day}V${y(n)}`;
  }
  return `${d}H${last}`;
}

interface Block extends YearViewType {
  el: SVGSVGElement;
  total: number;
  across: number;
  tailList: string[];
  /** Planes on their stands, and on their way to one: the two make up the
   * day's count for the type. */
  parked: number;
  coming: number;
  now: SVGPathElement;
  rest: SVGPathElement;
  before: SVGPathElement;
  count: HTMLElement | null;
}

function readData(): YearViewData | null {
  try {
    const data = JSON.parse(document.getElementById(YEAR_DATA_ID)?.textContent ?? "null");
    return data && Array.isArray(data.types) && data.last > 0 ? data : null;
  } catch {
    return null;
  }
}

const SVG = "http://www.w3.org/2000/svg";

function planeSprite(body: YearBody, side: number): SVGSVGElement {
  const plane = document.createElementNS(SVG, "svg");
  plane.setAttribute("viewBox", `0 0 ${STAND} ${STAND}`);
  plane.setAttribute("class", `year-plane year-${body === "regional" ? "regional" : "mainline"}`);
  plane.style.width = `${side}px`;
  const shape = document.createElementNS(SVG, "path");
  shape.setAttribute("d", planePath);
  plane.append(shape);
  return plane;
}

export function initYearView(): void {
  const root = document.querySelector<HTMLElement>(".js-year");
  const data = readData();
  if (!root || !data) return;
  const part = <T extends Element>(name: string) => root.querySelector<T>(`.js-year-${name}`);
  const play = part<HTMLButtonElement>("play");
  const glyph = part<HTMLElement>("glyph");
  const label = part<HTMLElement>("label");
  const scrub = part<HTMLInputElement>("scrub");
  const chart = part<HTMLElement>("chart");
  const head = part<HTMLElement>("head");
  const count = part<HTMLElement>("count");
  const date = part<HTMLElement>("date");
  const regional = part<HTMLElement>("regional");
  const mainline = part<HTMLElement>("mainline");
  const note = part<HTMLElement>("note");
  const status = part<HTMLElement>("status");
  const sky = part<HTMLElement>("sky");
  const tip = part<HTMLElement>("tip");
  const ramp = part<HTMLElement>("ramp");
  if (!play || !glyph || !label || !scrub || !chart || !head || !count || !date) return;
  if (!regional || !mainline || !note || !status || !sky || !tip || !ramp) return;

  const { year, last } = data;
  const blocks: Block[] = [];
  for (const el of ramp.querySelectorAll<SVGSVGElement>("svg[data-type]")) {
    const t = data.types[Number(el.dataset.type)];
    const [before, now, rest] = el.querySelectorAll("path");
    if (!t || !before || !now || !rest) return;
    const tailList = t.tails ? t.tails.split(" ") : [];
    blocks.push({
      ...t,
      el,
      total: Number(el.dataset.total),
      across: STANDS_ACROSS[t.body],
      tailList,
      parked: tailList.length,
      coming: 0,
      before,
      now,
      rest,
      count: el.parentElement?.querySelector<HTMLElement>(".js-year-lit") ?? null,
    });
  }

  const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const dateOf = (d: number) => shortDate(dayStamp(year, d));
  let day = last;
  let frame: number | undefined;
  let timer: number | undefined;
  // The run that is on began by itself and nobody has touched it.
  let auto = false;
  const aloft = new Map<Animation, SVGSVGElement>();

  const park = (b: Block, n: number) => {
    b.parked = n;
    b.now.setAttribute("d", standsPath(b.start, n, b.across));
    b.rest.setAttribute("d", standsPath(n, b.total, b.across));
  };

  const clearSky = () => {
    for (const [run, plane] of aloft) {
      run.onfinish = null;
      run.cancel();
      plane.remove();
    }
    aloft.clear();
    for (const b of blocks) b.coming = 0;
  };

  /** Sends one plane from the day on the chart to a block's next free stand. */
  const send = (b: Block, from: DOMRect, sheet: DOMRect, delay: number) => {
    const n = b.parked + b.coming;
    const box = b.el.getBoundingClientRect();
    const side = box.width / b.across;
    const x0 = from.left + from.width / 2 - sheet.left - side / 2;
    const y0 = from.bottom - sheet.top - side / 2;
    const x1 = box.left - sheet.left + (n % b.across) * side;
    const y1 = box.top - sheet.top + Math.floor(n / b.across) * side;
    const turn = (Math.atan2(y1 - y0, x1 - x0) * 180) / Math.PI + 90;
    const at = (k: number, turned: number, scale: number) => ({
      transform: `translate(${x0 + (x1 - x0) * k}px, ${y0 + (y1 - y0) * k}px) rotate(${turned}deg) scale(${scale})`,
    });
    const plane = planeSprite(b.body, side);
    sky.append(plane);
    const run = plane.animate(
      [
        { ...at(0, turn, 1), opacity: 0 },
        { ...at(0.15, turn, 2), opacity: 1, offset: 0.2 },
        { ...at(0.92, turn, 1.6), opacity: 1, offset: 0.82 },
        { ...at(1, 360 * Math.round(turn / 360), 1), opacity: 1 },
      ],
      { duration: FLIGHT_MS, delay, fill: "both" }
    );
    b.coming++;
    aloft.set(run, plane);
    run.onfinish = () => {
      aloft.delete(run);
      plane.remove();
      b.coming--;
      park(b, b.parked + 1);
    };
  };

  /** Shows a day. `flying`: its new planes come in by air. */
  const draw = (to: number, flying = false) => {
    day = Math.max(0, Math.min(last, to));
    const at = Math.floor(day);
    const now = yearFrame(data, at);
    const total = fmt(now.regional + now.mainline);
    root.style.setProperty("--at", String(at / (data.days - 1)));
    count.textContent = total;
    date.textContent = dateOf(at);
    regional.textContent = fmt(now.regional);
    mainline.textContent = fmt(now.mainline);
    note.textContent = noteOn(data.notes, at);
    scrub.value = String(at);
    scrub.setAttribute(
      "aria-valuetext",
      `${dateOf(at)}: ${total} planes, ${fmt(now.regional)} regional, ${fmt(now.mainline)} mainline`
    );
    if (!flying) clearSky();
    let from: DOMRect | undefined;
    let sheet: DOMRect | undefined;
    blocks.forEach((b, i) => {
      const n = now.lit[i] as number;
      if (b.count) b.count.textContent = fmt(n);
      for (let k = 0; b.parked + b.coming < n; k++) {
        if (!flying || aloft.size >= MAX_ALOFT) {
          park(b, n - b.coming);
          return;
        }
        from ??= head.getBoundingClientRect();
        sheet ??= sky.getBoundingClientRect();
        send(b, from, sheet, k * 40);
      }
      if (b.parked + b.coming > n) park(b, n);
    });
  };

  const playing = () => frame !== undefined || timer !== undefined;
  const halt = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (timer !== undefined) clearInterval(timer);
    frame = undefined;
    timer = undefined;
  };
  const setButton = (state: "Play" | "Pause" | "Replay") => {
    glyph.textContent = state === "Pause" ? "❚❚" : state === "Replay" ? "↺" : "▶";
    label.textContent = state;
  };
  const say = () => {
    status.textContent = `${scrub.getAttribute("aria-valuetext")}. ${note.textContent}`;
  };
  const rest = () => {
    halt();
    draw(day);
    setButton(day >= last ? "Replay" : "Play");
    if (!auto) say();
    auto = false;
  };

  const start = (unasked = false) => {
    halt();
    hideTip();
    auto = unasked;
    if (day >= last) draw(0);
    setButton("Pause");
    if (calm()) {
      timer = window.setInterval(() => {
        const month = nextMonthDay(year, Math.floor(day), last);
        draw(heldBetween(data.notes, Math.floor(day), month) ?? month);
        if (day >= last) rest();
      }, MONTH_STEP_MS);
      return;
    }
    const fly = typeof play.animate === "function";
    let prev: number | undefined;
    // The first frame stands too: it is where the year began.
    let holdUntil = day === 0 ? performance.now() + NOTE_HOLD_MS : 0;
    const tick = (now: number) => {
      // A tab in the background pauses frames; time away is not played.
      const dt = prev === undefined ? 0 : Math.min(now - prev, 100);
      prev = now;
      if (now >= holdUntil) {
        const next = Math.min(last, day + (dt * last) / YEAR_PLAY_MS);
        const held = heldBetween(data.notes, Math.floor(day), Math.floor(next));
        if (held !== null) holdUntil = now + NOTE_HOLD_MS;
        draw(held ?? next, fly);
        if (day >= last && aloft.size === 0) {
          rest();
          return;
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  };

  play.addEventListener("click", () => {
    if (playing()) {
      auto = false;
      rest();
    } else start();
  });
  const seek = (to: number) => {
    halt();
    auto = false;
    hideTip();
    draw(to);
    setButton(day >= last ? "Replay" : "Play");
  };
  scrub.addEventListener("input", () => seek(Number(scrub.value)));
  scrub.addEventListener("change", say);

  // The chart is a slider too: a press or a sideways drag anywhere on it sets
  // the day; a finger moving up or down still scrolls the page.
  const dayUnder = (x: number) => {
    const box = chart.getBoundingClientRect();
    return Math.round(((x - box.left) / box.width) * (data.days - 1));
  };
  chart.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    chart.setPointerCapture(e.pointerId);
    // The arrow keys go on from where the press left the day.
    scrub.focus({ preventScroll: true });
    seek(dayUnder(e.clientX));
  });
  // Its default would take the focus back.
  chart.addEventListener("mousedown", (e) => e.preventDefault());
  chart.addEventListener("pointermove", (e) => {
    if (chart.hasPointerCapture(e.pointerId)) seek(dayUnder(e.clientX));
  });
  chart.addEventListener("pointerup", say);

  /** The lit plane under a point, if one is there. */
  const planeAt = (e: MouseEvent) => {
    const el = (e.target as Element | null)?.closest?.("svg[data-type]");
    const b = blocks.find((x) => x.el === el);
    if (!b) return null;
    const box = b.el.getBoundingClientRect();
    const side = box.width / b.across;
    const col = Math.floor((e.clientX - box.left) / side);
    const row = Math.floor((e.clientY - box.top) / side);
    const n = row * b.across + col;
    const tail = col >= 0 && col < b.across && n >= 0 && n < b.parked ? b.tailList[n] : undefined;
    return tail ? { b, n, tail, x: box.left + (col + 0.5) * side, y: box.top + row * side } : null;
  };
  function hideTip() {
    if (tip) tip.hidden = true;
  }
  const showTip = (hit: NonNullable<ReturnType<typeof planeAt>>) => {
    const { b, n, tail } = hit;
    const link = document.createElement("a");
    link.href = `/fleet/${tail}`;
    link.textContent = tail;
    const listed =
      n < b.start ? `listed by ${dateOf(0)}` : `listed ${dateOf(b.at[n - b.start] as number)}`;
    tip.replaceChildren(link, ` ${b.name}, ${listed}`);
    tip.hidden = false;
    const sheet = sky.getBoundingClientRect();
    const half = tip.offsetWidth / 2;
    const x = Math.max(half, Math.min(sheet.width - half, hit.x - sheet.left));
    tip.style.left = `${x}px`;
    tip.style.top = `${hit.y - sheet.top}px`;
  };
  ramp.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" || playing()) return;
    const hit = planeAt(e);
    ramp.classList.toggle("is-plane", hit !== null);
    if (hit) showTip(hit);
    else hideTip();
  });
  ramp.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse" && !tip.contains(e.relatedTarget as Node | null)) hideTip();
  });
  ramp.addEventListener("click", (e) => {
    const hit = planeAt(e);
    if (!hit) return hideTip();
    if (playing()) rest();
    if ((e as PointerEvent).pointerType === "mouse") window.location.href = `/fleet/${hit.tail}`;
    else showTip(hit);
  });

  root.classList.add("is-ready");
  draw(last);
  setButton("Play");

  // Once, by itself, when the view has stood on the screen a moment. Any touch
  // of it before then, or focus in it, and it never does.
  let wait: number | undefined;
  const never = () => {
    clearTimeout(wait);
    seen.disconnect();
    for (const type of ["pointerdown", "keydown", "focusin"]) root.removeEventListener(type, never);
  };
  root.addEventListener("focusin", (e) => {
    if (auto && e.target instanceof Element && e.target.matches(":focus-visible")) {
      auto = false;
      rest();
    }
  });
  if (calm() || typeof IntersectionObserver === "undefined") return;
  const seen = new IntersectionObserver(([entry]) => {
    clearTimeout(wait);
    if (!entry?.isIntersecting) return;
    wait = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      never();
      start(true);
    }, AUTO_DWELL_MS);
  });
  for (const type of ["pointerdown", "keydown", "focusin"]) root.addEventListener(type, never);
  seen.observe(chart);
}
