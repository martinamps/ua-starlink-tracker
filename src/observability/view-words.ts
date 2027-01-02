/**
 * The words a page sends when an answer or a plan was looked at, shared by
 * the browser's script (src/client/view-count.ts) and the server's normalizer
 * (metrics.ts). Nothing is imported here, so the browser bundle takes the
 * lists alone.
 */

/** What a dated flight answer said, as five words. `likely` is any estimate
 * with odds, high or low; `not_found` an answer that was an error. */
export const ANSWER_KINDS = ["yes", "no", "likely", "unknown", "not_found"] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

/**
 * Where a flight answer was looked at, as the beacon's first word: `answer` a
 * dated one (the dated page, the hub's form), `nodate` the undated page's
 * verdict, `recent` a "Your flights" row on a homepage. The last two carry a
 * `surface` tag; a dated answer carries none, so its series reads as it did
 * before they were counted. "recent not_found" fits the beacon's 16 bytes.
 */
export const ANSWER_LINE_SURFACES = { answer: null, nodate: "undated", recent: "recent" } as const;
export type AnswerLineWord = keyof typeof ANSWER_LINE_SURFACES;
export type AnswerSurface = NonNullable<(typeof ANSWER_LINE_SURFACES)[AnswerLineWord]>;

/** How a plan came to be on the screen: `link` is the planner opened at an
 * address that names the two airports (a link, the homepage's route search),
 * `form` a search sent from the planner's own form. */
export const PLAN_VIAS = ["link", "form"] as const;
export type PlanVia = (typeof PLAN_VIAS)[number];

/** Whether the plan listed any flight: a nonstop or a connection. */
export const PLAN_FOUNDS = ["found", "none"] as const;
export type PlanFound = (typeof PLAN_FOUNDS)[number];

/** The route line under a no or odds answer: `shown` once the answer it sits
 * under is counted as looked at, `opened` its link followed. */
export const ROUTE_LINE_ACTIONS = ["shown", "opened"] as const;
export type RouteLineAction = (typeof ROUTE_LINE_ACTIONS)[number];

/** What the answer under it said: a no, or odds (the view count's `likely`).
 * Words short enough that "next opened odds" fits the beacon's 16 bytes. */
export const ROUTE_LINE_ANSWERS = ["no", "odds"] as const;
export type RouteLineAnswer = (typeof ROUTE_LINE_ANSWERS)[number];

/**
 * Why a dated no or odds answer drew no route line, sent as the answer's
 * view's third word ("answer no passed") and counted as its `reason` tag. An
 * answer that drew the line sends none (its `next shown` says so).
 * `off`: the site has no route planner. `flown`: the date's flown panel
 * stands in for the card. `passed`: the date is over at the origin. `far`:
 * the date is past the route board's window. `failed`: reading the routes
 * threw. `no_route`: the answer has no route to read (no leg, no schedule,
 * or one that its number is leaving).
 * `unlisted`: the route has no flights on record. `none_likely`: the route
 * has no other flight rated likely. `not_better`: it has some, none beating
 * the answer's own odds. `other_route`: the no names a plane on a route the
 * page didn't read (a re-check found another plane).
 * "answer likely none_likely" (25 bytes) fits the beacon's 32.
 */
export const ROUTE_LINE_MISSES = [
  "off",
  "flown",
  "passed",
  "far",
  "failed",
  "no_route",
  "unlisted",
  "none_likely",
  "not_better",
  "other_route",
] as const;
export type RouteLineMiss = (typeof ROUTE_LINE_MISSES)[number];

/**
 * A hub answer from an airline held by its own statement about one aircraft
 * type (Virgin Atlantic, SAS) or about routes (Aer Lingus): the hub's form
 * opens a box under it for the type the booking shows, or for both airports.
 * `type_asked` / `route_asked`: the search sent none, and the box opened
 * under the answer ("It depends on the aircraft", "Route needed").
 * `type_entered` / `route_entered`: the search carried what the box asked
 * for (a type; both airports), whatever the answer to it was. Sent as the
 * dated view's third word ("answer unknown type_asked") and counted as its
 * `action` tag, so the dated count is the one it always was, and entered over
 * asked is how many went on to answer the box. Only the step is sent, never
 * the type or the airports. "answer not_found route_entered" (30 bytes) fits
 * the beacon's 32.
 */
