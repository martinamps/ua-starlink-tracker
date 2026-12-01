/**
 * The homepage's From/To search, under the flight form: for a visitor with no
 * flight number yet. It is the planner's form in the flight form's size, and
 * sends the same two fields to the same address, so it lands where the
 * planner's own search does: /route-planner?origin=…&destination=…, which
 * lists the nonstops and the connections and answers for any two airports
 * (the per-route page exists only where a nonstop is on record).
 */
import { clientScriptSrc } from "../../client/bundle";
import { AirportField } from "../airport-field";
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
        <div className="max-sm:basis-full">
          {/* As tall as a field's label, so beside the boxes the button lines
            up with them and not with their labels. On a phone it has its own row. */}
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
