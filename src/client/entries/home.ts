/** Homepages: the flight search, the aircraft list, the flights this browser
 * checked before, the since-your-last-visit line, and the count of a visit's first steps (watchHomeSteps).
 * The onboard banner brings its own script (onboard.ts). */
import { wireAircraftList } from "../aircraft-list";
import { wireFlightDays } from "../flight-day";
import { wireFlightSearchForms } from "../flight-search";
import { onReady } from "../ready";
import { wireRecentChecks } from "../recent-checks";
import { wireSinceVisit } from "../since-visit";
import { watchHomeSteps } from "../view-count";

onReady(() => {
  // First: it is the one part that adds a line near the top.
  wireSinceVisit();
  wireFlightSearchForms();
  wireAircraftList();
  wireFlightDays();
  wireRecentChecks();
  watchHomeSteps(
    document.getElementById("home-flight-search") as HTMLFormElement | null,
    () => window.matchMedia("(max-width: 767px)").matches,
    document.getElementById("home-route-search") as HTMLFormElement | null
  );
});
