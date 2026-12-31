import type { SiteConfig } from "../../airlines/registry";
import { CHROME_EXTENSION_URL } from "../../utils/chrome-extension";
import { EXTENSION_MULTI_AIRLINE_LIVE } from "../chrome-page";
import { ButtonLink, Eyebrow, LINK, Panel } from "../layout";
import { Pill } from "../ui/tone";

export const EXTENSION_LINE_ID = "extension-line";

/**
 * The published extension (1.2.0) answers United flights only and shows no
 * odds, so the offer is drawn on United's site alone and claims no more than a
 * badge on a United result whose assigned aircraft has Starlink. Desktop only:
 * the extension is Chrome on a computer, so a phone or a touch tablet (no fine
 * pointer, or narrower than lg) never sees it.
 */
export function offersExtensionLine(site: SiteConfig): boolean {
  return site.features.chromeExtension && site.scope === "UA";
}

/** The class that hides a second mention of the extension wherever this offer shows. */
export const HIDDEN_WHERE_EXTENSION_LINE = "lg:pointer-fine:hidden";

/** Why a far-off flight shows no badge: the published build marks only an
 * assigned aircraft. A 2.x build shows odds before that, so the sentence goes. */
export function extensionTimingWords(live = EXTENSION_MULTI_AIRLINE_LIVE): string | null {
  return live
    ? null
    : "United assigns aircraft about 2 days before departure, so flights further out show no badge yet.";
}

/**
 * The offer beside a United answer. The reader just typed one flight number
 * to get one answer; the extension marks every United result of a Google
 * Flights search at once, which is the one thing worth telling them. The
 * picture is the store build's own badge on real results (the /chrome page's
 * screenshot, cropped to a United flight with Starlink, one without, and one
 * with), so it shows exactly what 1.2.0 draws and nothing it doesn't.
 *
 * `data-nosnippet`: a search result for a flight should quote the answer,
 * never this offer (Google honours it on a div).
 */
export function ExtensionLine({ live = EXTENSION_MULTI_AIRLINE_LIVE }: { live?: boolean }) {
  const timing = extensionTimingWords(live);
  return (
    <div id={EXTENSION_LINE_ID} data-nosnippet="" className="mt-4 hidden lg:pointer-fine:block">
      <Panel pad="sm" className="flex flex-wrap items-center gap-5">
        <div className="min-w-0 flex-1 basis-80">
          <Eyebrow className="mb-1">Free Chrome extension</Eyebrow>
          <p className="font-display text-lg leading-snug text-primary text-balance">
            Spot United's Starlink flights right in Google Flights
          </p>{" "}
          <p className="mt-2 text-sm leading-relaxed text-secondary text-pretty">
            No flight numbers to type: each United result whose assigned aircraft has Starlink gets
            a blue <Pill tone="info">Starlink</Pill> badge in your search results.
            {timing && ` ${timing}`}
          </p>{" "}
          {/* A div, not a p: a sentence's links are underlined (index.html), a button isn't. */}
          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
            <ButtonLink
              href={CHROME_EXTENSION_URL}
              target="_blank"
              rel="noopener noreferrer"
              size="sm"
              data-ext="opened"
            >
              Add to Chrome — free
            </ButtonLink>{" "}
            <a href="/chrome" className={`text-sm ${LINK}`} data-ext="about">
              How it works
            </a>
          </div>{" "}
          <p className="mt-3 text-xs text-muted">
            Chrome on a computer · United flights only · No account
          </p>
        </div>{" "}
        <div className="w-[380px] shrink-0 overflow-hidden rounded border border-subtle">
          <img
            alt="Three United flights in Google Flights results: the 6:10 PM and 9:30 PM flights carry a blue Starlink badge beside their times, the 7:52 PM flight has none."
            src="/static/chrome-badges-united.webp"
            width="380"
            height="225"
            loading="lazy"
            decoding="async"
            // Rows 5-7 of the 505×598 screenshot at its own size: a 75 px row
            // each, so 299 px down is the 6:10 PM flight's top edge.
            className="block h-[225px] w-[380px] bg-white object-none object-[0_-299px]"
          />
        </div>
      </Panel>
    </div>
  );
}
