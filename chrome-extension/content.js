/**
 * Google Flights content script. Finds flight cards, resolves each tracked
 * flight to a claim-ladder answer via the background worker, and renders a
 * compact badge for verified / installed / high-probability-predicted flights.
 *
 * Resilience posture: Google's class names are obfuscated and churn, so
 * discovery leans on the semantic Travel Impact Model data attribute first
 * and treats every class-name selector as an optional fast path. Any failure
 * — markup drift, API outage, extension reload — degrades to "no badge",
 * never to a wrong badge or an error surfaced to the page.
 */

(() => {
  const lib = typeof globalThis !== "undefined" ? globalThis.StarlinkTrackerLib : null;
  if (!lib || typeof chrome === "undefined" || !chrome.runtime) return;

  const DEBUG = false;
  const log = (...args) => DEBUG && console.log("[Starlink Tracker]", ...args);

  // Google Flights result-card class — an optional fast path, not a
  // requirement: the TIM attribute anchor below survives class renames.
  const LEGACY_CARD_SELECTOR = ".pIav2d";
  const TIM_ATTR = "data-travelimpactmodelwebsiteurl";
  const CARD_HINT_SELECTOR = `${LEGACY_CARD_SELECTOR},[${TIM_ATTR}]`;

  // Caps a runaway pass (selector drift matching everything) before it can
  // hammer the API; unbadged cards are retried by later passes.
  const MAX_NEW_LOOKUPS_PER_PASS = 40;
  const MAX_SEGMENTS_PER_CARD = 4;
  const MAX_ATTR_SCAN_ELEMENTS = 400;

  const lookup = lib.createClaimLookup((message) => chrome.runtime.sendMessage(message));
  // Settled cards → {signature, badged, badge, tier}. Keyed by element so Google's
  // in-place re-renders (which strip our badges) can be repaired from memory.
  let settledCards = new WeakMap();
  // Bumped on every navigation; a pass that started under an older generation
  // must not badge (or retire) cards that now show a different search.
  let generation = 0;

  // ── page/card parsing ──────────────────────────────────────────────────────

  /** The date the page itself shows, or null: a badge link to a dated page
   * needs a date the page gave, never today's stand-in. */
  function pageDateShown() {
    try {
      for (const el of document.querySelectorAll(`[${TIM_ATTR}]`)) {
        const segments = lib.parseTimSegments(el.getAttribute(TIM_ATTR) || "");
        if (segments.length) return segments[0].date;
      }
      const hashMatch = window.location.hash.match(/;d:(\d{4}-\d{2}-\d{2})/);
      if (hashMatch) return hashMatch[1];
    } catch {
      // no date shown
    }
    return null;
  }

  /**
   * A stable per-result element: the enclosing <li>, or the ARIA list item the
   * booking page wraps its selected flight in. The itinerary attribute itself
   * sits on a zero-size node inside the emissions block, so falling back to it
   * pinned the corner badge over the CO2e figure.
   */
  function canonicalCard(el) {
    return el.closest("li") || el.closest('[role="listitem"]') || el;
  }

  function findFlightCards() {
    const cards = new Set();
    for (const el of document.querySelectorAll(CARD_HINT_SELECTOR)) {
      cards.add(canonicalCard(el));
    }
    return cards;
  }

  /** Every Travel Impact Model URL carried by a card, itself included. */
  function timUrls(card) {
    const urls = card.hasAttribute?.(TIM_ATTR) ? [card.getAttribute(TIM_ATTR) || ""] : [];
    for (const el of card.querySelectorAll(`[${TIM_ATTR}]`)) {
      urls.push(el.getAttribute(TIM_ATTR) || "");
    }
    return urls;
  }

  /** The itinerary a card shows now, for spotting an element Google reused. */
  function cardSignature(card) {
    // Deduped: an expanded card repeats its own itinerary URL.
    return [...new Set(timUrls(card))].sort().join("|");
  }

  function cardText(card) {
    return `${card.innerText || ""} ${
      card.querySelector("[aria-label]")?.getAttribute("aria-label") || ""
    }`;
  }

  const BADGE_SELECTOR = ".starlink-wifi-badge";

  /**
   * The card's text as the page prints it, without our own badge: the badge
   * is hidden for the length of the read, so the lines fall as they would
   * with no extension installed. Only an attribute changes, which the
   * observer below does not watch.
   */
  function pageTextOf(card) {
    const hidden = [];
    try {
      for (const badge of card.querySelectorAll(BADGE_SELECTOR)) {
        hidden.push([badge, badge.style.display]);
        badge.style.display = "none";
      }
      return card.innerText || "";
    } finally {
      for (const [badge, display] of hidden) badge.style.display = display;
    }
  }

  /**
   * The one aircraft type the card states for `flightNumber`, or null. The
   * reader gets the page's language and the card's aria-labels too: it sends
   * nothing unless it can rule out another operator (lib.statedAircraftType).
   * Our own badge is left out of both: its label says "not a partner
   * airline's", which the reader would take for an operator line.
   */
  function statedTypeOn(card, flightNumber, segmentCount, decoded) {
    const labels = [];
    for (const el of card.querySelectorAll("[aria-label]")) {
      if (el.closest(BADGE_SELECTOR)) continue;
      labels.push(el.getAttribute("aria-label") || "");
    }
    return lib.statedAircraftType(pageTextOf(card), {
      flightNumber,
      segmentCount,
      decoded,
      lang: document.documentElement.lang || "",
      labels: labels.join("\n"),
    });
  }

  function attrFlightNumber(card, codes) {
    const elements = card.querySelectorAll("*");
    const scanLimit = Math.min(elements.length, MAX_ATTR_SCAN_ELEMENTS);
    for (let i = 0; i < scanLimit; i++) {
      for (const attr of elements[i].attributes) {
        const flightNumber = lib.parseAttrFlightNumber(attr.value, codes);
        if (flightNumber) return flightNumber;
      }
    }
    return null;
  }

  /**
   * Flight segments for one card as {segments: [{flightNumber, date|null}],
   * complete, decoded}, most-reliable source first. `decoded` is true only
   * when the card's own itinerary data gave the segments: a count guessed from
   * text is good enough to look a flight up, never to read its aircraft type. `complete` is false when the
   * itinerary has a leg we cannot judge (untracked carrier, or more legs than
   * we look up): the weakest-leg rule cannot vouch for such a card, so it gets
   * no badge. The heuristic paths only ever see our own carriers and are
   * treated as complete.
   *
   * A card whose itinerary data DECODED but named no tracked carrier returns no
   * segments without consulting the heuristics — the itinerary already settled
   * "not a tracked airline", and a text match on top of that would be a false
   * positive.
   * When nothing decodes (the attribute is absent, or Google changed the
   * itinerary encoding) the heuristics still run: gating them on the attribute's
   * mere presence made an encoding change silently badge nothing, which is the
   * drift this extractor exists to survive.
   */
  function extractSegments(card) {
    const tim = lib.timCardSegments(timUrls(card));
    if (tim.parsed) {
      return {
        segments: tim.segments.slice(0, MAX_SEGMENTS_PER_CARD),
        complete: tim.untrackedLegs === 0 && tim.segments.length <= MAX_SEGMENTS_PER_CARD,
        decoded: true,
      };
    }

    // Both heuristics run behind the airline-name gate: only carriers actually
    // named on the card may be matched out of its text or attribute soup.
    const text = cardText(card);
    const codes = lib.carriersNamedIn(text);
    if (codes.length === 0) return { segments: [], complete: true, decoded: false };

    const flightNumber = attrFlightNumber(card, codes);
    if (flightNumber) {
      return { segments: [{ flightNumber, date: null }], complete: true, decoded: false };
    }

    return {
      segments: lib
        .extractFlightNumbersFromText(text)
        .slice(0, MAX_SEGMENTS_PER_CARD)
        .map((fn) => ({ flightNumber: fn, date: null })),
      complete: true,
      decoded: false,
    };
  }

  // ── badge rendering ────────────────────────────────────────────────────────

  /**
   * The badge: a link to the flight's page when `href` is one, else plain.
   * The link opens in a new tab, on a click or Enter only, and sends no
   * referrer; the result row it sits in never sees the click (see
   * keepFromRow).
   */
  function buildBadge(claim, title, href) {
    const colors = lib.badgeColors(claim);
    const badge = document.createElement(href ? "a" : "span");
    badge.className = lib.badgeClass(claim);
    const fullTitle = href ? lib.linkTitle(title, href) : title;
    badge.title = fullTitle;
    badge.textContent = lib.badgeLabel(claim);
    if (href) {
      badge.href = href;
      badge.target = "_blank";
      badge.rel = "noopener noreferrer";
    } else {
      // A title tooltip never reaches keyboard, touch or screen-reader users.
      badge.setAttribute("role", "img");
    }
    badge.setAttribute("aria-label", `${badge.textContent}. ${fullTitle}`);
    badge.style.cssText = badgeStyle(
      [
        "margin-left: 12px",
        "display: inline-flex",
        "align-items: center",
        "font-size: 13px",
        `color: ${colors.fg}`,
        `background: ${colors.bg}`,
        "padding: 2px 10px",
        "border-radius: 12px",
        "font-weight: 500",
      ],
      href
    );
    return badge;
  }

  // A link keeps the badge's look: no underline, the pointer that says it
  // can be clicked.
  function badgeStyle(rules, isLink) {
    return (isLink ? [...rules, "text-decoration: none", "cursor: pointer"] : rules).join("; ");
  }

  const BADGE_LINK_SELECTOR = "a.starlink-wifi-badge";
  // Everything a result row may answer to by expanding or selecting itself.
  // Enter and Space are the keys that act; Tab and the rest pass.
  const ROW_EVENTS = [
    "click",
    "auxclick",
    "dblclick",
    "mousedown",
    "mouseup",
    "pointerdown",
    "pointerup",
    "touchstart",
    "touchend",
    "keydown",
    "keyup",
    "keypress",
  ];

  /**
   * Stops an event on our badge link before any of the page's own listeners,
   * capturing ones included, can see it: this listener sits on the window,
   * the first stop of every event's path. Only propagation stops, never the
   * default action, so the browser still opens the link (and a middle or
   * modified click still opens it as the person asked).
   */
  function keepFromRow(event) {
    try {
      const target = event.target;
      if (!target || target.nodeType !== 1 || !target.closest(BADGE_LINK_SELECTOR)) return;
      if (event.type.startsWith("key") && event.key !== "Enter" && event.key !== " ") return;
      event.stopPropagation();
    } catch {
      // never throw into the page
    }
  }

  // v1's exact insertion point, kept as a fast path while the classes exist.
  function insertInline(card, badge) {
    const timeContainer = card.querySelector(".zxVSec.YMlIz.tPgKwe.ogfYpf");
    const timeSpan = timeContainer?.querySelector("span.mv1WYe");
    if (!timeSpan || !timeSpan.parentNode) return false;
    timeSpan.parentNode.insertBefore(badge, timeSpan.nextSibling);
    // The time row truncates with an ellipsis where it is narrow (the booking
    // page's selected flight), which hid the badge entirely; use the corner.
    // An expanded card hides the row (zero width), which would hide it too.
    const row = timeContainer.getBoundingClientRect();
    if (row.width === 0 || badge.getBoundingClientRect().right > row.right + 1) {
      badge.remove();
      return false;
    }
    return true;
  }

  // Layout-independent fallback: pin to the result row's corner. Needs no
  // knowledge of the card's internals, so it survives markup drift.
  function insertCorner(card, badge, claim) {
    const row = canonicalCard(card);
    const colors = lib.badgeColors(claim);
    row.style.position = "relative";
    badge.style.cssText = badgeStyle(
      [
        "position: absolute",
        "top: -3px",
        "left: -6px",
        "display: inline-flex",
        "align-items: center",
        "font-size: 9px",
        `color: ${colors.fg}`,
        `background: ${colors.bg}`,
        "padding: 1px 5px",
        "border-radius: 8px",
        "font-weight: 500",
        "white-space: nowrap",
        "z-index: 10",
        "box-shadow: 0 1px 2px rgba(0,0,0,0.08)",
      ],
      badge.tagName === "A"
    );
    row.insertBefore(badge, row.firstChild);
  }

  function removeBadge(card) {
    try {
      retire(card.querySelector(BADGE_SELECTOR));
    } catch {
      // removal is cosmetic
    }
  }

  /** Our own removals are marked so the observer doesn't "repair" them. */
  function retire(badge) {
    if (!badge) return;
    badge.dataset.starlinkRetired = "1";
    badge.remove();
  }

  /** `key` names the itinerary the badge answers for, so a card Google
   * patches in place with a different flight never keeps the old answer. */
  function addBadge(card, claim, key, title, href) {
    try {
      const existing = card.querySelector(".starlink-wifi-badge");
      if (existing) {
        if (
          existing.dataset.starlinkKey === key &&
          existing.dataset.starlinkStatus === claim.status
        ) {
          return;
        }
        retire(existing);
      }
      const badge = buildBadge(claim, title, href);
      badge.dataset.starlinkKey = key;
      badge.dataset.starlinkStatus = claim.status;
      const wantInline = window.innerWidth >= 1024;
      if (wantInline && insertInline(card, badge)) return;
      insertCorner(card, badge, claim);
    } catch (err) {
      log("badge insert failed", err);
    }
  }

  // ── "Starlink only" filter ─────────────────────────────────────────────────

  // Dims, never hides: Google's result list is virtualized, and a card we
  // have no answer for may still be the flight the user wants.
  const TIER_CLASSES = Object.freeze({ no: "starlink-only-dim", maybe: "starlink-only-maybe" });
  const TIER_CLASS_SELECTOR = Object.values(TIER_CLASSES)
    .map((c) => `.${c}`)
    .join(",");
  // In memory for the life of the tab: persisting it would need the "storage"
  // permission, which the manifest deliberately doesn't ask for.
  let starlinkOnly = false;
  let filterChip = null;

  function ensureFilterChip() {
    if (filterChip?.isConnected) return;
    filterChip = document.createElement("button");
    filterChip.type = "button";
    filterChip.className = "starlink-only-toggle";
    filterChip.textContent = "Starlink only";
    filterChip.title =
      "Dim flights without a Starlink badge. Flights with better-than-even Starlink odds but no badge are dimmed less.";
    filterChip.setAttribute("aria-pressed", String(starlinkOnly));
    filterChip.addEventListener("click", () => {
      starlinkOnly = !starlinkOnly;
      filterChip.setAttribute("aria-pressed", String(starlinkOnly));
      applyFilter();
    });
    document.body.appendChild(filterChip);
  }

  function clearTier(card) {
    card.classList.remove(...Object.values(TIER_CLASSES));
  }

  /** Dims settled cards by tier while the toggle is on: a no fully, a maybe
   * lightly. The chip shows only on pages where we answered for at least one
   * card. */
  function applyFilter() {
    try {
      let answered = false;
      for (const card of findFlightCards()) {
        const entry = settledCards.get(card);
        const tier = entry && entry.signature === cardSignature(card) ? entry.tier : null;
        if (tier) answered = true;
        for (const [name, cls] of Object.entries(TIER_CLASSES)) {
          card.classList.toggle(cls, starlinkOnly && tier === name);
        }
      }
      if (answered) ensureFilterChip();
      if (filterChip) filterChip.hidden = !answered;
    } catch (err) {
      log("filter failed", err);
    }
  }

  // ── main pass ──────────────────────────────────────────────────────────────

  // Lookups per pass run this many cards at a time: a pass used to cost the
  // sum of every lookup's latency, and one FR24-fallback flight (~2 s) held up
  // every card behind it.
  const CARD_CONCURRENCY = 3;

  /** True when the card needs no further passes. */
  async function processCard(card, pageDate, shownDate, budget, gen) {
    const signature = cardSignature(card);
    const { segments, complete, decoded } = extractSegments(card);
    if (segments.length === 0 || !complete) {
      // Nothing tracked here, or a leg we cannot judge — settled for this card.
      removeBadge(card);
      settledCards.set(card, { signature, badged: false });
      return true;
    }

    // Each TIM leg is its own lookup, two legs sharing a number included:
    // they can fly different aircraft.
    const legs = segments.map((seg) => lib.legOf(seg));
    // The aircraft type the card itself shows, read only for an airline that
    // is answered by stated type, and only on a one-flight card.
    const wantsType = segments.some((seg) => lib.wantsAircraftType(seg.flightNumber));
    const statedType = wantsType
      ? statedTypeOn(card, segments[0].flightNumber, segments.length, decoded)
      : null;
    const types = segments.map((seg) =>
      lib.wantsAircraftType(seg.flightNumber) ? statedType : null
    );
    const keys = segments.map((seg, i) =>
      lib.claimKey(seg.flightNumber, seg.date || pageDate, legs[i], types[i])
    );

    // Respect the per-pass network budget BEFORE marking processed, so
    // skipped cards get picked up by a later pass.
    for (const key of keys) {
      if (!lookup.isKnown(key)) {
        if (budget.remaining <= 0) return false;
        budget.remaining--;
      }
    }

    const outcomes = await Promise.all(
      segments.map((seg, i) =>
        lookup.get(seg.flightNumber, seg.date || pageDate, legs[i], types[i])
      )
    );
    // The page moved on while this card waited; its answer belongs to a search
    // that is no longer on screen, and settledCards is a new map.
    if (gen !== generation) return true;

    // `segment` rides through combineClaims, which copies the leg it picks,
    // so the link opens the leg that set the badge.
    const claims = outcomes.map((outcome, i) => ({
      ...outcome.claim,
      flightNumber: segments[i].flightNumber,
      segment: i,
    }));
    const combined = {
      ...lib.combineClaims(claims),
      oneFlight: decoded && segments.length === 1,
    };
    const badged = lib.shouldBadge(combined);
    const linked = segments[combined.segment];
    const badge = badged
      ? {
          claim: combined,
          key: keys.join("+"),
          title: lib.cardBadgeTitle(combined, claims),
          href: linked
            ? lib.flightPageUrl(
                linked.flightNumber,
                linked.date || shownDate,
                legs[combined.segment]
              )
            : null,
        }
      : null;
    if (badge) {
      addBadge(card, badge.claim, badge.key, badge.title, badge.href);
      log("badged", badge.key, combined.status);
    } else {
      removeBadge(card);
    }

    // Only a settled answer retires the card. Retiring it on a transient
    // failure would strand it unbadged for the rest of the session: nothing
    // else clears settledCards short of an SPA navigation.
    const settled = outcomes.every((outcome) => !outcome.retryable);
    if (settled) {
      settledCards.set(card, {
        signature,
        badged,
        badge,
        tier: lib.filterTier(combined),
        // A card answered by stated type is looked up again when the type it
        // shows changes: opening its details is what first shows one.
        ...(wantsType
          ? {
              wantsType,
              typeOf: { flightNumber: segments[0].flightNumber, count: segments.length, decoded },
              statedType,
            }
          : {}),
      });
    }
    return settled;
  }

  /**
   * Cards this pass must look up. Settled cards cost nothing: one whose badge
   * Google's re-render stripped gets it back from memory, and one Google
   * reused for a different itinerary is looked up afresh.
   */
  function cardsNeedingWork() {
    const pending = [];
    for (const card of findFlightCards()) {
      const entry = settledCards.get(card);
      if (!entry) {
        pending.push(card);
        continue;
      }
      const hasBadge = card.querySelector(".starlink-wifi-badge") !== null;
      const retyped =
        entry.wantsType &&
        statedTypeOn(card, entry.typeOf.flightNumber, entry.typeOf.count, entry.typeOf.decoded) !==
          entry.statedType;
      const action = retyped
        ? "process"
        : lib.settledCardAction(entry, cardSignature(card), hasBadge);
      if (action === "restore") {
        addBadge(card, entry.badge.claim, entry.badge.key, entry.badge.title, entry.badge.href);
      } else if (action === "process") {
        settledCards.delete(card);
        removeBadge(card);
        clearTier(card);
        pending.push(card);
      }
    }
    return pending;
  }

  // A pass that ends with unsettled cards schedules its own retry: when the
  // user is just sitting on a result list nothing else wakes the extension, so
  // the short error TTL alone would never be spent. Bounded so a hard outage
  // costs a handful of passes, not an endless poll.
  const MAX_RETRY_PASSES = 3;
  const RETRY_DELAY_MS = lib.CACHE_TTL.error + 5000;
  let retryPasses = 0;
  let retryTimer = null;

  function scheduleRetryPass() {
    if (retryTimer !== null || retryPasses >= MAX_RETRY_PASSES) return;
    retryPasses++;
    // Wait past the error TTL so the retry is a fresh lookup, not a cache replay.
    retryTimer = setTimeout(() => {
      retryTimer = null;
      processFlights();
    }, RETRY_DELAY_MS);
  }

  function cancelRetryPass() {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    retryPasses = 0;
  }

  async function runPass() {
    const gen = generation;
    let unsettled = false;
    let newCards = 0;
    try {
      const shownDate = pageDateShown();
      const pageDate = shownDate ?? lib.localTodayIso();
      const budget = { remaining: MAX_NEW_LOOKUPS_PER_PASS };
      const pending = cardsNeedingWork();
      newCards = pending.length;
      log(`pass: ${newCards} new cards`);
      await lib.runPool(pending, CARD_CONCURRENCY, async (card) => {
        if (gen !== generation) return;
        try {
          if (!(await processCard(card, pageDate, shownDate, budget, gen))) unsettled = true;
        } catch (err) {
          // One broken card must not stop the pass or reach the page.
          log("card failed", err);
        }
      });
    } catch (err) {
      log("pass failed", err);
    }
    if (gen === generation) {
      if (unsettled) scheduleRetryPass();
      else cancelRetryPass();
      applyFilter();
    }
    return { newCards };
  }

  const passRunner = lib.createPassRunner(runPass);
  const processFlights = passRunner.trigger;

  // ── lifecycle ──────────────────────────────────────────────────────────────

  function debounce(fn, wait) {
    let timeout;
    return (...args) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => fn(...args), wait);
    };
  }

  /** Shared by SPA navigation and breakpoint changes: old badges go, every
   * card is fresh, and any pass still in flight stops badging. */
  function resetForNavigation() {
    try {
      for (const badge of document.querySelectorAll(".starlink-wifi-badge")) {
        retire(badge);
      }
      for (const card of document.querySelectorAll(TIER_CLASS_SELECTOR)) {
        clearTier(card);
      }
      if (filterChip) filterChip.hidden = true;
    } catch {
      // removal is cosmetic; keep going
    }
    settledCards = new WeakMap();
    generation++;
    cancelRetryPass();
    passRunner.resetReruns();
  }

  function reprocessAllFlights() {
    resetForNavigation();
    processFlights();
  }

  function initialize() {
    for (const type of ROW_EVENTS) window.addEventListener(type, keepFromRow, true);
    setTimeout(processFlights, 1000);
    const debouncedProcess = debounce(processFlights, 2000);

    const looksLikeFlightNode = (node) =>
      node.nodeType === 1 &&
      (node.matches?.(CARD_HINT_SELECTOR) || node.querySelector?.(CARD_HINT_SELECTOR) != null);

    // A badge leaving the page that we didn't retire was stripped by one of
    // Google's in-place re-renders (expanding a card rebuilds every card).
    const lostBadge = (node) =>
      node.nodeType === 1 &&
      (node.classList.contains("starlink-wifi-badge")
        ? !node.dataset.starlinkRetired
        : node.querySelector?.(".starlink-wifi-badge:not([data-starlink-retired])") != null);

    // Repairs are network-free, so they run promptly rather than on the
    // 2 s new-results debounce; anything that does need a lookup goes there.
    const debouncedRepair = debounce(() => {
      try {
        if (cardsNeedingWork().length > 0) debouncedProcess();
        applyFilter();
      } catch {
        // repair is cosmetic
      }
    }, 150);

    // A card answered by stated type shows its type only once its details
    // are open, and nothing says the opened details carry the itinerary
    // attribute: any change inside such a card is a reason to read it again.
    // Our own badge going in or out is not.
    const ownBadge = (node) =>
      node.nodeType === 1 && node.classList.contains("starlink-wifi-badge");
    const changesTypedCard = (mutation) => {
      if (mutation.target.nodeType !== 1) return false;
      if (!settledCards.get(canonicalCard(mutation.target))?.wantsType) return false;
      for (const node of mutation.addedNodes) if (!ownBadge(node)) return true;
      for (const node of mutation.removedNodes) if (!ownBadge(node)) return true;
      return false;
    };

    const observer = new MutationObserver((mutations) => {
      try {
        let hasNewFlights = false;
        let hasLostBadge = false;
        let typedCardChanged = false;
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (!hasNewFlights && looksLikeFlightNode(node)) hasNewFlights = true;
          }
          for (const node of mutation.removedNodes) {
            if (!hasLostBadge && lostBadge(node)) hasLostBadge = true;
          }
          if (!typedCardChanged && changesTypedCard(mutation)) typedCardChanged = true;
        }
        if (hasLostBadge || typedCardChanged) debouncedRepair();
        if (!hasNewFlights) return;
        if (passRunner.isRunning()) passRunner.requestRerun();
        else debouncedProcess();
      } catch {
        // observer callbacks must never throw into the page
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // Badge placement differs across the desktop/mobile breakpoint.
    let lastWidth = window.innerWidth;
    window.addEventListener(
      "resize",
      debounce(() => {
        const wasDesktop = lastWidth >= 1024;
        lastWidth = window.innerWidth;
        if (wasDesktop !== lastWidth >= 1024) reprocessAllFlights();
      }, 500)
    );

    // SPA navigation never fires load events — poll the URL.
    let lastUrl = location.href;
    setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        resetForNavigation();
        setTimeout(processFlights, 1000);
      }
    }, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize);
  } else {
    initialize();
  }
})();
