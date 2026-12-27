/**
 * A list row that names a flight with its day ("AS2406 BZN → SEA MON 1:55 PM")
 * links the flight's undated page: the address in search, and the only one a
 * crawler should find, since each flight's days are pages without end. That
 * page answers for the next departure, which is often another day's. So the
 * row carries the day and the leg it names (components/flight-day.ts), and its
 * link takes them on when a person presses it, before the browser reads where
 * the press leads.
 */
import { answerPath } from "./answer-path";

/** The link's own address for its day and leg; null where it names no day. */
export function dayAddress(href: string, named: string | undefined): string | null {
  const [d, o, a] = (named ?? "").split(" ");
  const f = href.split("/").pop();
  return d && f ? answerPath({ f, d, o, a }) : null;
}

/** A finger or any mouse button going down, the menu that copies an address or
 * opens a tab, and the click that Enter sends with no pointer before it. */
const PRESSES = ["pointerdown", "contextmenu", "click"];

export function wireFlightDays(): void {
  const press = (e: Event) => {
    const link = (e.target as Element | null)?.closest?.("a[data-day]");
    if (!(link instanceof HTMLAnchorElement)) return;
    const to = dayAddress(link.pathname, link.dataset.day);
    // Once: a press is a pointerdown and then a click.
    link.removeAttribute("data-day");
    if (to) link.setAttribute("href", to);
  };
  // Captured, so nothing on the way down can stop it.
  for (const type of PRESSES) document.addEventListener(type, press, true);
}
