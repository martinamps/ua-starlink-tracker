/**
 * A replay of what the IndexNow sender was asked to carry from 27 Nov 2026
 * 00:00Z to 1 Dec 2026 10:45Z, through the sender's own code with a stand-in
 * engine and a stand-in page server. Nothing is fetched and nothing is sent.
 *
 * The events are the sender's own log lines for those hours (Datadog, read
 * 1 Dec 2026): every "new UA tail(s)" line, every "rollout facts changed"
 * line with the pages it named, and every status ping on United's site at
 * the size it was logged. The first three days fill the ledgers and are
 * scored for their tails; edits are scored from 30 Nov 00:00Z. After the
 * last event the clock runs on with no news, so what still waits is seen
 * going out.
 *
 * What the replay cannot know, and assumes:
 * - a pass every five minutes, and one at each event's own second;
 * - every page serves and indexes but the hub's /airlines/united and
 *   /airlines/alaska, which the app marks noindex (both have a site of their
 *   own);
 * - the engine accepts every send;
 * - a status ping is replayed as stand-in addresses at its logged size, but
 *   the first-read ping that came two minutes before a new tail names the
 *   real five pages, so the ten-minute and once-a-day rules meet it;
 * - every changed page is an edit, none a new page.
 *
 * With `fixedPages` the sender is also given each live site's fixed sitemap
 * pages, a stand-in list that gains a page at each `newPages` entry's time.
 * REAL_NEW_PAGES are the three fixed pages of 30 Nov that no rule told:
 * Alaska's two answer pages and the hub's MCP setup page, each at the time
 * its pull request was merged (the restart came a few minutes after).
 *
 * A `takeback` event takes a counted tail's count back: the tail leaves the
 * list, its own page turns noindex, and the sender is told as the scrape and
 * the verifier tell it. None happened on the real days.
 *
 * madeUpDay builds a day that did not happen: five to eight new tails in a
 * few hours on both sites, with edits, status pings and new pages before,
 * among or after them.
 *
 * loneTakeBack is a day whose only news is a count made and taken back.
 *
 * `bun tests/indexnow-replay.ts` prints the table for main's rule and each
 * rule that was weighed; `--made-up` adds the made-up days, `--gaps` the days
 * built to the two gaps, `--sends` every send.
 */

import { aircraftPagesFor } from "../src/airlines/aircraft-pages";
import { SITES, type SiteConfig } from "../src/airlines/registry";
import { AIRLINE_FACTS, type AirlineFactsEntry } from "../src/airlines/rollout-facts";
import {
  DAILY_URL_CAP,
  EDIT_TAIL_FLOOR,
  FACT_TAIL_RESERVE,
  type FactRoomAsk,
  NEW_PAGE_TAIL_RESERVE,
  OWN_SITE_TAIL_RESERVE,
  createIndexNow,
  ensureIndexNowKey,
} from "../src/scripts/indexnow";
import { addFleet, addPlane, makeFreshDb, rememberReads } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const DAY_MS = 24 * 3600_000;
const PASS_MS = 5 * 60_000;

const at = (stamp: string) => Date.parse(`2026-${stamp}Z`);
export const REPLAY_START = at("11-27T00:00:00");
export const SCORE_FROM = at("11-30T00:00:00");
export const LAST_EVENT_READ = at("12-01T10:45:00");
const REPLAY_END = at("12-03T12:00:00");
const HOUR_MS = 3600_000;

export type Event =
  | { at: number; kind: "tail"; tail: string }
  | { at: number; kind: "page"; host: string; path: string }
  /** `pages` are the hub's /airlines slugs; `timelineUA` United's /timeline;
   * `types` the airline whose type pages changed with it. */
  | {
      at: number;
      kind: "facts";
      slugs: string[];
      timelineUA?: boolean;
      types?: "united" | "alaska";
    }
  | { at: number; kind: "ping"; size: number; firstReadOf?: string }
  | { at: number; kind: "takeback"; tail: string };

const facts = (
  stamp: string,
  slugs: string,
  more: Partial<Event & { kind: "facts" }> = {}
): Event => ({
  at: at(stamp),
  kind: "facts",
  slugs: slugs.split(" "),
  ...more,
});
const ping = (stamp: string, size: number, firstReadOf?: string): Event => ({
  at: at(stamp),
  kind: "ping",
  size,
  firstReadOf,
});
const tail = (stamp: string, name: string): Event => ({ at: at(stamp), kind: "tail", tail: name });

