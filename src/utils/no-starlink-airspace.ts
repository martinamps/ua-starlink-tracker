/**
 * Countries over which airlines that fly Starlink tell their passengers it is
 * off, and for which we know of nothing that says otherwise (both pages read
 * 2026-12-04):
 *
 *  - British Airways, Starlink Wi-Fi FAQ: "Currently, Starlink does not provide
 *    connectivity over Russia, China, Belarus, North Korea, Northern Cyprus
 *    and India."
 *    https://www.britishairways.com/content/information/entertainment/wifi-on-board/starlink
 *  - Asiana Airlines, Starlink in-flight Wi-Fi FAQ: "Service will be
 *    temporarily unavailable when the aircraft passes through the airspace of
 *    certain countries where satellite communication approvals are restricted
 *    (e.g., China, India, Pakistan, etc.)."
 *    https://flyasiana.com/C/KH/EN/contents/inflight-wi-fi
 *
 * China and Russia are left out on purpose, because the sources disagree. A
 * study that tracked aircraft from March to July 2026 (pages of November 24 and
 * 25, 2026, read 2026-12-25) saw Qatar's and Emirates' stay connected over
 * mainland China, and Emirates' over Russia; over India and Pakistan it saw
 * aircraft drop off at the border. It tested whether the aircraft's router
 * answers, not the passengers' Wi-Fi. So we make no claim either way for those
 * two: not that Starlink is off there, and not that it works.
 *    https://pulse.internetsociety.org/en/blog/2026/11/measuring-starlink-aviation-around-the-world/
 *    https://isoclive.substack.com/p/measuring-starlink-aviation
 *
 * Northern Cyprus has no airport code of its own here. Only a flight that
 * departs from or lands in one of these countries is named: a flight that
 * crosses one en route would need its track, which a schedule doesn't give.
 */
import { airportCountry } from "./airport-geo";

const NO_STARLINK_COUNTRIES: Record<string, string> = {
  BY: "Belarus",
  IN: "India",
  KP: "North Korea",
  PK: "Pakistan",
};

/** "Starlink doesn't work over India, so expect no Wi-Fi for that part of the flight." or "". */
export function noStarlinkAirspaceSentence(airports: ReadonlyArray<string | null>): string {
  const names = [
    ...new Set(
      airports.flatMap((code) => {
        const name = code ? NO_STARLINK_COUNTRIES[airportCountry(code) ?? ""] : undefined;
        return name ? [name] : [];
      })
    ),
  ];
  if (names.length === 0) return "";
  const list =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
  return `Starlink doesn't work over ${list}, so expect no Wi-Fi for that part of the flight.`;
}
