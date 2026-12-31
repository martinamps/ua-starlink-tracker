/**
 * The address bar, written once the visitor counter has read it. The counter's
 * script counts a page view under the address it finds when it runs, and on a
 * slow connection it can run after ours: the view would then go to the address
 * of an answer, without the `utm_source` the visitor came with. So a new
 * address waits until the counter has run or the page has loaded, which its
 * script's failure holds up no longer. It also waits no longer than a link
 * pressed, so Back finds it, or LONGEST_WAIT_MS on a script that hangs.
 */
const LONGEST_WAIT_MS = 10_000;

let next: string | null = null;
let waited = false;
let watching = false;

const counterToCome = () =>
  !waited &&
  (document.readyState === "loading" || document.readyState === "interactive") &&
  !(window as unknown as { plausible?: unknown }).plausible;

function write(): void {
  if (next === null) return;
  history.replaceState(null, "", next);
  next = null;
}

export function setAddress(to: string): void {
  next = to;
  if (!counterToCome()) {
    write();
    return;
  }
  if (watching) return;
  watching = true;
  window.addEventListener("load", write);
  window.addEventListener("click", (e) => {
    if ((e.target as Element | null)?.closest?.("a[href]")) write();
  });
  setTimeout(() => {
    waited = true;
    write();
  }, LONGEST_WAIT_MS);
}
