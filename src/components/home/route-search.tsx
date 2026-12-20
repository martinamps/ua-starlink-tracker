/**
 * The homepage's From/To search, under the flight form: for a visitor with no
 * flight number yet. It is the planner's form in the flight form's size, and
 * sends the same two fields to the same address, so it lands where the
 * planner's own search does: /route-planner?origin=…&destination=…, which
 * lists the nonstops and the connections and answers for any two airports
 * (the per-route page exists only where a nonstop is on record).
 *
 * Under the boxes sit the flight form's day chips and a date: a day picked
 * there goes on as the planner's `date`, so its plan names each leg's plane
 * and links dated flight pages. Nothing is picked at load, and a search with
 * no day is the undated one it always was. The date field has no name: the
 * script adds the date to the address, and with no script, where the chips
 * can't work and are hidden with the field, the form sends the two airports
 * alone, as before.
 */
import { clientScriptSrc } from "../../client/bundle";
import { AirportField } from "../airport-field";
import { DATE_NARROW, DayChips, FIELD_CLASS } from "../flight-search-form";
import { Eyebrow, buttonClass } from "../layout";

export function HomeRouteSearch({
  placeholders,
  busyAirports = [],
  servedAirports = [],
}: {
  /** Two airports the airline flies, shown in the empty boxes. */
  placeholders: { origin: string; destination: string };
  busyAirports?: string[];
  /** Of the airports a typed code is weighed against, the ones this airline serves. */
  servedAirports?: string[];
}) {
  return (
    <form
      id="home-route-search"
      method="GET"
      action="/route-planner"
      className="mt-3 border-t border-subtle pt-3"
      data-picker-src={clientScriptSrc("airport-picker") ?? undefined}
      data-busy-airports={busyAirports.join(" ") || undefined}
      data-served-airports={servedAirports.join(" ") || undefined}
    >
      <Eyebrow as="h2" className="mb-2 text-center">
        Or search a route
      </Eyebrow>
      {/* From sm up a grid: the boxes and the button in the first row, as
          before the day choice, and the chips and the date under the boxes,
          where a box's open list of airports covers them, not the button.
          On a phone, as the flight form: the chips take a row and the date
          shares the next with the button (the day's box lays its two out as
          the row's own). The day row wraps, and neither part is wider than
          it: side by side at fixed widths, large text (200% at 640-820px)
          once made the page scroll sideways. */}
      <div className="flex flex-wrap items-start gap-3 sm:grid sm:grid-cols-[1fr_1fr_auto]">
        <AirportField
          id="home-route-origin"
          name="origin"
          label="From"
          placeholder={placeholders.origin}
          compact
        />
        <AirportField
          id="home-route-destination"
          name="destination"
          label="To"
          placeholder={placeholders.destination}
          compact
        />
        <div className="max-sm:contents sm:col-span-2 sm:flex sm:min-w-0 sm:flex-wrap sm:items-center sm:gap-2">
          <DayChips formId="home-route-search" beside />{" "}
          <div className="@container min-w-[min(10rem,100%)] flex-[999_1_0%] sm:w-44 sm:max-w-full sm:flex-none [@media(scripting:none)]:hidden">
            <label htmlFor="home-route-date" className="sr-only">
              Date
            </label>{" "}
            <input type="date" id="home-route-date" className={`${FIELD_CLASS} ${DATE_NARROW}`} />
          </div>
        </div>{" "}
        <div className="grow sm:col-start-3 sm:row-start-1 [@media(scripting:none)]:basis-full">
          {/* As tall as a field's label, so beside the boxes the button lines
            up with them and not with their labels. On a phone it shares the
            date's row, or with no script, where the date is hidden, has its own. */}
          <div aria-hidden="true" className="mb-1 text-xs max-sm:sr-only">
            &nbsp;
          </div>
          <button type="submit" className={`${buttonClass()} min-h-11 w-full sm:w-auto`}>
            Find flights
          </button>
        </div>
      </div>{" "}
      <div id="airport-status" role="status" className="sr-only" />
    </form>
  );
}
