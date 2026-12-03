/**
 * "It had Starlink" / "It didn't" on a flown flight's page
 * (src/components/check-flight/flown-report.tsx, src/server/flown-report.ts).
 * A tap sends one short line to our own host: the traveller's word, then the
 * words the page put on the leg (flight, date, airport, the page's scope).
 * This browser keeps which legs the server took its answer for, so the
 * buttons give way to the answer on a later visit; nothing else is kept, and
 * nothing about the traveller is sent.
 */
import { FLOWN_SAID, type FlownSaid } from "../observability/view-words";

// In pieces so the bundle holds no address a crawler can lift and request.
const TAP_PATH = ["", "static", "flown", "report"];
const STORE_KEY = "flown_reports_v1";
/** Answers kept in this browser; the oldest go first. */
const KEEP = 100;

const THANKS: Record<FlownSaid, string> = {
  had: "Thanks. You said it had Starlink.",
  didnt: "Thanks. You said it didn't have Starlink.",
};
/** The server answers 202 only when it holds this connection's answer. */
const UNHEARD = "Thanks, but we couldn't count that answer.";

const isSaid = (v: unknown): v is FlownSaid => FLOWN_SAID.some((s) => s === v);

function told(): Record<string, FlownSaid> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Record<string, unknown>;
    const out: Record<string, FlownSaid> = {};
    for (const [k, v] of Object.entries(raw)) if (isSaid(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function keep(key: string, said: FlownSaid): void {
  try {
    const all = told();
    delete all[key];
    all[key] = said;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) delete all[k];
    localStorage.setItem(STORE_KEY, JSON.stringify(all));
  } catch {
    // Not kept: the buttons come back on the next visit.
  }
}

/** Whether the server holds the answer: a 202, and nothing else. */
async function send(line: string): Promise<boolean> {
  try {
    // The browser's own word that a program is driving it (WebDriver).
    if (navigator.webdriver) return false;
    const res = await fetch(TAP_PATH.join("/"), {
      method: "POST",
      body: line,
      headers: { "Content-Type": "text/plain" },
      credentials: "omit",
      keepalive: true,
    });
    return res.status === 202;
  } catch {
    return false;
  }
}

function showTold(leg: HTMLElement, words: string): void {
  const buttons = leg.querySelector<HTMLElement>("[data-flown-buttons]");
  const thanks = leg.querySelector<HTMLElement>("[data-flown-thanks]");
  if (buttons) buttons.hidden = true;
  if (thanks) {
    thanks.textContent = words;
    thanks.hidden = false;
  }
}

export function wireFlownReports(): void {
  const legs = document.querySelectorAll<HTMLElement>("[data-flown-report]");
  if (legs.length === 0) return;
  const answered = told();
  for (const leg of Array.from(legs)) {
    const key = leg.getAttribute("data-flown-report") ?? "";
    const before = answered[key];
    if (before) {
      showTold(leg, THANKS[before]);
      continue;
    }
    let sent = false;
    leg.addEventListener("click", (e: Event) => {
      const button = (e.target as Element | null)?.closest?.("[data-said]");
      const said = button?.getAttribute("data-said");
      if (!isSaid(said) || sent || told()[key]) return;
      sent = true;
      void send(`${said} ${key}`).then((heard) => {
        if (heard) keep(key, said);
        showTold(leg, heard ? THANKS[said] : UNHEARD);
      });
    });
  }
}
