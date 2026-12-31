/**
 * The onboard banner, drawn above every page for a visitor on a Starlink IP
 * (the server's gate). It takes the flight number they're on, reports it, and
 * shows the plane our stored schedule has on that flight (the probe's
 * answer). Any carrier's number is accepted, since the report is about the
 * aircraft, not this site. Where the answer can't be had, or is slow, the
 * report still goes out as a beacon and the banner thanks, and it stays up
 * with its speed check. That check (speed-check.ts) names the flight sent
 * here, or one typed here and not sent, and runs only on its own tap.
 *
 * What this browser remembers (OnboardState) decides what each page offers:
 * nothing yet asks for the flight; a flight sent asks only about its speed,
 * naming it, with a way to change it; a close, or a saved check for that
 * flight, shows nothing. A check that named a flight typed but never sent
 * still asks for the flight, with that number already in the box. Each holds
 * until the UTC day turns, and at least HOLD_MS, so a flight that crosses
 * midnight UTC isn't asked again in the air.
 * A different flight sent starts over.
 *
 * Starlink's address list covers homes as well as planes, and the page-load
 * portal check (PROBE_SNIPPET) is what tells them apart. Its answers are kept
 * here too (QuietState): "not reached" leaves the banner out of later pages
 * for QUIET_MS after the last such answer. "No answer" is weaker evidence (a
 * portal can be slow in the air), so MISSES_TO_QUIET of them running quiet it
 * for NO_ANSWER_QUIET_MS in turn: a day, then a week, then QUIET_MS.
 * "Reached" lifts any quiet at once, on the page that hears it. A close from
 * before per-day state was meant for good, so it starts the long quiet.
 *
 * A browser that can't write localStorage (legacy Safari private mode, a full
 * quota) or can't read it is never shown the banner: a close it couldn't
 * remember would come back on every page.
 */
import { FLIGHT_INPUT_SEPARATORS } from "../airlines/flight-input";
import { wireSpeedCheck } from "./speed-check";

export const STATE_KEY = "psgr_onboard_v2";
/** Before per-day state: "dismissed" or "sent:{flight}", kept for good. */
export const LEGACY_KEY = "psgr_banner_v1";
/** The least a send, a close or a saved check holds for: longer than almost
 * any flight with Starlink on board. */
export const HOLD_MS = 12 * 60 * 60 * 1000;
/** The portal check's answers, kept apart from the per-day state they outlast. */
export const QUIET_KEY = "psgr_quiet_v1";
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a portal that isn't there keeps the banner away: someone on
 * Starlink at home. Each later answer that isn't "reached" starts it again. */
export const QUIET_MS = 28 * DAY_MS;
/** "No answer" this many times running starts a quiet. */
export const MISSES_TO_QUIET = 3;
/** How long the first, second and third run of "no answer" keeps the banner
 * away, from the last such answer. A passenger on a slow portal loses the rest
 * of that day's flight at most; a home that never answers settles into the
 * same four weeks as "not reached" by its third run. Once that lapses nothing
 * is kept (quietLive), so a later run starts again at a day. */
export const NO_ANSWER_QUIET_MS = [DAY_MS, 7 * DAY_MS, QUIET_MS] as const;
/** What PROBE_SNIPPET leaves for this script: the global holds its latest
 * answer, the event carries each one after. */
export const PORTAL_GLOBAL = "__psgrPortal";
export const PORTAL_EVENT = "psgr-portal";
const PORTAL_ANSWERS = ["onboard_reachable", "onboard_unreachable", "timeout"] as const;
export type PortalAnswer = (typeof PORTAL_ANSWERS)[number];

const FLIGHT = /^[A-Z]{2,3}\d{1,4}$/;

export interface OnboardState {
  /** When it was last written, epoch ms. */
  at: number;
  /** The flight this browser last sent. */
  flight: string | null;
  /** The banner was closed. */
  closed: boolean;
  /** A speed check naming `flight` was saved. */
  tested: boolean;
  /** A flight a saved check named that this browser didn't send: typed in
   * the box, so no report went for it. */
  checked: string | null;
}

/** What a page shows: the flight question (with the speed check under it),
 * the speed check alone for the flight sent, or nothing. */
export type Offer = "ask" | "speed" | "none";

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Still in force at `now`: the same UTC day, or within HOLD_MS. A time
 * ahead of the clock (the clock was set back) starts over. */
export function holds(s: OnboardState, now: number): boolean {
  if (s.at > now + 60_000) return false;
  return now - s.at < HOLD_MS || utcDay(s.at) === utcDay(now);
}

const live = (s: OnboardState | null, now: number) => (s && holds(s, now) ? s : null);

