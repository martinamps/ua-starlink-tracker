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
  busyAirports = [],
  servedAirports = [],
}: {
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
      <div className="flex flex-wrap items-start gap-3">
        <AirportField id="home-route-origin" name="origin" label="From" placeholder="SFO" compact />
        <AirportField
          id="home-route-destination"
          name="destination"
          label="To"
          placeholder="EWR"
          compact
        />
      </div>{" "}
      {/* As the flight form's date and button: on a phone the chips take a row
          and the date shares the next with the button; from sm up the chips,
          the date and the button share one row. */}
      <div className="mt-3 flex flex-wrap items-end gap-x-3 gap-y-2 sm:items-center">
        <DayChips formId="home-route-search" beside />{" "}
        <div className="@container min-w-[min(10rem,100%)] flex-[999_1_0%] [@media(scripting:none)]:hidden">
          <label htmlFor="home-route-date" className="sr-only">
            Date
          </label>{" "}
          <input type="date" id="home-route-date" className={`${FIELD_CLASS} ${DATE_NARROW}`} />
        </div>{" "}
        <button type="submit" className={`${buttonClass()} min-h-11 grow sm:grow-0`}>
          Find flights
        </button>
      </div>{" "}
      <div id="airport-status" role="status" className="sr-only" />
    </form>
  );
}
