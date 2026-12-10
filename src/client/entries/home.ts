/** Homepages: the flight search, the aircraft list, and the flights this
 * browser checked before. The onboard banner brings its own script (onboard.ts). */
import { wireAircraftList } from "../aircraft-list";
import { wireFlightSearchForms } from "../flight-search";
import { onReady } from "../ready";
import { wireRecentChecks } from "../recent-checks";

onReady(() => {
  wireFlightSearchForms();
  wireAircraftList();
  wireRecentChecks();
});