/** Every hub line named /timeline, so every changed fact is a dated one. */
export const EVENTS: Event[] = [
  ping("11-27T00:38:01", 5, "N76288"),
  tail("11-27T00:38:55", "N76288"),
  ping("11-27T19:12:14", 3),
  ping("11-27T19:46:10", 3),
  facts("11-28T02:55:51", "iag westjet"),
  ping("11-28T07:34:32", 5, "N76532"),
  tail("11-28T07:35:26", "N76532"),
  ping("11-28T16:11:35", 2),
  ping("11-28T17:23:16", 3),
  ping("11-28T21:13:04", 5, "N37536"),
  tail("11-28T21:15:44", "N37536"),
  ping("11-29T00:18:27", 3),
  ping("11-29T01:50:01", 5, "N17301"),
  tail("11-29T01:51:55", "N17301"),
  facts(
    "11-29T04:46:57",
    "aer-lingus air-france airbaltic copa emirates gulf-air iag iberia jsx klm korean-air lufthansa royal-air-maroc sas southwest westjet zipair alaska hawaiian qatar united",
    { timelineUA: true, types: "alaska" }
  ),
  facts("11-29T07:26:40", "flydubai gulf-air"),
  ping("11-29T23:09:52", 3),
  ping("11-30T02:53:05", 3),
  ping("11-30T05:12:30", 3),
  facts("11-30T07:14:21", "turkish"),
  facts("11-30T07:51:44", "air-new-zealand cebu-pacific-indigo turkish united", {
    types: "united",
  }),
  facts("11-30T08:29:47", "cebu-pacific-indigo"),
  facts("11-30T08:58:15", "united", { timelineUA: true }),
  facts("11-30T09:26:57", "delta"),
  facts("11-30T10:31:30", "iag korean-air lufthansa"),
  facts("11-30T10:58:07", "air-tahiti-nui vietjet"),
  facts("11-30T11:45:43", "united"),
  ping("11-30T15:06:02", 3),
  ping("11-30T15:07:31", 1),
  facts("11-30T15:18:08", "cathay-pacific china-airlines jetstar malaysia-airlines qantas"),
  ping("11-30T15:29:13", 2),
  facts("11-30T16:11:52", "alaska hawaiian"),
  facts(
    "11-30T16:54:02",
    "ethiopian-airlines finnair lot-polish-airlines tap-air-portugal vietnam-airlines"
  ),
  facts("11-30T17:18:13", "air-france copa emirates southwest alaska hawaiian qatar united"),
  facts("11-30T17:43:22", "virgin-australia"),
  ping("11-30T20:00:24", 3),
  ping("11-30T22:41:12", 3),
  ping("12-01T00:41:46", 5, "N17328"),
  tail("12-01T00:43:39", "N17328"),
  ping("12-01T02:07:49", 5, "N14530"),
  tail("12-01T02:11:43", "N14530"),
  ping("12-01T03:00:34", 1),
  ping("12-01T03:00:35", 3, "N17408"),
  tail("12-01T03:04:58", "N17408"),
  tail("12-01T03:44:07", "N27205"),
  facts("12-01T03:45:04", "air-canada korean-air"),
  ping("12-01T10:29:04", 5, "N17425"),
  tail("12-01T10:33:58", "N17425"),
];

const HUB_NOINDEX = new Set(["/airlines/united", "/airlines/alaska"]);
const SUMMARY_PAGES = ["/", "/fleet", "/newly-equipped", "/feed.xml"];

export interface ReplayRule {
  name: string;
  /** Absent: the sender's own rule. */
  factRoom?: (ask: FactRoomAsk) => number;
  pingRoom?: (ask: { sent: number; tailSent: number; hub: boolean }) => number;
  /** Absent: they hold back, as the sender does. */
  yieldToWaitingTails?: boolean;
  /** A taken-back count goes as a status ping, shed for good when it has no
   * place (the sender before take-backs were queued). Absent: it is queued. */
  takeBackAsPing?: boolean;
  /** An announcement that does not fit whole waits (the sender before
   * summary pages could be spared). */
  wholeAnnouncements?: boolean;
  /** A queued take-back's summary pages take any free place, while a tail
   * waits too (the sender before they were kept inside the share). */
  takeBackOutsideShare?: boolean;
  /** A take-back's home page and /fleet are also held to once in 24 hours,
   * the status ping's rule (weighed, not chosen). */
  takeBackHomePages?: "since" | "daily";
}

const NEW_PAGE_SHARE = DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE;
const EDIT_SHARE = DAILY_URL_CAP - FACT_TAIL_RESERVE;

/** Main's rule before this change: an edit leaves tails 20 less what tails
 * used, never under 5; a status ping takes any free place; and nothing holds
 * back for a tail that waits. */
