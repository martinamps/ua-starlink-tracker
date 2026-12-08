import { onReady } from "../ready";
import { LIKELY_ID, watchInstallLogView } from "../view-count";

/** The newly-equipped log's one script: its view counts (client/view-count.ts). */
onReady(() => {
  watchInstallLogView(
    () => window.matchMedia("(max-width: 767px)").matches,
    document.getElementById(LIKELY_ID)
  );
});
