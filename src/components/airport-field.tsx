/**
 * The From/To box of a route search: the planner's own form, and the route
 * search on a homepage. As served it takes a code, four characters at most,
 * and that is all it does with no script. The page's script opens it to city
 * and airport names and fills the list (wireAirportNames in
 * src/client/route-planner.ts, which fetches src/client/airport-picker.ts
 * when a box is first touched).
 */
import { FIELD_CLASS } from "./flight-search-form";
import { Eyebrow } from "./layout";

const BUSY_AIRPORTS = 40;
// On a phone the list takes its own room under the box and pushes the rest of
// the form down: laid over the form it covered the next box and the search
// button, and a tap aimed at the button chose an airport. From sm up the boxes
// sit side by side and it floats over what is below its own box.
const AIRPORT_LIST =
  "z-20 mt-1 rounded border border-neutral bg-surface-elevated text-left shadow-lg sm:absolute sm:left-0 sm:right-0 sm:top-full sm:max-h-72 sm:overflow-y-auto";

/**
 * The airports an airline's popular routes touch most, busiest first: a city
 * with several airports offers the one it flies from before the rest.
 */
export function busyAirports(routes: Array<{ origin: string; destination: string }>): string[] {
  const touches = new Map<string, number>();
  for (const r of routes) {
    for (const code of [r.origin, r.destination]) touches.set(code, (touches.get(code) ?? 0) + 1);
  }
  return [...touches]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, BUSY_AIRPORTS)
    .map(([code]) => code);
}

export function AirportField({
  id,
  name,
  label,
  placeholder,
  compact = false,
  value,
  hint,
}: {
  id: string;
  name: string;
  label: string;
  placeholder: string;
  /** Sized like the flight form's fields, for a row that shares their panel. */
  compact?: boolean;
  /** A code the page's address already names, and that airport's name for the
   * line under the box: what the picker writes there after a choice by hand. */
  value?: string;
  hint?: string | null;
}) {
  return (
    <>
      <div className="flex-1 w-full min-w-0">
        {compact ? (
          <label htmlFor={id} className="mb-1 block text-xs text-muted">
            {label}
          </label>
        ) : (
          <Eyebrow as="label" htmlFor={id} className="mb-2 block">
            {label}
          </Eyebrow>
        )}{" "}
        <div className="relative">
          <input
            type="text"
            id={id}
            name={name}
            placeholder={placeholder}
            maxLength={4}
            defaultValue={value || undefined}
            className={
              compact
                ? `airport-input ${FIELD_CLASS} font-mono`
                : "airport-input w-full bg-base border border-neutral rounded px-3 py-3 text-primary font-mono text-lg focus:outline-none focus:border-accent focus:ring-2 focus:ring-accent/30"
            }
            required
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {/* Above the list, so "choose one" is not covered by the choices. */}
          <p id={`${id}-hint`} className="mt-1 text-xs text-muted empty:hidden">
            {hint || undefined}
          </p>{" "}
          {/* Out of the Tab order: a list long enough to scroll is a Tab stop of
            its own in Chromium and Firefox, and Tab from the box would land on
            it as it hides, dropping the focus and the next keys. */}
          <div
            id={`${id}-list`}
            data-label={`${label}: matching airports`}
            className={AIRPORT_LIST}
            tabIndex={-1}
            hidden
          />
        </div>
      </div>{" "}
    </>
  );
}