export const MAIN_RULE: ReplayRule = {
  name: "main: an edit leaves tails 20 less what they used, a ping takes any place, nothing holds back",
  factRoom: ({ sent, tailSent, fresh }) =>
    DAILY_URL_CAP -
    (fresh ? NEW_PAGE_TAIL_RESERVE : Math.max(FACT_TAIL_RESERVE - tailSent, EDIT_TAIL_FLOOR)) -
    sent,
  pingRoom: ({ sent }) => DAILY_URL_CAP - sent,
  yieldToWaitingTails: false,
  wholeAnnouncements: true,
  takeBackAsPing: true,
};

/** This change's shape with other numbers: edits and status pings hold at
 * most `own` places on an airline's own site and `hub` on the hub. */
export const yielding = (own: number, hub: number, holdBack = true): ReplayRule => {
  const room = ({ sent, tailSent, hub: onHub }: { sent: number; tailSent: number; hub: boolean }) =>
    Math.min((onHub ? hub : own) - (sent - tailSent), DAILY_URL_CAP - EDIT_TAIL_FLOOR - sent);
  return {
    name: `edits and pings hold at most ${own} on United's site and ${hub} on the hub${holdBack ? "" : ", and nothing holds back"}`,
    factRoom: (ask) => (ask.fresh ? NEW_PAGE_SHARE - ask.sent : room(ask)),
    pingRoom: room,
    yieldToWaitingTails: holdBack,
    // Weighed when an announcement went whole or waited.
    wholeAnnouncements: true,
  };
};

const OWN_SHARE = DAILY_URL_CAP - OWN_SITE_TAIL_RESERVE;

/** The rule before this change (#442): an announcement that does not fit
 * whole waits, whatever it names, and a taken-back count is a status ping
 * like any other. */
export const BEFORE_GAPS: ReplayRule = {
  name: "before: an announcement goes whole or waits, a taken-back count is a ping",
  wholeAnnouncements: true,
  takeBackAsPing: true,
};
/** The rule before a take-back's summary pages were kept inside the share
 * (#444): all five of its pages take any free place. */
export const TAKE_BACK_ANYWHERE: ReplayRule = {
  name: "before: a taken-back count's summary pages take any free place",
  takeBackOutsideShare: true,
};
/** Weighed and not chosen: a take-back's home page and /fleet held to once
 * in 24 hours, as a status ping's are. */
export const TAKE_BACK_HOME_DAILY: ReplayRule = {
  name: "weighed: a taken-back count's home page and /fleet at most once in 24 hours",
  takeBackHomePages: "daily",
};
export const CHOSEN_NAME = `the sender: edits and pings hold at most ${OWN_SHARE} on United's site and ${EDIT_SHARE} on the hub, none goes while a tail waits, a taken-back count is queued (its own page into any free place, its summary pages into the share), and an announcement that does not fit may spare summary pages told that day`;

/** The other rules that were weighed (the test holds the outcomes). The
 * first is this change without holding back for a waiting tail. The second
 * leaves United's site the hub's twenty (#437's rule with pings under it).
 * The next three keep more of the hub for tails: six, seven and eight
 * announcements instead of five. The last keeps six on United's site too,
 * which is all its cap can hold. */
export const WEIGHED: ReplayRule[] = [
  yielding(OWN_SHARE, EDIT_SHARE, false),
  yielding(EDIT_SHARE, EDIT_SHARE),
  yielding(OWN_SHARE, 16),
  yielding(OWN_SHARE, 12),
  yielding(OWN_SHARE, 8),
  yielding(4, 8),
];

/** A fixed page a site's sitemap gains at `at`. */
export interface NewPage {
  at: number;
  host: string;
  path: string;
}

/** #409 merged 30 Nov 15:50:45Z (Alaska's answer pages), #420 at 22:15:26Z
 * (the hub lists /mcp). */
export const REAL_NEW_PAGES: NewPage[] = [
  { at: at("11-30T15:50:45"), host: AS, path: "/is-starlink-free" },
  { at: at("11-30T15:50:45"), host: AS, path: "/how-to-check" },
  { at: at("11-30T22:15:26"), host: HUB, path: "/mcp" },
];

/** What every site's stand-in sitemap lists from the start. */
const FIXED_FROM_START = ["/", "/check-flight", "/fleet", "/timeline", "/methodology"];

export interface ReplayOptions {
  /** Hand the sender each site's fixed sitemap pages (the new-page rule). */
  fixedPages?: boolean;
  /** Pages those lists gain on the way; needs `fixedPages`. */
  newPages?: NewPage[];
  /** The news to carry instead of the real days'. */
  events?: Event[];
  /** News on top of it. */
  moreEvents?: Event[];
  /** Another build of the sender (main's own file, for a before and after). */
  create?: typeof createIndexNow;
  /** Edits from here on are scored; absent, from SCORE_FROM. */
  scoreFrom?: number;
}