export function offerFor(s: OnboardState | null, now: number): Offer {
  const held = live(s, now);
  if (!held) return "ask";
  if (held.closed || (held.flight && held.tested)) return "none";
  return held.flight ? "speed" : "ask";
}

/** A flight already checked, typed and now sent, needs no check again. */
export function afterSend(s: OnboardState | null, flight: string, now: number): OnboardState {
  const held = live(s, now);
  return {
    at: now,
    flight,
    closed: false,
    tested: held?.flight === flight ? held.tested : held?.checked === flight,
    checked: null,
  };
}

export function afterClose(s: OnboardState | null, now: number): OnboardState {
  const held = live(s, now);
  return {
    at: now,
    flight: held?.flight ?? null,
    closed: true,
    tested: held?.tested ?? false,
    checked: held?.checked ?? null,
  };
}

/** A saved check marks the flight tested only when this browser sent it
 * (afterSend keeps every flight the banner sends, before any check that
 * follows). One typed and not sent is kept as checked alone, so later pages
 * still ask for its report; it replaces a different flight sent before, as
 * the passenger's newer word on which flight they are on. */
export function afterSaved(
  s: OnboardState | null,
  flight: string | null,
  now: number
): OnboardState | null {
  if (!flight) return null;
  const held = live(s, now);
  const closed = held?.closed ?? false;
  if (held?.flight === flight) return { at: now, flight, closed, tested: true, checked: null };
  return { at: now, flight: null, closed, tested: false, checked: flight };
}

/** The number to put in the box when it asks for the flight: one a check
 * named today without a report. */
export function checkedFlight(s: OnboardState | null, now: number): string | null {
  return offerFor(s, now) === "ask" ? (live(s, now)?.checked ?? null) : null;
}

export interface QuietState {
  /** When the portal last answered other than "reached", epoch ms. */
  at: number;
  /** "No answer" in a row since the last "reached" or the last run's quiet. */
  misses: number;
  /** "Not reached" since the last "reached": QUIET_MS from `at`. */
  home: boolean;
  /** Runs of "no answer" that have quieted it since the last "reached". */
  runs: number;
}

const quietLive = (q: QuietState | null, now: number) =>
  q && q.at <= now + 60_000 && now - q.at < QUIET_MS ? q : null;

/** How long `q` keeps the banner away from `q.at`; 0 for not at all. */
function quietFor(q: QuietState): number {
  if (q.home) return QUIET_MS;
  if (q.misses < MISSES_TO_QUIET || q.runs < 1) return 0;
  return NO_ANSWER_QUIET_MS[Math.min(q.runs, NO_ANSWER_QUIET_MS.length) - 1];
}

export function isQuiet(q: QuietState | null, now: number): boolean {
  const held = quietLive(q, now);
  return held !== null && now - held.at < quietFor(held);
}

/** Null once the portal is reached: nothing is left to keep. A run of "no
 * answer" whose quiet has lapsed counts afresh, so the next run needs
 * MISSES_TO_QUIET of its own. */
export function afterPortal(
  q: QuietState | null,
  answer: PortalAnswer,
  now: number
): QuietState | null {
  if (answer === "onboard_reachable") return null;
  const held = quietLive(q, now);
  const home = held?.home === true || answer === "onboard_unreachable";
  const quiet = isQuiet(held, now);
  const lapsed = held !== null && !home && held.misses >= MISSES_TO_QUIET && !quiet;
  const misses = (lapsed ? 0 : (held?.misses ?? 0)) + (answer === "timeout" ? 1 : 0);
  const runs = (held?.runs ?? 0) + (!home && !quiet && misses >= MISSES_TO_QUIET ? 1 : 0);
  return { at: now, misses, home, runs };
}

interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function parse(raw: string): OnboardState | null {
  try {
    const o = JSON.parse(raw) as Partial<Record<keyof OnboardState, unknown>> | null;
    if (!o || typeof o.at !== "number" || !Number.isFinite(o.at)) return null;
    return {
      at: o.at,
      flight: typeof o.flight === "string" && FLIGHT.test(o.flight) ? o.flight : null,
      closed: o.closed === true,
      tested: o.tested === true,
      checked: typeof o.checked === "string" && FLIGHT.test(o.checked) ? o.checked : null,
    };
  } catch {
    return null;
  }
}

export function writeState(store: Store, s: OnboardState): boolean {
  try {
    store.setItem(STATE_KEY, JSON.stringify(s));
    return true;
  } catch {
    return false;
  }
}

/** This browser's state; throws only where storage can't be read at all. */
export function readState(store: Store): OnboardState | null {
  const raw = store.getItem(STATE_KEY);
  return raw ? parse(raw) : null;
}

export function writeQuiet(store: Store, q: QuietState | null): boolean {
  try {
    if (q) store.setItem(QUIET_KEY, JSON.stringify(q));
    else store.removeItem(QUIET_KEY);
    return true;
  } catch {
    return false;
  }
}

