/**
 * The one flight-number + date form. Every page that asks "which flight?"
 * renders this, and one browser bundle (src/client/flight-search.ts) gives
 * every instance its behavior:
 *
 *  - "permalink" (airline sites): normalize with the router's own rules,
 *    serialized into data-rules, and go to /check-flight/{fn}/{date}. Without
 *    JS it GETs /check-flight?flight_number=…&date=…, which redirects.
 *  - "check-any" (hub): ask /api/check-any-flight and print the answer under
 *    the form. `answer="community"` says only a firm yes out loud. An airline
 *    answered by route (no schedule held) asks for the two airports, and one
 *    answered by aircraft type for the type on the booking: those fields
 *    under the answer stay hidden and disabled until it does.
 *  - "report" (onboard banner): no date, no navigation; the banner module
 *    owns the submit.
 *
 * Before the date sit three day chips, Today, Tomorrow and Other day, so a
 * traveller picks the day in one tap. Not on a form for a flight already
 * taken (`requireDate`), where tomorrow can't be the answer.
 */
import { Fragment, type ReactNode } from "react";
import { flightInputRules, hubDesignators } from "../airlines/flight-number";
import {
  type SiteConfig,
  hubLookupAirlines,
  liveAirlineSites,
  siteAirline,
} from "../airlines/registry";
import { RETIRED_CODE_NOTES } from "../airlines/untracked-airline";
import { SHIP_NUMBER_AIRLINES, regionalCodeAirlines } from "../server/typed-dead-ends";
import { ClientScriptTag, TOGGLE_CHIP, buttonClass } from "./layout";

/** The form's input look, for `extra` fields (a select) that must match it. */
export const FIELD_CLASS =
  "w-full min-w-0 min-h-11 rounded border border-neutral bg-base px-3 py-2 text-base text-primary placeholder-muted focus:border-accent focus:outline-none sm:text-sm";
const LABEL = "mb-1 block text-xs text-muted";
/** rem in a container query follows the root font size, so this only fires
 * when large text leaves the date field too narrow for its own digits. */
export const DATE_NARROW =
  "@max-[9rem]:px-1.5 @max-[9rem]:[&::-webkit-calendar-picker-indicator]:hidden";

const DAY_CHIPS_GRID = "grid grid-cols-[repeat(auto-fit,minmax(min(4rem,100%),1fr))] gap-1";
const DAY_CHIPS = [
  ["today", "Today"],
  ["tomorrow", "Tomorrow"],
  ["other", "Other day"],
] as const;

/**
 * The day chips before a date field, `${formId}-days`: the browser sets the
 * date from the viewer's own calendar (wireDayChips, src/client/day-chips.ts),
 * so with scripts off they would do nothing, and a browser that runs none
 * hides them. Three to a row while each holds 4rem ("Tomorrow" in its chip),
 * fewer under a large font, so a word never spills its chip. On a phone each
 * chip is a 44px target, 8px from the date field under it: at 32px, 6px above
 * the field, a thumb aimed at Other day could open the date picker instead.
 * `beside`: a row of their own on a phone, and from sm up the date field
 * sits to their right, not under them.
 */
export function DayChips({
  formId,
  pressed = null,
  beside = false,
}: {
  formId: string;
  pressed?: "today" | null;
  beside?: boolean;
}) {
  return (
    <fieldset
      id={`${formId}-days`}
      data-day-chips=""
      className={
        beside
          ? `${DAY_CHIPS_GRID} max-sm:basis-full sm:w-52 sm:max-w-full sm:shrink-0 [@media(scripting:none)]:hidden`
          : `mb-1.5 ${DAY_CHIPS_GRID} max-sm:mb-2 [@media(scripting:none)]:hidden`
      }
    >
      <legend className="sr-only">Day</legend>{" "}
      {DAY_CHIPS.map(([day, text]) => (
        <Fragment key={day}>
          <button
            type="button"
            data-day={day}
            aria-pressed={pressed === day ? "true" : "false"}
            className={`${TOGGLE_CHIP} max-sm:min-h-11`}
          >
            {text}
          </button>{" "}
        </Fragment>
      ))}
    </fieldset>
  );
}

/**
 * A visible name and example for the number field, for a form that otherwise
 * hides its labels under its own heading (home). A phone reader saw only a
 * grey "UA881" that could pass for a filled-in value, and nothing saying the
 * field takes a flight number or that the digits alone do: an airline site
 * reads bare digits as its own airline's (canonicalFlightFor), the hub needs
 * the code to know which airline to ask.
 */
