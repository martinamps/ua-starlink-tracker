import { fmt, utcDayTime } from "../../components/ui/format";
import { legTransform, scheduledAloft, scheduledShare } from "../air-position";
import { meterWidth } from "../meter";
import { onReady } from "../ready";

/**
 * /fleet's registry is open in the HTML. On a phone it is about 20,000px of
 * tails, so it folds shut here, unless the visit came for the registry itself
 * (#tail-registry) or one of its rows (#t-{tail}). A later jump to either,
 * by a link on the page or by the address, opens it again.
 */
const NARROW = "(max-width: 767px)";

function hashTarget(hash: string): HTMLElement | null {
  let id: string;
  try {
    id = decodeURIComponent(hash.slice(1));
  } catch {
    return null;
  }
  return id ? document.getElementById(id) : null;
}

const targets = (fold: HTMLDetailsElement, el: HTMLElement | null) => !!el && fold.contains(el);

onReady(() => {
  const folds = document.querySelectorAll<HTMLDetailsElement>("details[data-fold-narrow]");
  const landing = hashTarget(location.hash);
  for (const fold of folds) {
    if (window.matchMedia(NARROW).matches && !targets(fold, landing)) fold.open = false;
  }
  // Opened before the browser scrolls, so the jump lands on the open fold;
  // this also covers a second tap on a link whose hash is already current,
  // which fires no hashchange.
  document.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href^='#']");
    if (!link) return;
    const el = hashTarget(link.hash);
    for (const fold of folds) if (targets(fold, el)) fold.open = true;
  });
  window.addEventListener("hashchange", () => {
    const el = hashTarget(location.hash);
    for (const fold of folds) {
      if (targets(fold, el) && !fold.open) {
        fold.open = true;
        el?.scrollIntoView();
      }
    }
  });
});

/**
 * The in-the-air block was drawn for the second the server rendered it, and
 * the page may come from a cache. Every half minute each leg is placed again
 * by its own scheduled times: a plane moves on, one past its arrival leaves
 * the map and the board, and one whose departure came brings itself in (the
 * page carries the hour's coming departures, hidden). Times only, as on the
 * server: still an estimate.
 */
/** The board's open list keeps the first rows still in the air, landing
 * soonest first; every other row goes under "the rest", which shows only
 * while one of them is in the air. */
function shelveRows(root: HTMLElement): void {
  const top = root.querySelector<HTMLElement>(".js-air-top");
  const rest = root.querySelector(".js-air-rest");
  const more = root.querySelector<HTMLElement>(".js-air-more");
  if (!top || !rest || !more) return;
  const open = Number(top.dataset.open) || 0;
  const rows = [...root.querySelectorAll<HTMLElement>(".js-air-row")].sort(
    (a, b) => Number(a.dataset.arr) - Number(b.dataset.arr)
  );
  let placed = 0;
  let restUp = 0;
  for (const row of rows) {
    if (!row.hidden && placed < open) {
      top.append(row);
      placed++;
    } else {
      rest.append(row);
      if (!row.hidden) restUp++;
    }
  }
  more.hidden = restUp === 0;
}

function tickInTheAir(root: HTMLElement): void {
  const now = Math.floor(Date.now() / 1000);
  const legOf = (el: Element) => ({
    dep: Number(el.getAttribute("data-dep")),
    arr: Number(el.getAttribute("data-arr")),
  });
  let aloft = 0;
  for (const row of root.querySelectorAll<HTMLElement>(".js-air-row")) {
    const { dep, arr } = legOf(row);
    const up = scheduledAloft(dep, arr, now);
    row.hidden = !up;
    if (!up) continue;
    aloft++;
    const fill = row.querySelector<HTMLElement>(".js-air-meter > div");
    if (fill) fill.style.width = meterWidth(scheduledShare(dep, arr, now));
  }
  shelveRows(root);
  let drawn = 0;
  for (const el of root.querySelectorAll<SVGElement>(".js-air-leg, .js-air-plane")) {
    const { dep, arr } = legOf(el);
    const up = scheduledAloft(dep, arr, now);
    if (up) el.removeAttribute("display");
    else el.setAttribute("display", "none");
    const nums = el.getAttribute("data-curve")?.split(" ").map(Number);
    if (!up || !nums || nums.length !== 6) continue;
    if (el.classList.contains("js-air-plane")) drawn++;
    const [x0, y0, cx, cy, x2, y2] = nums;
    el.setAttribute(
      "transform",
      legTransform({ x0, y0, cx, cy, x2, y2 }, scheduledShare(dep, arr, now))
    );
  }
  const board = root.querySelector<HTMLElement>(".js-air-board");
  if (board) board.hidden = aloft === 0;
  const count = root.querySelector(".js-air-count");
  if (count) count.textContent = fmt(aloft);
  const none = root.querySelector<HTMLElement>(".js-air-none");
  if (none) none.hidden = aloft > 0;
  const dot = root.querySelector<HTMLElement>(".status-dot");
  if (dot) dot.hidden = aloft === 0;
  const off = root.querySelector<HTMLElement>(".js-air-offmap");
  const offN = root.querySelector(".js-air-offmap-n");
  if (off && offN) {
    off.hidden = aloft === drawn;
    offN.textContent = fmt(Math.max(0, aloft - drawn));
  }
  const asOf = root.querySelector(".js-air-asof");
  if (asOf) asOf.textContent = utcDayTime(now);
}

onReady(() => {
  const root = document.querySelector<HTMLElement>(".js-air");
  if (!root) return;
  tickInTheAir(root);
  setInterval(() => {
    if (!document.hidden) tickInTheAir(root);
  }, 30_000);
});