/** The kept portal answers. A close from before per-day state, meant for
 * good, becomes a quiet from `now`; a flight sent then could be any day's,
 * so it is dropped. */
export function readQuiet(store: Store, now: number): QuietState | null {
  const legacy = store.getItem(LEGACY_KEY);
  if (legacy !== null) {
    const q = legacy === "dismissed" ? { at: now, misses: 0, home: true, runs: 0 } : null;
    if (!q || writeQuiet(store, q)) {
      try {
        store.removeItem(LEGACY_KEY);
      } catch {}
    }
    if (q) return q;
  }
  try {
    const o = JSON.parse(store.getItem(QUIET_KEY) ?? "null") as Partial<
      Record<keyof QuietState, unknown>
    > | null;
    if (!o || typeof o.at !== "number" || !Number.isFinite(o.at)) return null;
    const misses = typeof o.misses === "number" && o.misses > 0 ? Math.floor(o.misses) : 0;
    const runs = typeof o.runs === "number" && o.runs > 0 ? Math.floor(o.runs) : 0;
    if (typeof o.home === "boolean") return { at: o.at, misses, home: o.home, runs };
    // Kept before "no answer" got its own quiet: one flag for both. Read with
    // misses enough for a run as that run, the gentler of the two.
    const quiet = (o as { quiet?: unknown }).quiet === true;
    const ran = quiet && misses >= MISSES_TO_QUIET;
    return { at: o.at, misses, home: quiet && !ran, runs: ran ? 1 : 0 };
  } catch {
    return null;
  }
}

/** Whether a write sticks here; false where setItem throws though getItem
 * works, which would bring a close back on every page. */
export function canKeep(store: Store): boolean {
  try {
    store.setItem("psgr_probe_write", "1");
    store.removeItem("psgr_probe_write");
    return true;
  } catch {
    return false;
  }
}

const isPortalAnswer = (v: unknown): v is PortalAnswer =>
  (PORTAL_ANSWERS as readonly unknown[]).includes(v);

const byId = (id: string) => document.getElementById(id);

/** A flight checked today without a report goes in the box; else, on a
 * dated flight page for today, the page's own flight. Nothing is sent until
 * Send is tapped. */
function prefill(input: HTMLInputElement | null, checked: string | null): void {
  if (!input || input.value) return;
  if (checked) {
    input.value = checked;
    return;
  }
  const raw = byId("check-flight-config")?.textContent;
  if (!raw) return;
  try {
    const { flightNumber, date } = JSON.parse(raw) as { flightNumber?: unknown; date?: unknown };
    const now = new Date();
    const today = [utcDay(now.getTime()), now.toLocaleDateString("en-CA")];
    if (typeof flightNumber === "string" && FLIGHT.test(flightNumber) && today.includes(`${date}`))
      input.value = flightNumber;
  } catch {}
}

const SEPARATORS = new RegExp(FLIGHT_INPUT_SEPARATORS.source, "g");

/** The field's number as the box sends it: upper case, separators out. */
export function typedFlight(input: { value: string } | null): string {
  return (input?.value || "").toUpperCase().replace(SEPARATORS, "");
}

export function wirePassengerBanner(): void {
  try {
    const banner = byId("psgr-banner");
    const form = byId("psgr-form") as HTMLFormElement | null;
    if (!banner || !form) return;
    const store: Store = window.localStorage;
    if (!canKeep(store)) return;
    let quiet = readQuiet(store, Date.now());
    let drawn = false;
    const draw = () => {
      if (drawn) return;
      drawn = true;
      drawBanner(banner, form, store);
    };
    // This page's own answer counts from the next page on, but "reached"
    // brings the banner now: the visitor is on board.
    const heard = (answer: unknown) => {
      if (!isPortalAnswer(answer)) return;
      quiet = afterPortal(quiet, answer, Date.now());
      writeQuiet(store, quiet);
      if (answer === "onboard_reachable") draw();
    };
    if (!isQuiet(quiet, Date.now())) draw();
    heard((window as unknown as Record<string, unknown>)[PORTAL_GLOBAL]);
    window.addEventListener(PORTAL_EVENT, (e) => heard((e as CustomEvent).detail));
  } catch {}
}