export function numberCue(site: SiteConfig): { label: string; hint: string; example: string } {
  if (site.scope === "ALL") {
    return {
      label: "Flight number",
      hint: "with airline code, e.g. UA1736",
      example: "UA1736",
    };
  }
  const { shortName, iata } = siteAirline(site);
  return {
    label: `${shortName} flight number`,
    hint: `e.g. ${iata}881 or 881`,
    example: `${iata}881`,
  };
}

/** The example in the aircraft-type field, where no airline's own is known. */
const TYPE_EXAMPLE = "Airbus A350-1000";

/** Airline code → the aircraft type its statement is about, as a booking
 * prints it. SAS's field once showed an A350-1000, a type SAS's answer never
 * mentions. */
function typeExamplesByCode(): Record<string, string> {
  const examples: Record<string, string> = {};
  for (const a of hubLookupAirlines()) {
    const rule = a.statementRule;
    if (rule?.by === "type" && rule.typeExample) examples[a.iata] = rule.typeExample;
  }
  return examples;
}

/** Airline name (as /api/check-any-flight spells it) → that airline's own
 * check page, which names the aircraft and re-checks close to departure. */
export function checkPagesByAirline(): Record<string, { url: string; site: string }> {
  const pages: Record<string, { url: string; site: string }> = {};
  for (const { site, airline } of liveAirlineSites()) {
    if (!site.features.checkFlightPage) continue;
    pages[airline.name] = {
      url: `https://${site.canonicalHost}/check-flight`,
      site: site.brand.title,
    };
  }
  return pages;
}

/** Regional airline code → the airlines it flies for, by name as
 * checkPagesByAirline keys them; and the airlines whose planes carry ship
 * numbers. The hub box sends such numbers to the airline's check page
 * (readOtherNumber), which reads them as its own box does. */
export function otherNumbers(): { regional: Record<string, string[]>; ships: string[] } {
  const airlines = hubLookupAirlines();
  const name = (code: string) => airlines.find((a) => a.code === code)?.name ?? code;
  const regional = Object.fromEntries(
    Object.entries(regionalCodeAirlines(airlines)).map(([code, flyFor]) => [code, flyFor.map(name)])
  );
  const ships = airlines.filter((a) => SHIP_NUMBER_AIRLINES.includes(a.code)).map((a) => a.name);
  return { regional, ships };
}

