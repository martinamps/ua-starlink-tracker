/**
 * "Test my Wi-Fi speed" in the onboard banner (src/server/speed-check.ts).
 * Nothing runs until the passenger taps the button. Then the browser times
 * SPEED_PINGS small requests to our own host (the first only opens the way),
 * reads one download of SPEED_PAYLOAD_BYTES for at most
 * SPEED_DOWNLOAD_CAP_MS, shows the result at once, and posts it with the
 * download's token and the flight number the passenger sent in the banner,
 * or typed there and didn't send, if any. A browser that declares itself
 * automated measures but posts nothing. The check keeps nothing in the
 * browser; the banner, told of a saved result, notes the flight: one sent is
 * not offered a check again, one only typed is still asked for its report.
 */
import { fmt, mbps } from "../components/ui/format";

/** Shared with the server, which holds the payload to the same numbers. */
export const SPEED_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const SPEED_DOWNLOAD_CAP_MS = 10_000;
export const SPEED_PINGS = 5;
export const SPEED_TOKEN_HEADER = "X-Speed-Token";
// In pieces so the bundle holds no address a crawler can lift and request.
export const SPEED_PATH = ["", "static", "speed"] as const;
export const SPEED_WORDS = { ping: "ping", down: "down", sample: "sample" } as const;

const PING_WAIT_MS = 3000;
const POST_WAIT_MS = 6000;
/** A download this small is mostly the connection getting up to speed, so it
 * reads low: on a test link at a satellite's delay, 32 to 37 Mbps for a real
 * 200. One that ran this long was on a slow link, which it reads about right,
 * or stalled, which says nothing of a faster one. */
const FULL_SPEED_MS = 5000;

const at = (word: keyof typeof SPEED_WORDS) => [...SPEED_PATH, SPEED_WORDS[word]].join("/");
/** A fresh query on every ask, so no cache between here and us can answer it. */
const fresh = (word: keyof typeof SPEED_WORDS) =>
  `${at(word)}?r=${Math.random().toString(36).slice(2)}`;

interface SpeedResult {
  /** Bytes read after the first piece arrived, and the time they took. */
  bytes: number;
  ms: number;
  /** How long the download ran from there: past `ms` where it stalled. */
  ranMs: number;
  rttMs: number;
  token: string | null;
}

type Outcome = { result: SpeedResult } | { failed: "limited" | "unreachable" | "too_little" };

