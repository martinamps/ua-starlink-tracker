import type { SiteConfig } from "../../airlines/registry";
import { CHROME_EXTENSION_URL } from "../../utils/chrome-extension";
import { LINK } from "../layout";

export const EXTENSION_LINE_ID = "extension-line";

/**
 * The published extension (1.2.0) answers United flights only and shows no
 * odds, so the line is drawn on United's site alone and claims no more than a
 * badge on a United result whose assigned aircraft has Starlink. Desktop only:
 * the extension is Chrome on a computer, so a phone or a touch tablet (no fine
 * pointer, or narrower than lg) never sees it.
 */
export function offersExtensionLine(site: SiteConfig): boolean {
  return site.features.chromeExtension && site.scope === "UA";
}

/** The class that hides a second mention of the extension wherever this line shows. */
export const HIDDEN_WHERE_EXTENSION_LINE = "lg:pointer-fine:hidden";

export function ExtensionLine() {
  return (
    <p id={EXTENSION_LINE_ID} className="mt-3 hidden text-sm text-muted lg:pointer-fine:block">
      Shopping on Google Flights? Our free{" "}
      <a href={CHROME_EXTENSION_URL} target="_blank" rel="noopener noreferrer" className={LINK}>
        Chrome extension
      </a>{" "}
      marks United flights whose assigned aircraft has Starlink, right in your results.
    </p>
  );
}
