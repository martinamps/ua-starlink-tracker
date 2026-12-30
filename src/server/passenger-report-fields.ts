/**
 * What one banner report leaves in `passenger_reports`, column by column, and
 * the sentence the banner shows about it. The two live together so neither can
 * change alone: tests/passenger-detect.test.ts fails on a column that is not
 * classified here, on a "blank" column that gets written, and on a banner that
 * drops a disclosed phrase.
 */

type ColumnUse =
  /** Named to the visitor, in these words, in the banner's sentence. */
  | { kind: "disclosed"; says: string }
  /** Computed from disclosed columns and our own flight data; nothing new about the visitor. */
  | { kind: "derived"; from: readonly string[] }
  /** The same for every banner report: row id and the two fixed labels. */
  | { kind: "bookkeeping" }
  /** Never written for a banner report. Legacy columns stay in the table (NULL or ""). */
  | { kind: "blank" };

const FLIGHT = "the flight number";
const TIME = "the time";
const IN_RANGE = "that your IP is in Starlink's published range";
const DEDUPE_KEY = "a scrambled code for your network, never the address itself";

export const PASSENGER_REPORT_COLUMNS: Record<string, ColumnUse> = {
  id: { kind: "bookkeeping" },
  source: { kind: "bookkeeping" },
  outcome: { kind: "bookkeeping" },
  claimed_flight: { kind: "disclosed", says: FLIGHT },
  reported_at: { kind: "disclosed", says: TIME },
  in_geofeed: { kind: "disclosed", says: IN_RANGE },
  ip_prefix: { kind: "disclosed", says: DEDUPE_KEY },
  airborne_match: { kind: "derived", from: ["claimed_flight", "reported_at"] },
  // The banner sends neither; the endpoint still accepts them as claims about
  // the aircraft, so they are blank for a banner report rather than removed,
  // and are erased with the flight number where a caller did send them.
  claimed_tail: { kind: "blank" },
  claimed_date: { kind: "blank" },
  ip: { kind: "blank" },
  router_id: { kind: "blank" },
  ua_hash: { kind: "blank" },
};

/** How long a report blocks a repeat from the same network and source. */
export const DEDUPE_WINDOW_SEC = 6 * 3600;
/** The sweep that blanks expired dedupe keys when no new report does it first. */
export const DEDUPE_KEY_SWEEP_INTERVAL_SEC = 6 * 3600;
/** The promise in the sentence below; the test checks window + sweep fits inside it. */
export const DEDUPE_KEY_MAX_LIFE_SEC = 24 * 3600;

/** The promise in the sentence below for what names a flight in a report. */
export const REPORT_FLIGHT_MAX_LIFE_SEC = 2 * 24 * 3600;
const REPORT_FLIGHT_DAYS_WORD = "two";
/**
 * When a report's flight is due to go. Nothing reads it back. The sweep erases
 * it at its next run and at boot (eraseReportFlights in server.ts), so this
 * window plus two DEDUPE_KEY_SWEEP_INTERVAL_SEC must fit inside the promise:
 * one sweep may fail. A test holds it there, with two hours to spare for a
 * late one.
 */
export const REPORT_FLIGHT_WINDOW_SEC = 34 * 3600;

/**
 * Reports the table takes in a day, from every network together: several
 * times the busiest day of the month to 5 Dec 2026.
 */
export const MAX_REPORTS_PER_DAY = 1000;
/** Rows the table keeps; the sweep drops the oldest past this. At least 250
 * days of reports, and nothing reads a row once it is a day old. */
export const MAX_REPORT_ROWS = 250_000;

export const PASSENGER_REPORT_PRIVACY_NOTE = `Your report stores only ${FLIGHT}, ${TIME}, and ${IN_RANGE}. We erase ${FLIGHT} within ${REPORT_FLIGHT_DAYS_WORD} days. To block repeat reports we also keep ${DEDUPE_KEY}, and erase it within a day.`;

/** The portal the automatic check tries, as a visitor would recognise it. */
export const ONBOARD_PORTAL_HOST = "onboard.united.com";
/** The three answers the automatic check can send, in the page's words; the
 * keys are the outcomes PROBE_SNIPPET posts. */
export const ONBOARD_CHECK_OUTCOMES = {
  onboard_reachable: "reached",
  onboard_unreachable: "not reached",
  timeout: "no answer within four seconds",
} as const;

/**
 * What the automatic check (PROBE_SNIPPET) does, for the methodology page. It
 * asks the visitor nothing, so unlike the banner it has no place of its own to
 * say so. tests/passenger-detect.test.ts holds these sentences to the snippet
 * and to the row a check leaves.
 */
export const ONBOARD_CHECK_NOTICE = {
  when: "If your connection's address is in Starlink's published address list, each page of this site runs one automatic check when it loads. That list covers Starlink on aircraft and Starlink at home alike. Visitors on any other connection never get the check.",
  what: `Your browser tries to reach United's onboard Wi-Fi portal (${ONBOARD_PORTAL_HOST}), to see whether you are on a United aircraft. It sends no cookies and no sign-in, and reads nothing back. It then tells our server one of three things: ${Object.values(ONBOARD_CHECK_OUTCOMES).join(", ")}.`,
  kept: `We keep ${TIME}, that result, and ${IN_RANGE}. To block repeat results we also keep ${DEDUPE_KEY}, and erase it within a day. The check sends no flight number, and the stored result holds no address and no browser details.`,
  use: "Results are counted and stored. They do not change any aircraft's status on this site.",
  banner:
    "On each page the same visitors see a box that asks for their flight number and offers a speed check. It sends nothing unless you fill it in or tap the check, and it says what each stores. Close it and it stays closed for at least 12 hours. If the automatic check doesn't reach the portal, later pages leave the box out until four weeks after the last check that doesn't reach it. If it gets no answer three times in a row, they leave it out for a day after the last of them; a second such run, a week; a third, four weeks. A check that reaches the portal brings the box back at once. Your browser, not our server, remembers those answers, and our pages stop using them four weeks after the last check: a run of no answer after that counts as the first again. It also remembers the flight you sent, so later pages offer the speed check for that flight.",
} as const;
