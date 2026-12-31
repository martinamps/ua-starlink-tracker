/**
 * Wi-Fi speeds others have published for an airline's Starlink service: an
 * independent tester's median, a reporter's test on a named flight, the
 * airline's own stated figure. Shown, labelled as theirs, only while our own
 * passengers' speed checks (server/speed-check.ts) are below their gates.
 *
 * Held to rollout-facts.ts's rule: an entry says only what the page at
 * `source.url` says, read on that page, never from memory or a search
 * snippet. A figure that reaches us through another publisher (Ookla's
 * median, as a news site reported it; the airline's claim, as a trade site
 * quoted it) names both, and `source` is the page we read. Forums, social
 * posts and anonymous speed-test screenshots don't belong here; nor does
 * any page the airline runs, for United.
 */
import type { KnownAirlineCode } from "./registry";

/** A figure as its source words it: "217", "above 200", "up to 250". */
export interface PublishedReading {
  mbps: number;
  bound?: "above" | "up to";
}

export interface PublishedSpeed {
  airline: KnownAirlineCode;
  /** Whose figure it is, as the line credits it. */
  who: string;
  /** "median" sums many people's tests, "test" is one reporter's own run,
   * "claim" is what the airline says to expect. */
  kind: "median" | "test" | "claim";
  down: PublishedReading;
  up?: PublishedReading;
  /** Where and how the figure was read, in the source's own terms, to follow
   * the figures in one sentence. Holds no number: those live above. A claim's
   * says which aircraft it was made of, and every sentence that prints the
   * claim prints it too. */
  context: string;
  /** YYYY-MM-DD: the day the test ran where the source gives it, else the
   * day the source was published. */
  date: string;
  dateIs: "measured" | "published";
  /** A test on a flight run for reporters, not a scheduled one. */
  mediaFlight?: true;
  source: {
    label: string;
    url: string;
    /** Set where `source` is another publisher's report of `who`'s figure. */
    reportedBy?: string;
  };
}

export const PUBLISHED_SPEEDS: readonly PublishedSpeed[] = [
  {
    airline: "UA",
    who: "Ookla",
    kind: "median",
    down: { mbps: 319.99 },
    context:
      "on United flights whose Wi-Fi came from Starlink, in Speedtest results from the second half of 2025",
    date: "2026-04-28",
    dateIs: "published",
    source: {
      label: "Android Authority: New report shows which airlines offer the best Wi-Fi",
      url: "https://www.androidauthority.com/ookla-in-flight-wi-fi-results-3661536/",
      reportedBy: "Android Authority",
    },
  },
  {
    airline: "UA",
    who: "Upgraded Points",
    kind: "test",
    down: { mbps: 200, bound: "above" },
    up: { mbps: 20, bound: "above" },
    context:
      "in each of several tests on a media flight from Chicago O'Hare, on a United Boeing 737-800",
    date: "2025-10-14",
    dateIs: "measured",
    mediaFlight: true,
    source: {
      label:
        "Upgraded Points: I Tested United's Starlink Wi-Fi on the First Retrofitted Mainline Jet",
      url: "https://upgradedpoints.com/news/united-starlink-mainline-preview-flight/",
    },
  },
  {
    airline: "UA",
    who: "The Points Guy",
    kind: "test",
    down: { mbps: 217 },
    up: { mbps: 26.8 },
    context:
      "in one test on a SkyWest-operated media flight from Chicago O'Hare, a week before the service's debut",
    date: "2025-05-08",
    dateIs: "measured",
    mediaFlight: true,
    source: {
      label: "The Points Guy: United set for May 15 Starlink debut on some planes",
      url: "https://thepointsguy.com/news/united-airlines-starlink-wifi-debut",
    },
  },
  {
    airline: "UA",
    who: "United",
    kind: "claim",
    down: { mbps: 250, bound: "up to" },
    // Said of the regional jets alone, at the first E175's install: "passengers
    // on board Starlink-equipped regional aircraft can expect Wi-Fi speeds up
    // to 250 megabits per second". Runway Girl Network's report of it refuses
    // our fetches, so the page cited is AirlineGeeks'.
    context: "on its Starlink-equipped regional aircraft",
    date: "2025-03-07",
    dateIs: "published",
    source: {
      label: "AirlineGeeks: United Debuts First Starlink-Equipped Jet",
      url: "https://airlinegeeks.com/2025/03/07/united-debuts-first-starlink-equipped-jet/",
      reportedBy: "AirlineGeeks",
    },
  },
];

/** An airline's published speeds, newest first. */
export function publishedSpeeds(code: string): PublishedSpeed[] {
  return PUBLISHED_SPEEDS.filter((p) => p.airline === code).sort((a, b) =>
    b.date.localeCompare(a.date)
  );
}