export interface PageScore extends NewPage {
  /** Every accepted send that named it at or after it was listed. */
  sentAt: number[];
}

export interface EditScore {
  host: string;
  path: string;
  editedAt: number;
  /** The first accepted send at or after the edit; null if none by the end. */
  sentAt: number | null;
}

export interface TailScore {
  tail: string;
  host: string;
  noticedAt: number;
  /** When the site's announcement was accepted (or had nothing left to tell). */
  announcedAt: number | null;
  /** The site's ledger at the pass that noticed it, before that pass sent:
   * addresses tails' announcements put there, and all the others. */
  tailsHeld: number;
  othersHeld: number;
  /** The addresses its announcement still had to send at that pass. */
  needed: number;
  /** Its count was taken back before any announcement went. */
  withdrawn?: boolean;
}

/** A count taken back, and when each of its pages was next told. */
export interface TakeBackScore {
  tail: string;
  at: number;
  /** Path → the first accepted send at or after the take-back that named
   * it; null if none by the end. The tail's own page first. */
  toldAt: Record<string, number | null>;
}

/** Why a tail's announcement went when it did. `behind` is a wait the
 * others' addresses caused: without them it fitted under the cap at once. */
export const waitOf = (t: TailScore): "at once" | "day full of tail news" | "behind others" => {
  if (t.announcedAt !== null && t.announcedAt - t.noticedAt < PASS_MS) return "at once";
  return t.tailsHeld + t.needed > DAILY_URL_CAP ? "day full of tail news" : "behind others";
};

export interface ReplayResult {
  rule: string;
  edits: EditScore[];
  tails: TailScore[];
  /** Per host: the most addresses sent in any 24 hours. */
  peak: Record<string, number>;
  /** Per host: addresses sent from SCORE_FROM to LAST_EVENT_READ. */
  sent: Record<string, number>;
  /** Status pings asked for and addresses they named, and what went. */
  pings: { asked: number; askedAddresses: number; sent: number; sentAddresses: number };
  sends: Array<{ at: number; host: string; paths: string[] }>;
  /** The new fixed pages, with each send that named them. */
  pages: PageScore[];
  takeBacks: TakeBackScore[];
}

