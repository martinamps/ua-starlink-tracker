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