export const STATEMENT_ASK_STEPS = [
  "type_asked",
  "type_entered",
  "route_asked",
  "route_entered",
] as const;
export type StatementAskStep = (typeof STATEMENT_ASK_STEPS)[number];

/** The undated page's third word where the page looked its next departure up
 * itself ("nodate yes looked_up"), counted as the view's `action` tag: the
 * answer beside it is what the look-up left on the screen, `unknown` where it
 * found no plane, was refused or failed. None on a view that left first.
 * "nodate not_found looked_up" (26 bytes) fits the beacon's 32. */
export const LOOKED_UP_WORD = "looked_up";

/** Why the server read no route for the line at all: the date is past the
 * route board's window, or the read threw. */
export type RouteUnread = Extract<RouteLineMiss, "far" | "failed">;

/** Why the server dropped one route it read. */
export type RouteDropReason = Extract<RouteLineMiss, "unlisted" | "none_likely">;

/** The Chrome extension offer beside a United flight answer, on a desktop
 * browser: `shown` once the answer it sits beside is counted as looked at,
 * `opened` its store link followed, `about` its link to /chrome followed.
 * "ext opened" fits the beacon's 16 bytes. */
export const EXTENSION_LINE_ACTIONS = ["shown", "opened", "about"] as const;
export type ExtensionLineAction = (typeof EXTENSION_LINE_ACTIONS)[number];

/** A traveller's answer on a flown flight: it had Starlink, or it didn't. */
export const FLOWN_SAID = ["had", "didnt"] as const;
export type FlownSaid = (typeof FLOWN_SAID)[number];

/** A part of a fleet list (/fleet) on a screen: `fleet` the page itself,
 * `hangar` its picture of every aircraft, `likely` its list of planes seen
 * leaving a fit line that no list names yet. Hangar or likely over fleet is
 * how many visits reach that part. */
export const FLEET_PARTS = ["fleet", "hangar", "likely"] as const;
export type FleetPart = (typeof FLEET_PARTS)[number];

/** The screen it was on: `narrow` under 768 px, where the page folds its long
 * lists (src/client/entries/fleet.ts), `wide` the rest. */
export const SCREEN_WIDTHS = ["narrow", "wide"] as const;
export type ScreenWidth = (typeof SCREEN_WIDTHS)[number];

/**
 * What a fleet list's (/fleet) visit did next, after the page's own view
 * (FLEET_PARTS' `fleet`): the beacon's first word, then the screen width, each
 * word at most once a page view and only on a fresh arrival. `flchip` a type
 * chip under the count tapped; `flcheck` its "Check your flight" link tapped;
 * `flfree` its "Starlink is free for …" link tapped; `flfocus` the find box
 * taken up; `flsent` the box sent with something typed in it; `flmiss` the
 * page arrived as the box's answer and it matched nothing. Each over the
 * page's view is how many visits took that way to an answer; missed over the
 * sent before it, how many searches found nothing. The second word of each
 * pair is its `action` tag. "flcheck narrow" fits the beacon's 16 bytes.
 */
export const FLEET_STEP_WORDS = {
  flchip: "chip",
  flcheck: "check",
  flfree: "free",
  flfocus: "focused",
  flsent: "sent",
  flmiss: "missed",
} as const;
export type FleetStepWord = keyof typeof FLEET_STEP_WORDS;
export type FleetStep = (typeof FLEET_STEP_WORDS)[FleetStepWord];

/** The newly-equipped log (/newly-equipped) on a screen: the beacon's first
 * word, then its screen width. "installs narrow" fits the beacon's 16 bytes. */
export const INSTALL_LOG_WORD = "installs";

/**
 * The "since your last visit" line's link to the log carries this word as
 * its fragment (/newly-equipped#since), and the log's view adds it as a third
 * word ("installs narrow since"), counted as the tag `via:since`. The
 * page's own request never carries the fragment, and the word says only
 * that the view came through the line: no date, no visit time, no count,
 * nothing the browser kept. A view by any other way sends no third
 * word. "installs narrow since" fits the view beacon's 32 bytes.
 */
export const INSTALL_LOG_VIAS = ["since"] as const;
export type InstallLogVia = (typeof INSTALL_LOG_VIAS)[number];

/** The newly-equipped log's likely list on a screen: the beacon's first word,
 * then the screen width, counted as the log's view with the tag `part:likely`.
 * "loglikely narrow" fits the beacon's 16 bytes. */
