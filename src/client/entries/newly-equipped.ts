import { onReady } from "../ready";
import { watchInstallLogView } from "../view-count";

/** The newly-equipped log's one script: its view count (client/view-count.ts). */
onReady(() => {
  watchInstallLogView(() => window.matchMedia("(max-width: 767px)").matches);
});