export async function replay(
  rule: ReplayRule = { name: "this change" },
  opts: ReplayOptions = {}
): Promise<ReplayResult> {
  const newPages = opts.fixedPages ? (opts.newPages ?? []) : [];
  // Some 1,900 passes, and the tables change before about fifteen of them.
  const db = rememberReads(makeFreshDb());
  let clock = REPLAY_START;
  const sends: ReplayResult["sends"] = [];
  /** Tails whose count was taken back: their own page reads noindex. */
  const takenBack = new Set<string>();
  const slugs = AIRLINE_FACTS.map((e) => ({ slug: e.slug, trackedCode: e.trackedCode }));
  const version = new Map<string, number>();
  let typesOf: Record<string, number> = { united: 0, alaska: 0 };
  let timelineUA = 0;

  const currentFacts = () =>
    slugs.map(
      ({ slug, trackedCode }) =>
        ({
          slug,
          trackedCode,
          facts: [
            { asOf: "2026-01-01", text: `v${version.get(slug) ?? 0}` },
            ...(slug in typesOf
              ? [
                  {
                    asOf: "2026-01-01",
                    text: `types v${typesOf[slug]}`,
                    aircraftPages: slug === "united" ? ["*"] : ["787"],
                  },
                ]
              : []),
          ],
        }) as unknown as AirlineFactsEntry
    );

  try {
    addPlane(db, "N501GJ", "Starlink");
    addFleet(db, "N501GJ", "confirmed", { verifiedWifi: "Starlink" });
    const indexNow = (opts.create ?? createIndexNow)({
      db,
      key: ensureIndexNowKey(db, {}) as string,
      now: () => clock,
      factRoom: rule.factRoom,
      pingRoom: rule.pingRoom,
      yieldToWaitingTails: rule.yieldToWaitingTails,
      wholeAnnouncements: rule.wholeAnnouncements,
      takeBackOutsideShare: rule.takeBackOutsideShare,
      takeBackHomePages: rule.takeBackHomePages,
      ...(opts.fixedPages
        ? {
            fixedPages: (site: SiteConfig) => [
              ...FIXED_FROM_START,
              ...newPages
                .filter((p) => p.host === site.canonicalHost && p.at <= clock)
                .map((p) => p.path),
            ],
          }
        : {}),
      facts: currentFacts,
      timelines: () => ({
        UA: {
          milestones: [
            {
              date: "2026-01-01",
              title: "t",
              fact: `v${timelineUA}`,
              source: { label: "s", url: "https://example.com/", published: "2026-01-01" },
            },
          ],
          targets: [],
        },
      }),
      dispatch: async (req) => {
        const url = new URL(req.url);
        const noindex =
          (url.host === HUB && HUB_NOINDEX.has(url.pathname)) ||
          takenBack.has(url.pathname.replace("/fleet/", ""));
        return new Response(
          noindex ? '<meta name="robots" content="noindex">' : "<title>ok</title>",
          { headers: { "content-type": "text/html" } }
        );
      },
      fetch: (async (_endpoint: unknown, init?: { body?: unknown }) => {
        const body = JSON.parse(String(init?.body)) as { host: string; urlList: string[] };
        sends.push({
          at: clock,
          host: body.host,
          paths: body.urlList.map((a) => new URL(a).pathname),
        });
        return new Response("", { status: 200 });
      }) as unknown as typeof fetch,
    });

    const edits: EditScore[] = [];
    const tails: TailScore[] = [];
    const takeBacks: Array<{ tail: string; at: number }> = [];
    const waitingSites = (name: string): string[] => {
      const row = db
        .query("SELECT value FROM meta WHERE key LIKE '%indexnowWaiting'")
        .all() as Array<{ value: string }>;
      const all = row.flatMap(
        (r) => JSON.parse(r.value) as Array<{ tail: string; sites: string[] }>
      );
      return all.find((w) => w.tail === name)?.sites ?? [];
    };
    const ledgerOf = (host: string) => {
      const key = host === UA ? SITES.united.key : SITES.airline.key;
      const row = db
        .query("SELECT value FROM meta WHERE key = ?")
        .get(`ALL:indexnowSent:${key}`) as {
        value: string;
      } | null;
      const ledger = JSON.parse(row?.value ?? "{}") as {
        sent?: Array<[string, number]>;
        tails?: Array<[string, number]>;
      };
      const live = (list?: Array<[string, number]>) =>
        (list ?? []).filter(([, sentAt]) => clock / 1000 - sentAt < DAY_MS / 1000);
      return { sent: live(ledger.sent), tails: live(ledger.tails) };
    };
    /** What the tail's announcement on `host` has to send now: its pages
     * less those sent inside the ten-minute gap. */
    const neededFor = (host: string, name: string, ledger: ReturnType<typeof ledgerOf>) => {
      const pages =
        host === UA
          ? ["/", "/fleet", "/newly-equipped", "/feed.xml", "/fleet/737-900", `/fleet/${name}`]
          : ["/", "/fleet", "/newly-equipped", "/feed.xml"];
      const last = new Map(ledger.sent.map(([a, sentAt]) => [new URL(a).pathname, sentAt]));
      return pages.filter((p) => clock / 1000 - (last.get(p) ?? 0) >= 600).length;
    };
    const pass = async () => {
      for (const t of tails) {
        if (t.needed >= 0) continue;
        const ledger = ledgerOf(t.host);
        t.tailsHeld = ledger.tails.length;
        t.othersHeld = ledger.sent.length - ledger.tails.length;
        t.needed = neededFor(t.host, t.tail, ledger);
      }
      await indexNow.announceNewTails();
      await indexNow.announceFactChanges();
      for (const t of tails) {
        if (t.announcedAt !== null || t.withdrawn) continue;
        const key = t.host === UA ? SITES.united.key : SITES.airline.key;
        if (!waitingSites(t.tail).includes(key)) t.announcedAt = clock;
      }
    };

    let pings = 0;
    const pinged = { asked: 0, askedAddresses: 0, sent: 0, sentAddresses: 0 };
    const queue = [
      ...(opts.events ?? EVENTS),
      ...(opts.moreEvents ?? []),
      ...newPages.map((p): Event => ({ at: p.at, kind: "page", host: p.host, path: p.path })),
    ].sort((a, b) => a.at - b.at);
    // The job's first pass comes a minute after boot and only records the facts.
    for (let tick = REPLAY_START + 60_000; tick <= REPLAY_END; tick += PASS_MS) {
      while (queue.length > 0 && queue[0].at <= tick) {
        const event = queue.shift() as Event;
        clock = event.at;
        if (event.kind === "ping") {
          const n = ++pings;
          const before = sends.length;
          await indexNow.submit(
            "UA",
            event.firstReadOf
              ? ["/", "/fleet", "/newly-equipped", "/feed.xml", `/fleet/${event.firstReadOf}`]
              : Array.from({ length: event.size }, (_, i) => `/replay-ping/${n}-${i}`)
          );
          pinged.asked++;
          pinged.askedAddresses += event.size;
          if (sends.length > before) {
            pinged.sent++;
            pinged.sentAddresses += sends[sends.length - 1].paths.length;
          }
          continue;
        }
        if (event.kind === "takeback") {
          takenBack.add(event.tail);
          db.query("UPDATE starlink_planes SET verified_wifi = 'Viasat' WHERE TailNumber = ?").run(
            event.tail
          );
          db.query(
            "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat' WHERE tail_number = ?"
          ).run(event.tail);
          takeBacks.push({ tail: event.tail, at: event.at });
          for (const t of tails) {
            if (t.tail === event.tail && t.announcedAt === null) t.withdrawn = true;
          }
          // A build before take-backs were queued has no such call.
          if (rule.takeBackAsPing || !("takeBack" in indexNow)) {
            await indexNow.submit("UA", [...SUMMARY_PAGES, `/fleet/${event.tail}`]);
          } else {
            await indexNow.takeBack("UA", event.tail);
          }
        } else if (event.kind === "page") {
          // The list above gains it by the clock; the pass below notices.
        } else if (event.kind === "tail") {
          addPlane(db, event.tail, "Starlink");
          addFleet(db, event.tail, "confirmed", { verifiedWifi: "Starlink" });
          for (const host of [UA, HUB]) {
            tails.push({
              tail: event.tail,
              host,
              noticedAt: event.at,
              announcedAt: null,
              tailsHeld: 0,
              othersHeld: 0,
              needed: -1,
            });
          }
        } else {
          for (const slug of event.slugs) {
            version.set(slug, (version.get(slug) ?? 0) + 1);
            if (!HUB_NOINDEX.has(`/airlines/${slug}`)) {
              edits.push({
                host: HUB,
                path: `/airlines/${slug}`,
                editedAt: event.at,
                sentAt: null,
              });
            }
          }
          edits.push({ host: HUB, path: "/timeline", editedAt: event.at, sentAt: null });
          if (event.timelineUA) {
            timelineUA++;
            edits.push({ host: UA, path: "/timeline", editedAt: event.at, sentAt: null });
          }
          if (event.types) typesOf = { ...typesOf, [event.types]: typesOf[event.types] + 1 };
          if (event.types === "united") {
            for (const page of aircraftPagesFor("UA")) {
              edits.push({
                host: UA,
                path: `/fleet/${page.slug}`,
                editedAt: event.at,
                sentAt: null,
              });
            }
          }
        }
        await pass();
      }
      clock = tick;
      await pass();
    }

    for (const edit of edits) {
      edit.sentAt =
        sends.find(
          (s) => s.host === edit.host && s.at >= edit.editedAt && s.paths.includes(edit.path)
        )?.at ?? null;
    }
    const peak: Record<string, number> = {};
    const sent: Record<string, number> = {};
    for (const s of sends) {
      const inDay = sends
        .filter((o) => o.host === s.host && o.at <= s.at && s.at - o.at < DAY_MS)
        .reduce((n, o) => n + o.paths.length, 0);
      peak[s.host] = Math.max(peak[s.host] ?? 0, inDay);
      if (s.at >= SCORE_FROM && s.at <= LAST_EVENT_READ) {
        sent[s.host] = (sent[s.host] ?? 0) + s.paths.length;
      }
    }
    return {
      rule: rule.name,
      edits: edits.filter((e) => e.editedAt >= (opts.scoreFrom ?? SCORE_FROM)),
      tails,
      peak,
      sent,
      pings: pinged,
      sends,
      pages: newPages.map((p) => ({
        ...p,
        sentAt: sends
          .filter((s) => s.host === p.host && s.at >= p.at && s.paths.includes(p.path))
          .map((s) => s.at),
      })),
      takeBacks: takeBacks.map((b) => ({
        ...b,
        toldAt: Object.fromEntries(
          [`/fleet/${b.tail}`, ...SUMMARY_PAGES].map((path) => [
            path,
            sends.find((s) => s.host === UA && s.at >= b.at && s.paths.includes(path))?.at ?? null,
          ])
        ),
      })),
    };
  } finally {
    db.close();
  }
}

