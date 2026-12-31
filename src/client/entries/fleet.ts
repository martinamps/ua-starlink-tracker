import { fmt, utcDayTime } from "../../components/ui/format";
import {
  AIR_DATA_ID,
  type AirData,
  type AirLeg,
  BOARD_OPEN,
  airAloft,
  airFrame,
  airPlanesSvg,
  airRouteSvg,
  airRowHtml,
  expandAir,
} from "../air-board";
import { watchFleetSteps } from "../fleet-steps";
import { initHangarReplay } from "../hangar-replay";
import { onReady } from "../ready";
import { wireSinceVisit } from "../since-visit";
import { HANGAR_ID, LIKELY_ID, watchFleetViews } from "../view-count";

/**
 * /fleet's long lists are open in the HTML: the registry (on a phone about
 * 20,000px of tails), and the pipeline's hangar notes and last 14 days, which
 * stood between the type list and the hangar. On a phone they fold shut here,
 * unless the visit came for one of them or for a row inside (#t-{tail}). A
 * later jump to one, by a link on the page or by the address, opens it again.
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

onReady(wireSinceVisit);

onReady(() => {
  watchFleetViews(
    document.querySelector(`#${HANGAR_ID} .fam-container`),
    () => window.matchMedia(NARROW).matches,
    document.getElementById(LIKELY_ID)
  );
  watchFleetSteps(
    {
      chips: document.getElementById("fleet-types"),
      check: document.getElementById("fleet-check-link"),
      free: document.getElementById("fleet-free-link"),
      find: document.querySelector<HTMLFormElement>("#find form"),
      missed: !!document.querySelector("#fleet-search-result[data-miss]"),
    },
    () => window.matchMedia(NARROW).matches
  );
});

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
 * The in-the-air block, drawn from the page's data block: the planes, the
 * route lines and the board. The data holds every leg in the air when the
 * page was made and every one leaving within the hour after, so each half
 * minute the block is placed again for the browser's clock while the data
 * covers it. Past that it is placed once more for the data's last second,
 * says so, and stops: a count is never stamped with a time it can't speak for.
 */
function readAirData(): AirData | null {
  const el = document.getElementById(AIR_DATA_ID);
  if (!el?.textContent) return null;
  try {
    return JSON.parse(el.textContent) as AirData;
  } catch {
    return null;
  }
}

function drawInTheAir(root: HTMLElement, data: AirData, legs: AirLeg[]): boolean {
  const { at, stale } = airFrame(data, Math.floor(Date.now() / 1000));
  const aloft = legs.filter((l) => airAloft(l, at));
  const drawn = aloft.filter((l) => l.curve);

  const routes = root.querySelector(".js-air-routes");
  if (routes) routes.innerHTML = drawn.map(airRouteSvg).join("");
  const planes = root.querySelector(".js-air-planes");
  if (planes) planes.innerHTML = airPlanesSvg(drawn, at);

  const top = root.querySelector(".js-air-top");
  if (top) {
    top.innerHTML = aloft
      .slice(0, BOARD_OPEN)
      .map((l) => airRowHtml(l, data.zones, at))
      .join("");
  }
  const more = root.querySelector<HTMLDetailsElement>(".js-air-more");
  const rest = root.querySelector(".js-air-rest");
  if (more && rest) {
    more.hidden = aloft.length <= BOARD_OPEN;
    // Built only while open: at a busy hour that is hundreds of rows.
    rest.innerHTML = more.open
      ? aloft
          .slice(BOARD_OPEN)
          .map((l) => airRowHtml(l, data.zones, at))
          .join("")
      : "";
  }

  const n = aloft.length;
  const count = root.querySelector(".js-air-count");
  if (count) count.textContent = fmt(n);
  const set = (sel: string, hidden: boolean) => {
    const el = root.querySelector<HTMLElement>(sel);
    if (el) el.hidden = hidden;
  };
  set(".js-air-none", n > 0);
  set(".status-dot", n === 0 || stale);
  set(".js-air-board", n === 0);
  set(".js-air-stale", !stale);
  set(".js-air-offmap", n === drawn.length);
  const offN = root.querySelector(".js-air-offmap-n");
  if (offN) offN.textContent = fmt(n - drawn.length);
  const asOf = root.querySelector(".js-air-asof");
  if (asOf) asOf.textContent = utcDayTime(at);
  return !stale;
}

onReady(() => {
  const root = document.querySelector<HTMLElement>(".js-air");
  const data = readAirData();
  if (!root || !data) return;
  const legs = expandAir(data);
  root.querySelector(".js-air-reload")?.addEventListener("click", () => location.reload());
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (!drawInTheAir(root, data, legs) && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  // Before the stale return: a page that loads already past its data (a
  // browser clock running fast) still fills the fold when it is opened.
  root.querySelector(".js-air-more")?.addEventListener("toggle", tick);
  tick();
  if (airFrame(data, Math.floor(Date.now() / 1000)).stale) return;
  timer = setInterval(() => {
    if (!document.hidden) tick();
  }, 30_000);
  // A tab woken from sleep, brought back to the front or restored from the
  // back-forward cache is placed at once, not up to half a minute later.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) tick();
  });
  window.addEventListener("pageshow", tick);
});

onReady(initHangarReplay);
