// Only ever rendered when the server already saw a Starlink-geofeed IP on the
// UA tenant — the gate lives in passenger-detect.ts, not here. Behavior is
// src/client/passenger-banner.ts, shipped in the homepage bundle.
import type { SiteConfig } from "../airlines/registry";
import { PASSENGER_REPORT_PRIVACY_NOTE } from "../server/passenger-report-fields";
import { SPEED_CHECK_PRIVACY_NOTE, SPEED_CHECK_WHAT } from "../server/speed-check";
import { FlightSearchForm } from "./flight-search-form";
import { Eyebrow, buttonClass } from "./layout";

export function PassengerBanner({ site }: { site: SiteConfig }) {
  return (
    // A named region: it sits above the site bar, outside the page's main landmark.
    <section
      id="psgr-banner"
      aria-labelledby="psgr-title"
      className="relative mx-auto mt-4 mb-4 hidden w-full max-w-3xl"
    >
      {/* The panel's own surface, not the raised one: the Send button's accent
          text on its tint is 4.65:1 here and was 4.1:1 on the lighter fill. */}
      <div className="rounded-lg border border-accent/40 bg-surface p-4 shadow-lg shadow-accent/10 sm:p-5">
        <button
          id="psgr-dismiss"
          type="button"
          aria-label="Dismiss"
          className="absolute top-2 right-3 text-lg leading-none text-muted hover:text-secondary"
        >
          ×
        </button>
        <h2 id="psgr-title" className="mb-1 pr-6 font-display text-lg text-primary">
          Are you on a Starlink flight?
        </h2>
        <p className="mb-3 pr-6 text-sm text-secondary">
          Your connection looks like Starlink. Tell us your flight number: we'll show the plane our
          stored record has on it, and your report helps confirm this aircraft's Wi-Fi for other
          travelers.
        </p>
        <FlightSearchForm
          site={site}
          id="psgr-form"
          mode="report"
          placeholder="UA2019"
          submitLabel="Send"
          hideLabels
          withScript={false}
        />
        <output id="psgr-thanks" className="mt-2 hidden text-sm text-success">
          Thanks, recorded.
        </output>
        {/* Filled by the banner script from the probe's answer: our stored
            record for the typed flight, never a live lookup. */}
        <div id="psgr-answer" aria-live="polite" className="mt-3 hidden text-sm">
          <Eyebrow className="mb-1">Our stored record</Eyebrow>
          <p id="psgr-answer-text" className="text-primary" />
          <p id="psgr-answer-note" className="mt-1 hidden text-xs text-secondary" />
          <p id="psgr-answer-record" className="mt-1 hidden text-xs text-muted" />
          <a
            id="psgr-answer-link"
            href="/fleet"
            className="mt-2 hidden font-medium text-accent underline-offset-2 hover:underline"
          >
            See this plane's page
          </a>
          <p className="mt-2 text-xs text-success">Thanks, your report is recorded.</p>
        </div>
        <p id="psgr-privacy" className="mt-2 text-xs text-muted">
          {PASSENGER_REPORT_PRIVACY_NOTE}
        </p>
        {/* Nothing below runs until the button is tapped (speed-check.ts). */}
        <div id="psgr-speed" className="mt-4 border-t border-subtle pt-3">
          <button id="psgr-speed-run" type="button" className={buttonClass("secondary", "sm")}>
            Test my Wi-Fi speed
          </button>
          <p className="mt-2 text-xs text-secondary">{SPEED_CHECK_WHAT}</p>
          <output
            id="psgr-speed-result"
            aria-live="polite"
            className="mt-2 hidden font-display text-base text-primary"
          />
          <p
            id="psgr-speed-saved"
            aria-live="polite"
            className="mt-1 hidden text-xs text-secondary"
          />
          <p id="psgr-speed-privacy" className="mt-2 text-xs text-muted">
            {SPEED_CHECK_PRIVACY_NOTE}
          </p>
        </div>
      </div>
    </section>
  );
}
