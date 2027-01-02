// Only ever rendered when the server already saw a Starlink-geofeed IP on the
// UA tenant — the gate lives in passenger-detect.ts, not here — and then on
// every page (ShellBanner). Behavior is src/client/passenger-banner.ts, in a
// bundle of its own that only this markup loads, so no other visitor fetches it.
import type { SiteConfig } from "../airlines/registry";
import { PASSENGER_REPORT_PRIVACY_NOTE } from "../server/passenger-report-fields";
import {
  FLEET_MIN_SAMPLES,
  MIN_DAYS,
  MIN_PLANES,
  SPEED_CHECK_KEEPS,
  SPEED_CHECK_PRIVACY_NOTE,
  SPEED_CHECK_WHAT,
  SPEED_WINDOW_DAYS,
  type SpeedFigure,
  type SpeedProgress,
} from "../server/speed-check";
import { FlightSearchForm } from "./flight-search-form";
import { ClientScriptTag, Eyebrow, buttonClass } from "./layout";
import { fmt, mbps } from "./ui/format";
import { Meter } from "./ui/meter";

/** The airline's checks so far, as the box shows them beside the button. */
export interface BannerSpeed {
  /** "United", for "United's figure". */
  airline: string;
  progress: SpeedProgress | null;
  /** Past its gates (speedFigure), or null. */
  figure: SpeedFigure | null;
}

/** Where the passengers' checks stand: the airline's figure once it shows,
 * and before that how many it has of the number it needs. The script takes
 * that count away once a check has run. */
function SpeedSoFar({ speed }: { speed: BannerSpeed }) {
  const { airline, progress, figure } = speed;
  if (figure) {
    return (
      <p id="psgr-speed-fleet" className="mt-3 text-xs text-secondary">
        {airline} passengers' median so far: {mbps(figure.downMbps)} download and a{" "}
        {fmt(figure.rttMs)} ms round trip, from {fmt(figure.samples)} checks in the last{" "}
        {SPEED_WINDOW_DAYS} days.
      </p>
    );
  }
  if (!progress) return null;
  const share = Math.min(1, progress.samples / FLEET_MIN_SAMPLES);
  return (
    <div
      id="psgr-speed-progress"
      data-samples={progress.samples}
      data-needed={FLEET_MIN_SAMPLES}
      className="mt-3"
    >
      <p className="text-xs text-secondary">
        {airline}'s Wi-Fi speed figure appears once passengers send {fmt(FLEET_MIN_SAMPLES)} checks
        tied to a Starlink plane, from at least {MIN_PLANES} planes on {MIN_DAYS} different days. In
        the last {SPEED_WINDOW_DAYS} days so far:{" "}
        <span id="psgr-speed-count">{fmt(progress.samples)}</span>.
      </p>
      <div id="psgr-speed-meter" className="mt-1.5">
        <Meter
          share={share}
          size="sm"
          label={`${fmt(progress.samples)} of ${fmt(FLEET_MIN_SAMPLES)} checks`}
        />
      </div>
    </div>
  );
}

export function PassengerBanner({ site, speed }: { site: SiteConfig; speed?: BannerSpeed }) {
  return (
    <>
      {/* A named region: it sits above the site bar, outside the page's main landmark. */}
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
          {/* Once a flight is sent, later pages ask only about its speed, and
              the script names the flight here. */}
          <h2 id="psgr-title" className="mb-1 pr-6 font-display text-lg text-primary">
            How fast is the Wi-Fi on your flight?
          </h2>
          {/* What the passenger gets, said first: the box asked for a flight
              before it said what a tap gives, and about 1 in 14 tapped. */}
          <p className="mb-3 pr-6 text-sm text-secondary">
            Your connection looks like Starlink. Test it in about ten seconds and see your download
            speed and round trip right here.
          </p>
          <div id="psgr-ask" className="mb-4 border-b border-subtle pb-3">
            <p id="psgr-ask-why" className="mb-2 text-sm text-secondary">
              First type the number of the flight you're on, and your result can count toward our
              passengers' speed figure. Send it, and we'll show the plane our stored record has on
              it.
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
            <p id="psgr-wait" aria-live="polite" className="mt-2 hidden text-sm text-secondary">
              Sent. Looking for your plane in our record. You can test your speed below meanwhile.
            </p>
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
          </div>
          {/* Nothing below runs until the button is tapped (speed-check.ts).
              The box's one large button: a full-width target on a phone. */}
          <div id="psgr-speed">
            <button
              id="psgr-speed-run"
              type="button"
              className={`${buttonClass("primary", "lg")} min-h-11 max-sm:w-full`}
            >
              Test my Wi-Fi speed
            </button>
            <output
              id="psgr-speed-result"
              aria-live="polite"
              className="mt-3 block hidden font-display text-xl text-primary"
            />
            <p
              id="psgr-speed-short"
              aria-live="polite"
              className="mt-1 hidden text-sm text-secondary"
            />
            <p
              id="psgr-speed-saved"
              aria-live="polite"
              className="mt-1 hidden text-xs text-secondary"
            />
            <p className="mt-2 text-xs text-secondary">
              {SPEED_CHECK_WHAT} {SPEED_CHECK_KEEPS}
            </p>
            {speed && <SpeedSoFar speed={speed} />}
            <details id="psgr-speed-privacy" className="mt-2 text-xs text-muted">
              <summary className="cursor-pointer text-secondary hover:text-accent">
                What a check keeps
              </summary>
              <p className="mt-1">{SPEED_CHECK_PRIVACY_NOTE}</p>
            </details>
          </div>
          <p id="psgr-on" className="mt-3 hidden text-xs text-secondary">
            Not on <span id="psgr-on-flight" />?{" "}
            <button
              id="psgr-change"
              type="button"
              className="font-medium text-accent underline-offset-2 hover:underline"
            >
              Change flight
            </button>
          </p>
        </div>
      </section>
      <ClientScriptTag name="onboard" />
    </>
  );
}
