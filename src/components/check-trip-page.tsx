/**
 * /check-trip: a booking's text pasted in one box, and every flight in it
 * answered as its own page answers it. The page's script reads the text in
 * the browser (src/client/check-trip.ts); what the server writes here is the
 * box, what it reads, and the reader's rules (src/server/check-trip.ts).
 */
import { SITES, type SiteConfig, hubLookupAirlines, siteAirline } from "../airlines/registry";
import type { CheckTripConfig } from "../client/check-trip";
import { CHECK_TRIP_PATH, tripReadRules } from "../server/check-trip";
import { scriptSafeJson } from "./faq";
import { FIELD_CLASS, checkPagesByAirline, numberCue } from "./flight-search-form";
import {
  ClientScriptTag,
  LINK,
  type Link,
  PageHeader,
  PageShell,
  Panel,
  Section,
  buttonClass,
} from "./layout";

interface CheckTripPageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
}

const andList = (names: string[]) =>
  names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** The page's config for its script: the reader's rules and where answers link. */
export function checkTripConfig(site: SiteConfig): CheckTripConfig {
  const hub = site.scope === "ALL";
  const rules = tripReadRules(site);
  const airlines = Object.fromEntries(
    hubLookupAirlines().map((a) => [a.iata, { name: a.name, short: a.shortName }])
  );
  if (!hub) {
    const own = siteAirline(site);
    airlines[own.iata] = { name: own.name, short: own.shortName };
  }
  return {
    rules,
    hub,
    ...(hub ? {} : { airline: siteAirline(site).shortName }),
    airlines,
    pages: hub ? checkPagesByAirline() : {},
    ...(hub ? {} : { elsewhere: `https://${SITES.airline.canonicalHost}${CHECK_TRIP_PATH}` }),
    example: numberCue(site).example,
  };
}

export default function CheckTripPage({ site, pageLinks, currentPath }: CheckTripPageProps) {
  const hub = site.scope === "ALL";
  const cfg = hub ? null : siteAirline(site);
  const short = cfg?.shortName;
  const others = hubLookupAirlines()
    .filter((a) => a !== cfg)
    .map((a) => a.shortName);
  const example = numberCue(site).example;
  const config = checkTripConfig(site);

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={
          short
            ? `Check every flight on your ${short} booking`
            : "Check every flight on your booking"
        }
        dek={
          short
            ? `Paste your ${short} confirmation email, or the trip from the ${short} app, and see which of its flights have Starlink.`
            : `Paste a confirmation from ${andList(others)}, and see which of its flights have Starlink.`
        }
      />

      <Section bare className="max-sm:mb-6">
        <Panel>
          {/* "dialog": until the script takes the form over, pressing the
              button goes nowhere, so the pasted text stays in the box. A GET
              reloaded the page and emptied it. */}
          <form id="trip-check" method="dialog" className="group/trip">
            <label htmlFor="trip-text" className="mb-1 block text-sm font-medium text-primary">
              Your booking
            </label>{" "}
            {/* No name: without the script the form sends nothing, so the
                text can never reach the server or the address bar. */}
            <textarea
              id="trip-text"
              rows={6}
              maxLength={60000}
              placeholder={`Paste the flights from your confirmation here, like ${example} on Dec 23`}
              aria-describedby="trip-privacy"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className={`${FIELD_CLASS} min-h-32 resize-y font-mono`}
            />{" "}
            <p id="trip-privacy" className="mt-2 text-xs text-secondary">
              Your text is read on this device and never sent: only the flight numbers, dates and
              airports found in it are looked up, and our stats count each check and how many
              flights it found, never which. Your browser keeps those flights with this tab, so they
              show again on Back, or if you reopen the tab after closing it.
            </p>{" "}
            <button type="submit" className={`${buttonClass()} mt-3 min-h-11 max-sm:w-full`}>
              Check these flights
            </button>{" "}
            <div aria-live="polite" className="[@media(scripting:none)]:hidden">
              <p
                id="trip-loading"
                className="mt-3 hidden text-sm leading-relaxed text-secondary group-[&:not([data-wired]):has(textarea:not(:placeholder-shown))]/trip:block"
              >
                This check is still loading, so the button does nothing yet. Your text stays in the
                box. If this line doesn't go away, your connection may have dropped: copy your text
                and reload the page, or{" "}
                <a href={hub ? "/#check" : "/check-flight"} className={LINK}>
                  check one flight at a time
                </a>
                .
              </p>
            </div>
          </form>{" "}
          <noscript>
            <p className="mt-3 text-sm leading-relaxed text-secondary">
              This check reads your text with JavaScript, which is off in your browser. Turn it on
              for this site, or{" "}
              <a href={hub ? "/#check" : "/check-flight"} className={LINK}>
                check one flight at a time
              </a>
              .
            </p>
          </noscript>{" "}
          <div id="trip-result" aria-live="polite" className="mt-4 hidden" />
        </Panel>
      </Section>

      <Section title="What it reads">
        <ul className="space-y-3 text-sm leading-relaxed text-secondary">
          <li>
            <span className="font-semibold text-primary">Flight numbers</span>, with the airline's
            code or name: <span className="font-mono text-primary">{example}</span>,{" "}
            <span className="font-mono text-primary">
              {example.replace(/^([A-Z0-9]{2})/, "$1 ")}
            </span>
            {short && (
              <>
                {" "}
                or <span className="font-mono text-primary">{`${short} ${example.slice(2)}`}</span>
              </>
            )}
            .{" "}
            {short
              ? `A flight a partner airline flies for ${short} is read by the ${cfg?.iata} number on your booking.`
              : "A regional flight is read by the number of the airline that sold it."}
          </li>
          <li>
            <span className="font-semibold text-primary">Dates</span> written like Tue, Dec 23, 23
            Dec, 23DEC or 12/23, with or without a year. A date with no year is the next one
            airlines sell seats for, or else the one just gone. A flight's date is the day it
            leaves, never the day it lands. Where your text could mean either of two days, like a
            lone date after an overnight flight's times
            {hub ? " or 05/01 on a booking from an airline outside the US" : ""}, both are checked,
            each answer under its day.
          </li>
          <li>
            <span className="font-semibold text-primary">Airports</span> in brackets or with an
            arrow, like (SFO) or SFO → EWR. They pick the leg you fly where one number flies more
            than one.
          </li>
          <li>
            <span className="font-semibold text-primary">Each answer</span>{" "}
            {hub
              ? "is the one the flight check on our home page gives. Its link opens the flight's own page, with the whole answer: on the airline's site where it has one, else here."
              : "is from what we have on record now. Tap a flight for its own page: from about two days before departure it also looks the plane up live, so it can say yes or no where this list gives a chance."}
          </li>
          {short && (
            <li>
              <span className="font-semibold text-primary">Other airlines' flights</span> are named
              and left out: this site checks {short} flights.{" "}
              <a href={config.elsewhere} className={LINK}>
                The all-airlines tracker
              </a>{" "}
              checks {andList(others)}.
            </li>
          )}
        </ul>
      </Section>

      <script
        type="application/json"
        id="check-trip-config"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
        dangerouslySetInnerHTML={{ __html: scriptSafeJson(config) }}
      />
      <ClientScriptTag name="check-trip" />
    </PageShell>
  );
}