function drawBanner(banner: HTMLElement, form: HTMLFormElement, store: Store): void {
  try {
    let state = readState(store);
    const offer = offerFor(state, Date.now());
    if (offer === "none") return;
    const save = (next: OnboardState | null) => {
      if (!next) return;
      state = next;
      writeState(store, next);
    };
    const input = form.elements.namedItem("flight_number") as HTMLInputElement | null;
    const title = byId("psgr-title");
    const question = title?.textContent ?? "";
    // The flight this banner sent, which a speed check names after it.
    let sent: string | null = null;

    const askFlight = () => {
      if (title) title.textContent = question;
      byId("psgr-ask")?.classList.remove("hidden");
      byId("psgr-on")?.classList.add("hidden");
    };
    const askSpeed = (flight: string) => {
      if (title) title.textContent = `How fast is the Wi-Fi on ${flight}?`;
      byId("psgr-ask")?.classList.add("hidden");
      const named = byId("psgr-on-flight");
      if (named) named.textContent = flight;
      byId("psgr-on")?.classList.remove("hidden");
    };
    if (offer === "speed" && state?.flight) {
      sent = state.flight;
      askSpeed(state.flight);
    } else {
      prefill(input, checkedFlight(state, Date.now()));
    }
    banner.classList.remove("hidden");

    // A number typed but not sent yet goes with the check, so the check can
    // count: it is the passenger's flight, typed where the box asks for it.
    // It names the plane for the check alone; no report is sent for it, and
    // afterSaved keeps it apart from a sent one, so the ask comes again.
    const typed = () => {
      if (byId("psgr-ask")?.classList.contains("hidden")) return null;
      const flight = typedFlight(input);
      return flight && FLIGHT.test(flight) ? flight : null;
    };
    wireSpeedCheck(
      () => sent ?? typed(),
      (flight) => save(afterSaved(state, flight, Date.now()))
    );
    byId("psgr-change")?.addEventListener("click", () => {
      sent = null;
      askFlight();
      input?.focus();
    });
    byId("psgr-dismiss")?.addEventListener("click", () => {
      banner.classList.add("hidden");
      save(afterClose(state, Date.now()));
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const flight = typedFlight(input);
      if (!FLIGHT.test(flight)) return;
      const button = form.querySelector("button");
      if (button) button.disabled = true;
      sent = flight;
      save(afterSend(state, flight, Date.now()));
      byId("psgr-thanks")?.classList.add("hidden");
      byId("psgr-answer")?.classList.add("hidden");
      const wait = byId("psgr-wait");
      wait?.classList.remove("hidden");
      const report = JSON.stringify({
        source: "manual",
        outcome: "manual_report",
        claimed_flight: flight,
      });
      ask(report).then(({ reached, answer }) => {
        wait?.classList.add("hidden");
        if (answer) showAnswer(answer);
        else thank(reached ? null : report);
        // Open again, so a mistyped number can be sent right.
        if (button) button.disabled = false;
      });
    });
  } catch {}
}

interface Answer {
  text: string;
  note: string | null;
  record: string | null;
  tail_href: string | null;
  tail: string | null;
}

const ANSWER_WAIT_MS = 6000;

/** The report and its answer in one request. `reached`: the server took the
 * report, whether or not an answer came back. */
async function ask(report: string): Promise<{ reached: boolean; answer: Answer | null }> {
  let reached = false;
  try {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), ANSWER_WAIT_MS);
    const res = await fetch("/api/passenger-probe", {
      method: "POST",
      body: report,
      keepalive: true,
      signal: abort.signal,
    });
    clearTimeout(timer);
    reached = res.ok;
    if (res.status !== 200) return { reached, answer: null };
    const body = (await res.json()) as { answer?: Answer };
    const answer = body.answer && typeof body.answer.text === "string" ? body.answer : null;
    return { reached, answer };
  } catch {
    return { reached, answer: null };
  }
}

/** The pre-answer path: thanks, with a beacon first when the request never
 * reached us (the server's dedupe absorbs a beacon that repeats one that
 * did). The banner stays, so its speed check can still be run. */
function thank(report: string | null): void {
  if (report) {
    try {
      navigator.sendBeacon?.("/api/passenger-probe", report);
    } catch {}
  }
  byId("psgr-thanks")?.classList.remove("hidden");
}

function fill(id: string, text: string | null): void {
  const el = byId(id);
  if (!el) return;
  el.textContent = text ?? "";
  el.classList.toggle("hidden", !text);
}

function showAnswer(a: Answer): void {
  const box = byId("psgr-answer");
  if (!box) return;
  const text = byId("psgr-answer-text");
  if (text) text.textContent = a.text;
  fill("psgr-answer-note", a.note);
  fill("psgr-answer-record", a.record);
  const link = byId("psgr-answer-link") as HTMLAnchorElement | null;
  // Only our own tail pages: the href is the server's, but nothing else belongs here.
  if (link && a.tail_href && a.tail && /^\/fleet\/[A-Z0-9-]+$/.test(a.tail_href)) {
    link.href = a.tail_href;
    link.textContent = `See ${a.tail}'s page`;
    link.classList.remove("hidden");
  } else {
    link?.classList.add("hidden");
  }
  box.classList.remove("hidden");
}
