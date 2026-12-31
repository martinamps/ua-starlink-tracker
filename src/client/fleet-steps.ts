/**
 * What a fleet list's (/fleet) visit does next, counted as fleet_page.step
 * (observability/view-words.ts FLEET_STEP_WORDS): a type chip, "Check your
 * flight", "Starlink is free", the find box taken up and sent, and a search
 * that came back with nothing. The page's own view and its hangar are
 * watchFleetViews' (view-count.ts); these are the ways on from it, so a read
 * can tell which one a visit took, and how often the box finds nothing.
 *
 * Nothing typed is read but whether the box is empty, and nothing about the
 * chip, the type or the visitor goes with the word.
 */
import type { FleetStepWord, ScreenWidth } from "../observability/view-words";
import { arrivedFresh, countFleetStep, onceLookedAt } from "./view-count";

/** The parts of the page a step is taken from; null where this site's list has none. */
export interface FleetStepParts {
  /** The type chips under the count (components/fleet/type-chips.tsx). */
  chips: Element | null;
  /** "Check your flight" and "Starlink is free for …" (components/fleet/answer-note.tsx). */
  check: Element | null;
  free: Element | null;
  /** The find box's form (components/fleet/search.tsx). */
  find: HTMLFormElement | null;
  /** The page is the box's answer, and it matched nothing. */
  missed: boolean;
}

/** A link followed: a tap, a click, or a middle click into a new tab. */
function onFollow(el: Element, links: string, then: () => void): void {
  const followed = (e: Event) => {
    if ((e.target as Element | null)?.closest?.(links)) then();
  };
  el.addEventListener("click", followed);
  el.addEventListener("auxclick", (e) => {
    if ((e as MouseEvent).button === 1) followed(e);
  });
}

/**
 * On a fresh arrival, once the page is on a screen: each step at most once a
 * page view. Sending the box sends its focus first, where that went unseen (a
 * keyboard's Go with the field already taken up), so sent never exceeds
 * focused. `screen` is read when the page is looked at, as the page's own
 * view reads it, so every step reads over that view.
 */
export function watchFleetSteps(parts: FleetStepParts, narrow: () => boolean): void {
  let fresh: boolean;
  try {
    fresh = arrivedFresh();
  } catch {
    fresh = false;
  }
  if (!fresh) return;
  onceLookedAt(() => {
    const screen: ScreenWidth = narrow() ? "narrow" : "wide";
    const sent = new Set<FleetStepWord>();
    const step = (word: FleetStepWord) => {
      if (sent.has(word)) return;
      sent.add(word);
      countFleetStep(word, screen);
    };
    try {
      if (parts.missed) step("flmiss");
      if (parts.chips) onFollow(parts.chips, "a[href]", () => step("flchip"));
      if (parts.check) onFollow(parts.check, "a[href]", () => step("flcheck"));
      if (parts.free) onFollow(parts.free, "a[href]", () => step("flfree"));
      const form = parts.find;
      const box = form?.querySelector<HTMLInputElement>('input[name="q"]');
      if (form && box) {
        const focused = () => step("flfocus");
        if (document.activeElement === box) focused();
        box.addEventListener("focus", focused);
        form.addEventListener("submit", () => {
          if (!box.value.trim()) return;
          focused();
          step("flsent");
        });
      }
    } catch {
      // Counting never gets in the way of the page.
    }
  });
}
