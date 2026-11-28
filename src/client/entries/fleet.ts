import { onReady } from "../ready";

/**
 * /fleet's registry is open in the HTML. On a phone it is about 20,000px of
 * tails, so it folds shut here, unless the visit came for one of its rows
 * (#t-{tail}). A later jump to a row opens it again.
 */
const NARROW = "(max-width: 767px)";

function rowTarget(fold: HTMLDetailsElement): boolean {
  const id = decodeURIComponent(location.hash.slice(1));
  if (!id) return false;
  const el = document.getElementById(id);
  return !!el && fold.contains(el) && el !== fold;
}

onReady(() => {
  const folds = document.querySelectorAll<HTMLDetailsElement>("details[data-fold-narrow]");
  for (const fold of folds) {
    if (window.matchMedia(NARROW).matches && !rowTarget(fold)) fold.open = false;
  }
  window.addEventListener("hashchange", () => {
    for (const fold of folds) {
      if (rowTarget(fold)) {
        fold.open = true;
        document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
      }
    }
  });
});
