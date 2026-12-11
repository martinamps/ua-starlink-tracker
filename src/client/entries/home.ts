/** Homepages: the flight search, the aircraft list, the flights this browser
 * checked before, and the count of a visit's first steps (watchHomeSteps).
 * The onboard banner brings its own script (onboard.ts). */
import { wireAircraftList } from "../aircraft-list";
import { wireFlightSearchForms } from "../flight-search";
import { onReady } from "../ready";
import { wireRecentChecks } from "../recent-checks";
import { watchHomeSteps } from "../view-count";

onReady(() => {
  wireFlightSearchForms();
  wireAircraftList();
  wireRecentChecks();
  watchHomeSteps(
    document.getElementById("home-flight-search") as HTMLFormElement | null,
    () => window.matchMedia("(max-width: 767px)").matches,
    document.getElementById("home-route-search") as HTMLFormElement | null
  );
});