export const hoursLate = (e: EditScore) =>
  e.sentAt === null ? Number.POSITIVE_INFINITY : (e.sentAt - e.editedAt) / 3600_000;

/** Hub pages whose facts a made-up day edits: twelve the hub indexes. */
const MADE_UP_SLUGS =
  "aer-lingus air-france airbaltic copa emirates gulf-air iag iberia jsx klm korean-air lufthansa".split(
    " "
  );

export type MadeUpOrder = "before" | "among" | "after";

export interface MadeUpDay {
  name: string;
  events: Event[];
  newPages: NewPage[];
  /** 00:00Z of the day the tails come. */
  day: number;
}

/**
 * A day that did not happen: `tails` new United tails 40 minutes apart from
 * 06:00Z, each with its first-read ping two minutes before, on both sites.
 * The other news of the day is 16 edited type pages and /timeline on
 * United's site, 12 edited airline pages and /timeline on the hub, four
 * status pings of three addresses an hour apart, and one new fixed page a
 * site. It comes `before` the tails (from 01:00Z), `among` them (from ten
 * minutes after the first) or `after` them (from an hour after the last).
 * The day before is an ordinary one: six pings of three.
 */
export function madeUpDay(tails: number, order: MadeUpOrder): MadeUpDay {
  const day = REPLAY_START + 2 * DAY_MS;
  const MIN = 60_000;
  const firstTail = day + 6 * HOUR_MS;
  const tailAt = (i: number) => firstTail + i * 40 * MIN;
  const others =
    order === "before"
      ? day + HOUR_MS
      : order === "among"
        ? firstTail + 10 * MIN
        : tailAt(tails - 1) + HOUR_MS;
  const events: Event[] = [];
  for (let i = 0; i < 6; i++) {
    events.push({ at: day - DAY_MS + (2 + 4 * i) * HOUR_MS, kind: "ping", size: 3 });
  }
  for (let i = 0; i < tails; i++) {
    const name = `N${70001 + i}`;
    events.push({ at: tailAt(i) - 2 * MIN, kind: "ping", size: 5, firstReadOf: name });
    events.push({ at: tailAt(i), kind: "tail", tail: name });
  }
  events.push({
    at: others,
    kind: "facts",
    slugs: MADE_UP_SLUGS,
    timelineUA: true,
    types: "united",
  });
  for (let i = 0; i < 4; i++) {
    events.push({ at: others + 10 * MIN + i * HOUR_MS, kind: "ping", size: 3 });
  }
  return {
    name: `${tails} new tails, the other news ${order} them`,
    events,
    newPages: [UA, HUB].map((host) => ({ at: others + 5 * MIN, host, path: "/made-up-page" })),
    day,
  };
}

