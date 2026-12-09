/**
 * The onboard banner: shown once per browser to a visitor on a Starlink IP,
 * it takes the flight number they're on, reports it, and shows the plane our
 * stored schedule has on that flight (the probe's answer). Any carrier's
 * number is accepted, since the report is about the aircraft, not this site.
 * Where the answer can't be had, the report still goes out as a beacon and
 * the banner thanks, as it did before it answered. Its speed check
 * (speed-check.ts) names the flight sent here, and runs only on its own tap.
 * localStorage writes are individually guarded: legacy Safari private mode and
 * a full quota throw on setItem but not getItem, and that must not block the UI.
 */
import { FLIGHT_INPUT_SEPARATORS } from "../airlines/flight-input";
import { wireSpeedCheck } from "./speed-check";

const KEY = "psgr_banner_v1";

function remember(value: string): void {
  try {
    localStorage.setItem(KEY, value);
  } catch {}
}

export function wirePassengerBanner(): void {
  try {
    const banner = document.getElementById("psgr-banner");
    const form = document.getElementById("psgr-form") as HTMLFormElement | null;
    if (!banner || !form || localStorage.getItem(KEY)) return;
    banner.classList.remove("hidden");
    // The flight this banner sent, which a speed check names after it.
    let sent: string | null = null;
    wireSpeedCheck(() => sent);
    document.getElementById("psgr-dismiss")?.addEventListener("click", () => {
      banner.classList.add("hidden");
      remember("dismissed");
    });
    const sep = new RegExp(FLIGHT_INPUT_SEPARATORS.source, "g");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const input = form.elements.namedItem("flight_number") as HTMLInputElement;
      const flight = (input.value || "").toUpperCase().replace(sep, "");
      if (!/^[A-Z]{2,3}\d{1,4}$/.test(flight)) return;
      const button = form.querySelector("button");
      if (button) button.disabled = true;
      remember(`sent:${flight}`);
      sent = flight;
      const report = JSON.stringify({
        source: "manual",
        outcome: "manual_report",
        claimed_flight: flight,
      });
      ask(report).then(({ reached, answer }) => {
        if (answer) showAnswer(answer);
        else thank(banner, reached ? null : report);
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
 * reached us (the server's dedupe absorbs a beacon that repeats one that did). */
function thank(banner: HTMLElement, report: string | null): void {
  if (report) {
    try {
      navigator.sendBeacon?.("/api/passenger-probe", report);
    } catch {}
  }
  document.getElementById("psgr-thanks")?.classList.remove("hidden");
  setTimeout(() => banner.classList.add("hidden"), 2500);
}

function fill(id: string, text: string | null): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text ?? "";
  el.classList.toggle("hidden", !text);
}

function showAnswer(a: Answer): void {
  const box = document.getElementById("psgr-answer");
  if (!box) return;
  const text = document.getElementById("psgr-answer-text");
  if (text) text.textContent = a.text;
  fill("psgr-answer-note", a.note);
  fill("psgr-answer-record", a.record);
  const link = document.getElementById("psgr-answer-link") as HTMLAnchorElement | null;
  // Only our own tail pages: the href is the server's, but nothing else belongs here.
  if (link && a.tail_href && a.tail && /^\/fleet\/[A-Z0-9-]+$/.test(a.tail_href)) {
    link.href = a.tail_href;
    link.textContent = `See ${a.tail}'s page`;
    link.classList.remove("hidden");
  }
  box.classList.remove("hidden");
}