function middle(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function timed<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await run(abort.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function roundTrip(): Promise<number | null> {
  const times: number[] = [];
  for (let i = 0; i < SPEED_PINGS; i++) {
    const start = performance.now();
    const res = await timed(PING_WAIT_MS, (signal) =>
      fetch(fresh("ping"), { cache: "no-store", signal })
    );
    if (res.status !== 204) return null;
    if (i > 0) times.push(performance.now() - start);
  }
  return middle(times);
}

/** The clock starts when the first piece arrives, so the wait for the server
 * to answer is the round trip's, not the download's. */
async function download(): Promise<
  { bytes: number; ms: number; ranMs: number; token: string | null } | "limited" | null
> {
  const abort = new AbortController();
  const stop = setTimeout(() => abort.abort(), SPEED_DOWNLOAD_CAP_MS);
  try {
    const res = await fetch(fresh("down"), { cache: "no-store", signal: abort.signal });
    if (res.status === 429) return "limited";
    if (!res.ok || !res.body) return null;
    const token = res.headers.get(SPEED_TOKEN_HEADER);
    const reader = res.body.getReader();
    let start = 0;
    let last = 0;
    let bytes = 0;
    for (;;) {
      let piece: Awaited<ReturnType<typeof reader.read>>;
      try {
        piece = await reader.read();
      } catch {
        break;
      }
      if (piece.done) break;
      const now = performance.now();
      if (start === 0) {
        start = now;
        continue;
      }
      bytes += piece.value.length;
      last = now;
    }
    return { bytes, ms: last - start, ranMs: performance.now() - start, token };
  } catch {
    return null;
  } finally {
    clearTimeout(stop);
  }
}

async function measure(): Promise<Outcome> {
  try {
    const rttMs = await roundTrip();
    if (rttMs === null) return { failed: "unreachable" };
    const down = await download();
    if (down === "limited") return { failed: "limited" };
    if (!down) return { failed: "unreachable" };
    if (down.bytes < 64 * 1024 || down.ms <= 0) return { failed: "too_little" };
    return { result: { ...down, rttMs } };
  } catch {
    return { failed: "unreachable" };
  }
}

function resultLine(r: SpeedResult): string {
  return `Download ${mbps((r.bytes * 8) / r.ms / 1000)} · Round trip ${fmt(r.rttMs)} ms`;
}

const SHORT_LINE =
  "A check this short can't show the full speed. The plane's Wi-Fi is probably faster.";
const ASK_LINE =
  "Send the number of the flight you're on, and we'll show the plane our stored record has on it.";
const SAVED_LINE = "Saved, but a check this small doesn't count toward a speed figure.";

const FAILED: Record<"limited" | "unreachable" | "too_little", string> = {
  limited: "No more speed checks for now. Try again in an hour.",
  unreachable: "We couldn't reach our server just now, so there's no result.",
  too_little: "Too little came through to time. The connection may be very slow right now.",
};

/** The server's answer to a posted result. */
export interface SpeedKept {
  recorded: boolean;
  /** Tied to a plane our record counts as Starlink, as an airline's figure asks. */
  counts: boolean;
  /** That plane's type has a page too, as a type's figure asks. */
  type: boolean;
  /** Kept with no plane yet: the server holds the flight to name one from
   * its flight records within SPEED_SETTLE_WINDOW_SEC. Absent otherwise. */
  later?: true;
}

/** Whether the server kept the result. */
async function post(r: SpeedResult, flight: string | null): Promise<boolean> {
  if (!r.token || navigator.webdriver) return false;
  try {
    const res = await timed(POST_WAIT_MS, (signal) =>
      fetch(at("sample"), {
        method: "POST",
        body: JSON.stringify({
          t: r.token,
          f: flight,
          b: Math.round(r.bytes),
          d: Math.round(r.ms),
          r: Math.round(r.rttMs),
        }),
        signal,
      })
    );
    if (res.status !== 200) return false;
    return ((await res.json()) as Partial<SpeedKept>).recorded === true;
  } catch {
    return false;
  }
}

/** `flightFor` gives the flight the banner sent, else one typed in it and
 * not sent, or null; `onSaved` hears of each result the server kept, with
 * the flight it named. */
export function wireSpeedCheck(
  flightFor: () => string | null,
  onSaved?: (flight: string | null) => void
): void {
  try {
    const button = document.getElementById("psgr-speed-run") as HTMLButtonElement | null;
    const result = document.getElementById("psgr-speed-result");
    const short = document.getElementById("psgr-speed-short");
    const saved = document.getElementById("psgr-speed-saved");
    if (!button || !result || !short || !saved) return;
    const show = (el: HTMLElement, text: string) => {
      el.textContent = text;
      el.classList.remove("hidden");
    };
    button.addEventListener("click", async () => {
      button.disabled = true;
      short.classList.add("hidden");
      saved.classList.add("hidden");
      show(result, "Testing…");
      const outcome = await measure();
      if ("failed" in outcome) {
        show(result, FAILED[outcome.failed]);
      } else {
        show(result, resultLine(outcome.result));
        if (outcome.result.ranMs < FULL_SPEED_MS) show(short, SHORT_LINE);
        // Both speak of a figure that this check can't give.
        document.getElementById("psgr-speed-progress")?.classList.add("hidden");
        const why = document.getElementById("psgr-ask-why");
        if (why) {
          // Its shorter line keeps the room, so the result below doesn't jump.
          why.style.minHeight = `${why.offsetHeight}px`;
          why.textContent = ASK_LINE;
        }
        const flight = flightFor();
        const kept = await post(outcome.result, flight);
        show(saved, kept ? SAVED_LINE : "Not saved this time.");
        if (kept) onSaved?.(flight);
      }
      button.disabled = false;
    });
  } catch {}
}