export const INSTALL_LOG_LIKELY_WORD = "loglikely";

/** The hangar's replay of the rollout (src/client/hangar-replay.ts):
 * `started` Play pressed from the first day, `linked` the first press on a
 * page opened at the replay's own address (/fleet/replay), in place of
 * `started`, `finished` a pressed play that reached today. Each at most once
 * a page load, so every pressed play is `started` + `linked`. A replay that
 * began on its own, the hangar having come into view, is never one of those:
 * `auto` it began, `autoend` it reached today untouched, `autostop` the
 * visitor stopped it first (Pause, Done or the slider). "replay finished"
 * fits the beacon's 16 bytes. */
export const HANGAR_REPLAY_ACTIONS = [
  "started",
  "linked",
  "finished",
  "auto",
  "autoend",
  "autostop",
] as const;
export type HangarReplayAction = (typeof HANGAR_REPLAY_ACTIONS)[number];

/**
 * A visit to an airline site's homepage, before any answer: the beacon's
 * first word, then the screen width (SCREEN_WIDTHS), each word at most once a
 * page view and only on a fresh arrival. `homeview` the page on a screen;
 * `homefocus` the flight-number field of its form (#home-flight-search) taken
 * up, a tap or a Tab into it; `hometyped` a first character in that field;
 * `homesent` the form sent with a number in it; `homedown` the page scrolled
 * half a screen. Focus over view is how many start a flight check, typed over
 * focus how many have a number to give, sent over typed how many finish, and
 * down over view how many read past the first screen. On a homepage with a
 * route search under the flight form (#home-route-search, United's and Alaska's),
 * `routefocus` is either of its airport boxes taken up and `routesent` that
 * form sent with both boxes filled: a try, counted before the airport names
 * are read, so it includes a search that stops on a box needing a choice or
 * a name we can't place. `routedated` is such a send with a day picked
 * under the boxes, so its plan arrives dated: route_sent less route_dated is
 * the undated sends. Searches that reach the planner are `plan.view`'s
 * `via:link`. The second word of each pair is its `action` tag. A third
 * word, the visit's arrival (HOME_ARRIVALS), follows the screen width.
 */
export const HOME_STEP_WORDS = {
  homeview: "shown",
  homefocus: "focused",
  hometyped: "typed",
  homesent: "sent",
  homedown: "scrolled",
  routefocus: "route_focused",
  routesent: "route_sent",
  routedated: "route_dated",
} as const;
export type HomeStepWord = keyof typeof HOME_STEP_WORDS;
export type HomeStep = (typeof HOME_STEP_WORDS)[HomeStepWord];

/**
 * How a homepage visit arrived, as its steps' `source` tag: the server's own
 * `visit_source` for the page's request (classifyVisitSource), cut to these
 * nine by homeArrival (observability/landing.ts). The first seven are
 * `starlink.landing`'s `source` words, so a step lines up with the clicked
 * arrivals counted on the same page; `own` is a click from one of this
 * site's pages, and `direct` a typed address, a bookmark or an app with no
 * referrer. The page carries the word (data-arrival) and the beacon sends it
 * back: the browser reads no referrer for it. The longest step line,
 * "routefocus narrow opensearch" (28 bytes), fits the view beacon's 32.
 */
export const HOME_ARRIVALS = [
  "search",
  "assistant",
  "social",
  "link",
  "extension",
  "opensearch",
  "other",
  "own",
  "direct",
] as const;
export type HomeArrival = (typeof HOME_ARRIVALS)[number];

/**
 * A check on the paste-a-booking page (/check-trip), as the beacon's second
 * word after TRIP_STEP_WORD: `shown` the page drew its result for a check
 * sent with something in the box; `read` that result named at least one
 * flight, this site's or (on an airline site) another airline's left out;
 * `answered` at least one of its rows got an answer, not a failure.
 * Each at most once a page view, whatever is checked again; an empty box
 * sends nothing. Read over shown is how often a paste is read, answered over
 * read how often a read check reaches an answer. Nothing pasted is sent:
 * no text, no flight, no date. "trip answered" fits the beacon's 32 bytes.
 */
export const TRIP_STEP_WORD = "trip";
export const CHECK_TRIP_STEPS = ["shown", "read", "answered"] as const;
export type CheckTripStep = (typeof CHECK_TRIP_STEPS)[number];
