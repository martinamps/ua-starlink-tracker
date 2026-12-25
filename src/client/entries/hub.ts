/** Hub pages: the homepage's flight check and route comparer, and a
 * community airline page's flight check and tail filter. A dated check that
 * got an answer is kept in this browser for the homepage's "Your flights". */
import { airportReaderFrom } from "../../utils/typed-route";
import { wireFlightSearchForms } from "../flight-search";
import { onReady } from "../ready";
import { browserStore, rememberHubCheck } from "../recent-checks";
import { wireRouteCompare } from "../route-compare";
import { wireShareControls } from "../share";
import { wireTailFilter } from "../tail-filter";
import {
  checkAnyKind,
  countHubAnswerView,
  onceLookedAt,
  searchAnswered,
  statementAskStep,
} from "../view-count";

// The hand-placed airports, so the flight box calls only a real one an
// airport (bundle.ts, browserAirportCodes).
declare const HUB_AIRPORT_CODES: string;

onReady(() => {
  wireFlightSearchForms((form, asked, answer, status) => {
    rememberHubCheck(browserStore(), form, asked, answer, Math.floor(Date.now() / 1000));
    // A search the visitor sent: each answered one is a view, on a reloaded
    // page too. A refused or failed search is no answer, and no "not found".
    // An airline's statement that asks for a type or a route says whether
    // this search left its box to fill or filled it.
    if (searchAnswered(status) && /^\d{4}-\d{2}-\d{2}$/.test(asked.get("date") ?? "")) {
      onceLookedAt(() => countHubAnswerView(checkAnyKind(answer), statementAskStep(asked, answer)));
    }
  }, airportReaderFrom(HUB_AIRPORT_CODES));
  wireShareControls();
  wireRouteCompare();
  wireTailFilter();
});