export function FlightSearchForm({
  site,
  id,
  mode = "permalink",
  answer = "tracked",
  flightNumber,
  date,
  prefillDate = false,
  requireDate = false,
  placeholder,
  submitLabel = "Check",
  hideLabels = false,
  showNumberCue = false,
  extra,
  className = "",
  withScript = true,
  flownAirports,
  notePrinted,
  answerHtml,
  answerAddress = false,
  askFor,
}: {
  site: SiteConfig;
  /** Prefix for element ids; tests and analytics key on `${id}`. */
  id: string;
  mode?: "permalink" | "check-any" | "report";
  /** check-any only: how much of the verdict to state. */
  answer?: "tracked" | "community";
  flightNumber?: string;
  date?: string;
  /** Default the date to the viewer's local today (the checker needs one). */
  prefillDate?: boolean;
  /** The answer needs a date (a flight already taken): the browser asks for
   * one before it sends the form. */
  requireDate?: boolean;
  placeholder?: string;
  submitLabel?: string;
  /** Screen-reader-only labels, for compact placements with their own heading. */
  hideLabels?: boolean;
  /** Show the number field's name and an example (numberCue), even under
   * `hideLabels`; the example takes the placeholder's place. */
  showNumberCue?: boolean;
  /** More fields between the date and the button. */
  extra?: ReactNode;
  className?: string;
  /** Off when the page ships a bundle that already includes the form behavior. */
  withScript?: boolean;
  /** check-any only: codes only the register places that an airline we track
   * flies (hubFlownAirports), so "SEA CDV" reads as a route. */
  flownAirports?: readonly string[];
  /** check-any only: a retired code's note the page already prints beside the
   * form (Hawaiian's hub box, above the field), so the answer doesn't print
   * it a second time under the verdict. */
  notePrinted?: string;
  /** check-any only: the answer as the server printed it (the answer's own
   * address), shown in place of the empty result line. */
  answerHtml?: string;
  /** check-any only: a search puts the answer's own address in the address
   * bar (the home page's form, the answer page's). */
  answerAddress?: boolean;
  /** check-any only: the field an airline's statement asked for, open and
   * filled in as it was asked, for that airline's code. */
  askFor?: {
    field: "route" | "type";
    code: string;
    values: Partial<Record<"origin" | "destination" | "aircraft_type", string>>;
  };
}) {
  const cfg = site.scope !== "ALL" ? siteAirline(site) : null;
  const label = hideLabels ? "sr-only" : LABEL;
  const cue = showNumberCue ? numberCue(site) : null;
  // On a phone the date and the button share a row under the number, which
  // saves a field's height; where the date can't keep its 10rem (a large root
  // font), the button drops under it, full width. Not where another field joins.
  const pairDate = mode !== "report" && !extra;
  const dayChips = mode !== "report" && !requireDate;
  // A prefilled empty date becomes the viewer's today, so Today starts pressed.
  const pressedAtLoad = prefillDate && !date ? "today" : null;
  const rules = mode === "permalink" && cfg ? JSON.stringify(flightInputRules(cfg)) : undefined;
  const checkPages =
    mode === "check-any" && answer === "tracked"
      ? JSON.stringify(checkPagesByAirline())
      : undefined;
  // The API answer for an HA number is pinned byte for byte, so the page says
  // which number to use instead.
  const numberNotes =
    mode === "check-any" && answer === "tracked"
      ? JSON.stringify(
          Object.fromEntries(
            Object.entries(RETIRED_CODE_NOTES).filter(([, note]) => note !== notePrinted)
          )
        )
      : undefined;
  // The airlines /api/check-any-flight answers, by name: its "not tracked"
  // error lists them by code, which the page writes out.
  const trackedAirlines =
    mode === "check-any" ? JSON.stringify(hubLookupAirlines().map((a) => a.shortName)) : undefined;
  const typeExamples =
    mode === "check-any" && answer === "tracked" ? JSON.stringify(typeExamplesByCode()) : undefined;
  // Their pages are the airline sites' check pages, which only a tracked
  // answer links (checkPages).
  const others = mode === "check-any" && answer === "tracked" ? otherNumbers() : null;
  // ICAO designator → IATA code, as the hub's address reads one (QTR1 is
  // QR1, SWA123 is WN123): for the address a search puts in the bar, and the
  // airline whose statement box an answer opens, on every check-any box.
  const callsigns = mode === "check-any" ? JSON.stringify(hubDesignators()) : undefined;
  return (
    <>
      <form
        id={id}
        method="GET"
        action={mode === "permalink" ? "/check-flight" : undefined}
        noValidate={mode === "report"}
        data-flight-search={mode}
        data-rules={rules}
        data-answer={mode === "check-any" ? answer : undefined}
        data-check-pages={checkPages}
        data-number-notes={numberNotes}
        data-tracked-airlines={trackedAirlines}
        data-type-examples={typeExamples}
        data-regional-codes={others ? JSON.stringify(others.regional) : undefined}
        data-ship-airlines={others ? JSON.stringify(others.ships) : undefined}
        data-flown-airports={
          mode === "check-any" && flownAirports?.length ? flownAirports.join(" ") : undefined
        }
        data-prefill-date={prefillDate ? "" : undefined}
        data-answer-address={mode === "check-any" && answerAddress ? "" : undefined}
        data-callsigns={callsigns}
        className={`flex gap-3 sm:flex-row sm:items-end ${pairDate ? "flex-wrap items-end" : "flex-col"} ${className}`}
      >
        <div className={`flex-1 min-w-0 ${pairDate ? "max-sm:basis-full" : ""}`}>
          {cue ? (
            <div className="mb-1 flex flex-wrap items-baseline gap-x-1.5 text-xs">
              <label htmlFor={`${id}-number`} className="font-medium text-secondary">
                {cue.label}
              </label>{" "}
              <span id={`${id}-number-hint`} className="text-muted">
                {cue.hint}
              </span>
            </div>
          ) : (
            <label htmlFor={`${id}-number`} className={label}>
              Flight number
            </label>
          )}
          <input
            type="text"
            id={`${id}-number`}
            name="flight_number"
            defaultValue={flightNumber}
            aria-describedby={cue ? `${id}-number-hint` : undefined}
            data-example={cue?.example}
            placeholder={cue ? placeholder : (placeholder ?? (cfg ? `${cfg.iata}881` : undefined))}
            autoComplete="off"
            autoCapitalize="characters"
            // iOS autocorrect rewrites "ua 1"; spellCheck alone leaves it on.
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
            required
            className={`${FIELD_CLASS} font-mono`}
          />
        </div>{" "}
        {mode !== "report" && (
          <div
            className={
              // Wider for the chips only where the number field has the row's
              // room to give; beside an `extra` field the chips wrap instead.
              pairDate
                ? `min-w-[min(10rem,100%)] max-sm:flex-[999_1_0%] ${dayChips ? "sm:w-52" : "sm:w-44"}`
                : "sm:w-44"
            }
          >
            <label htmlFor={`${id}-date`} className={label}>
              Date
            </label>{" "}
            {dayChips && <DayChips formId={id} pressed={pressedAtLoad} />}{" "}
            {/* At twice the text size on a 360px phone the year was cut off:
                the field held 164px for a date that needs 174px, with the
                calendar mark on top. Where the field is narrower than 9rem
                (at normal size it is 11rem or wider) it gives up the mark,
                which a tap on the field replaces, and some side padding. */}
            <div className="@container">
              <input
                type="date"
                id={`${id}-date`}
                name="date"
                defaultValue={date}
                required={mode === "check-any" || requireDate}
                className={`${FIELD_CLASS} ${DATE_NARROW}`}
              />
            </div>
          </div>
        )}{" "}
        {extra}{" "}
        <button
          type="submit"
          className={`${buttonClass()} min-h-11 ${pairDate ? "max-sm:grow" : ""}`}
        >
          {submitLabel}
        </button>
      </form>{" "}
      {/* The answer is fetched and printed by the page's script. With scripts
          off, pressing Check reloaded the page and showed nothing, with no
          word why. */}
      {mode === "check-any" && (
        <>
          <noscript>
            <p
              className="mt-3 text-sm leading-relaxed text-secondary"
              data-flight-search-noscript=""
            >
              This flight check needs JavaScript, which is off in your browser: pressing Check shows
              no answer here. Turn it on for this site to check a flight.
            </p>
          </noscript>{" "}
          {answerHtml === undefined ? (
            <div
              id={`${id}-result`}
              aria-live="polite"
              className="mt-3 hidden text-sm leading-relaxed text-secondary"
            />
          ) : (
            <div
              id={`${id}-result`}
              aria-live="polite"
              data-served-answer=""
              className="mt-3 text-sm leading-relaxed text-secondary"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: checkAnyAnswerHtml escapes every value it prints, as in the browser.
              dangerouslySetInnerHTML={{ __html: answerHtml }}
            />
          )}
        </>
      )}{" "}
      {mode === "check-any" && answer === "tracked" && (
        <div
          id={`${id}-route`}
          data-route-for={askFor?.field === "route" ? askFor.code : undefined}
          className={askFor?.field === "route" ? "mt-3" : "mt-3 hidden"}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            {(
              [
                ["origin", "From (airport code)", "DUB"],
                ["destination", "To (airport code)", "JFK"],
              ] as const
            ).map(([name, text, example]) => (
              <Fragment key={name}>
                <div className="sm:w-44">
                  <label htmlFor={`${id}-${name}`} className={LABEL}>
                    {text}
                  </label>
                  <input
                    type="text"
                    id={`${id}-${name}`}
                    name={name}
                    form={id}
                    disabled={askFor?.field !== "route"}
                    defaultValue={askFor?.field === "route" ? askFor.values[name] : undefined}
                    maxLength={4}
                    placeholder={example}
                    autoComplete="off"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="search"
                    className={`${FIELD_CLASS} font-mono uppercase`}
                  />
                </div>{" "}
              </Fragment>
            ))}
            <button type="submit" form={id} className={`${buttonClass()} min-h-11`}>
              Check this route
            </button>
          </div>
        </div>
      )}{" "}
      {mode === "check-any" && answer === "tracked" && (
        <div
          id={`${id}-type`}
          data-route-for={askFor?.field === "type" ? askFor.code : undefined}
          className={askFor?.field === "type" ? "mt-3" : "mt-3 hidden"}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="sm:w-72">
              <label htmlFor={`${id}-aircraft-type`} className={LABEL}>
                Aircraft type on your booking
              </label>
              <input
                type="text"
                id={`${id}-aircraft-type`}
                name="aircraft_type"
                form={id}
                disabled={askFor?.field !== "type"}
                defaultValue={askFor?.field === "type" ? askFor.values.aircraft_type : undefined}
                maxLength={40}
                placeholder={
                  askFor?.field === "type"
                    ? (typeExamplesByCode()[askFor.code] ?? TYPE_EXAMPLE)
                    : TYPE_EXAMPLE
                }
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                className={FIELD_CLASS}
              />
            </div>{" "}
            <button type="submit" form={id} className={`${buttonClass()} min-h-11`}>
              Check this aircraft type
            </button>
          </div>
        </div>
      )}{" "}
      {withScript && <ClientScriptTag name="flight-search" />}
    </>
  );
}