/**
 * A day built to the two gaps the look at #442 found. At 01:00Z all 16 type
 * pages and /timeline of United's site are edited (ten go, the share), and
 * five minutes later each site's sitemap gains a page. From 06:00Z `tails`
 * new tails come 40 minutes apart, with no first-read ping, so each
 * announcement is its whole six addresses on United's site. With
 * `takeBackAfterMin` the first tail's count is taken back that long after it
 * was made.
 */
export function gapDay(tails: number, takeBackAfterMin?: number): MadeUpDay {
  const day = REPLAY_START + 2 * DAY_MS;
  const MIN = 60_000;
  const tailAt = (i: number) => day + 6 * HOUR_MS + i * 40 * MIN;
  const events: Event[] = [
    { at: day + HOUR_MS, kind: "facts", slugs: MADE_UP_SLUGS, timelineUA: true, types: "united" },
  ];
  for (let i = 0; i < tails; i++)
    events.push({ at: tailAt(i), kind: "tail", tail: `N${70001 + i}` });
  if (takeBackAfterMin !== undefined) {
    events.push({ at: tailAt(0) + takeBackAfterMin * MIN, kind: "takeback", tail: "N70001" });
  }
  return {
    name: `a new page, then ${tails} new tails${takeBackAfterMin === undefined ? "" : `, the first taken back after ${takeBackAfterMin} min`}`,
    events,
    newPages: [UA, HUB].map((host) => ({
      at: day + HOUR_MS + 5 * MIN,
      host,
      path: "/made-up-page",
    })),
    day,
  };
}

/**
 * A day with one piece of news: a tail is counted at 06:00Z (its first-read
 * ping two minutes before) and the count is taken back `takeBackAfterMin`
 * later. No other tail comes, so only the take-back itself can tell the
 * engine that the home page and /fleet changed back.
 */
export function loneTakeBack(takeBackAfterMin: number): MadeUpDay {
  const day = REPLAY_START + 2 * DAY_MS;
  const counted = day + 6 * HOUR_MS;
  return {
    name: `one new tail, taken back after ${takeBackAfterMin} min, nothing else`,
    events: [
      { at: counted - 2 * 60_000, kind: "ping", size: 5, firstReadOf: "N70001" },
      { at: counted, kind: "tail", tail: "N70001" },
      { at: counted + takeBackAfterMin * 60_000, kind: "takeback", tail: "N70001" },
    ],
    newPages: [],
    day,
  };
}

export const replayMadeUp = (day: MadeUpDay, rule?: ReplayRule, create?: typeof createIndexNow) =>
  replay(rule, {
    fixedPages: true,
    events: day.events,
    newPages: day.newPages,
    scoreFrom: day.day,
    create,
  });

const stamp = (ms: number | null) =>
  ms === null ? "never" : new Date(ms).toISOString().slice(5, 16);

