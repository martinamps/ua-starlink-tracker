import { onReady } from "../ready";
import { LIKELY_ID, installLogVia, watchInstallLogView } from "../view-count";

/** The newly-equipped log's one script: its view counts (client/view-count.ts). */
onReady(() => {
  const via = installLogVia(window.location.hash);
  if (via) {
    // The mark has been read: an address copied or bookmarked from this
    // page's address bar carries none, so a later visit by it is not
    // counted as the line's.
    try {
      history.replaceState(history.state, "", window.location.pathname + window.location.search);
    } catch {
      // Counted as the line's all the same.
    }
  }
  watchInstallLogView(
    () => window.matchMedia("(max-width: 767px)").matches,
    document.getElementById(LIKELY_ID),
    via
  );
});