const tailLine = (t: TailScore) => {
  const why = waitOf(t);
  const waited =
    t.announcedAt === null ? "never" : `${((t.announcedAt - t.noticedAt) / HOUR_MS).toFixed(1)} h`;
  return `  tail ${t.tail} on ${t.host}: noticed ${stamp(t.noticedAt)}, announced ${stamp(t.announcedAt)}${
    why === "at once"
      ? ""
      : ` (waited ${waited}, ${why}: needed ${t.needed}, tails held ${t.tailsHeld}, others ${t.othersHeld})`
  }`;
};

export function summary(result: ReplayResult): string {
  const late = result.edits.filter((e) => hoursLate(e) > 24);
  const worst = Math.max(0, ...result.edits.map(hoursLate));
  const waits = result.tails.map(waitOf);
  const count = (why: ReturnType<typeof waitOf>) => waits.filter((w) => w === why).length;
  const lines = [
    `## ${result.rule}`,
    `tail announcements: ${result.tails.length}; at their first pass: ${count("at once")}; waited behind others: ${count("behind others")}; waited on a day full of tail news: ${count("day full of tail news")}`,
    ...result.tails.map(tailLine),
    `edits scored: ${result.edits.length}; later than 24 h: ${late.length}; longest wait: ${worst.toFixed(1)} h`,
    ...late.map(
      (e) =>
        `  late: ${e.host} ${e.path} edited ${stamp(e.editedAt)} sent ${stamp(e.sentAt)} (${hoursLate(e).toFixed(1)} h)`
    ),
    `status pings: ${result.pings.sent} of ${result.pings.asked} sent, ${result.pings.sentAddresses} of ${result.pings.askedAddresses} addresses`,
    `most in any 24 h: ${Object.entries(result.peak)
      .map(([h, n]) => `${h} ${n}`)
      .join(", ")}`,
    ...result.pages.map(
      (p) =>
        `  new page ${p.host} ${p.path}: listed ${stamp(p.at)}, sent ${p.sentAt.map(stamp).join(" and ") || "never"}`
    ),
    ...result.takeBacks.map(
      (b) =>
        `  count of ${b.tail} taken back ${stamp(b.at)}: ${Object.entries(b.toldAt)
          .map(([path, told]) => `${path} ${stamp(told)}`)
          .join(", ")}`
    ),
  ];
  return lines.join("\n");
}

if (import.meta.main) {
  const rules = [MAIN_RULE, BEFORE_GAPS, { name: CHOSEN_NAME }, ...WEIGHED];
  const printSends = (result: ReplayResult) => {
    if (!process.argv.includes("--sends")) return;
    for (const s of result.sends) {
      console.log(`  ${stamp(s.at)} ${s.host} ${s.paths.length}: ${s.paths.join(" ")}`);
    }
  };
  console.log("# The real days, 27 Nov to 1 Dec 2026\n");
  for (const rule of rules) {
    const result = await replay(rule);
    console.log(`${summary(result)}\n`);
    printSends(result);
  }
  if (process.argv.includes("--pages")) {
    const plain = await replay();
    const listed = await replay(
      { name: "this change, sitemap lists read, no new page" },
      { fixedPages: true }
    );
    const same = JSON.stringify(listed.sends) === JSON.stringify(plain.sends);
    console.log(
      `${listed.rule}: ${listed.sends.length} sends, ${same ? "every one the same as without the lists" : "NOT the same as without the lists"}\n`
    );
    const real = await replay(
      { name: "this change, with the three new pages of 30 Nov" },
      { fixedPages: true, newPages: REAL_NEW_PAGES }
    );
    console.log(`${summary(real)}\n`);
  }
  if (process.argv.includes("--gaps")) {
    for (const day of [gapDay(5), gapDay(5, 90), gapDay(8), gapDay(8, 200), loneTakeBack(90)]) {
      console.log(`# Made up: ${day.name}\n`);
      for (const rule of [
        BEFORE_GAPS,
        TAKE_BACK_ANYWHERE,
        TAKE_BACK_HOME_DAILY,
        { name: CHOSEN_NAME },
      ]) {
        const result = await replayMadeUp(day, rule);
        console.log(`${summary(result)}\n`);
        printSends(result);
      }
    }
  }
  if (process.argv.includes("--made-up")) {
    for (const order of ["before", "among", "after"] as const) {
      for (const tails of [5, 6, 7, 8]) {
        const day = madeUpDay(tails, order);
        console.log(`# Made up: ${day.name}\n`);
        for (const rule of rules) {
          const result = await replayMadeUp(day, rule);
          console.log(`${summary(result)}\n`);
          printSends(result);
        }
      }
    }
  }
}
