/**
 * A replay of what the IndexNow sender was asked to carry from 29 Nov 2026
 * 00:00Z to 1 Dec 2026 08:30Z, through the sender's own code with a stand-in
 * engine and a stand-in page server. Nothing is fetched and nothing is sent.
 *
 * The events are the sender's own log lines for those hours (Datadog, read
 * 1 Dec 2026): every "new UA tail(s)" line, every "rollout facts changed"
 * line with the pages it named, and every status ping on United's site at
 * the size it was logged. 29 Nov only fills the ledgers; the score starts at
 * 30 Nov 00:00Z. After the last event the clock runs on with no news, so
 * what still waits is seen going out.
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
 * `bun tests/indexnow-replay.ts` prints the table for main's rule and each
 * rule that was weighed.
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
  createIndexNow,
  ensureIndexNowKey,
} from "../src/scripts/indexnow";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const DAY_MS = 24 * 3600_000;
const PASS_MS = 5 * 60_000;

const at = (stamp: string) => Date.parse(`2026-${stamp}Z`);
export const REPLAY_START = at("11-29T00:00:00");
export const SCORE_FROM = at("11-30T00:00:00");
export const LAST_EVENT_READ = at("12-01T08:30:00");
const REPLAY_END = at("12-03T12:00:00");

type Event =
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
  | { at: number; kind: "ping"; size: number; firstReadOf?: string };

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
];

const HUB_NOINDEX = new Set(["/airlines/united", "/airlines/alaska"]);

export interface ReplayRule {
  name: string;
  /** Absent: the sender's own rule. */
  factRoom?: (ask: FactRoomAsk) => number;
}

/** Main's rule before this change: an edit goes only while the site's whole
 * count is under 20, a new page while it is under 32. */
export const MAIN_RULE: ReplayRule = {
  name: "main: an edit only while the site's count is under 20",
  factRoom: ({ sent, fresh }) =>
    DAILY_URL_CAP - (fresh ? NEW_PAGE_TAIL_RESERVE : FACT_TAIL_RESERVE) - sent,
};

const NEW_PAGE_SHARE = DAILY_URL_CAP - NEW_PAGE_TAIL_RESERVE;
const EDIT_SHARE = DAILY_URL_CAP - FACT_TAIL_RESERVE;
const HOUR_SEC = 3600;

/** The other rules that were weighed, and why each lost (the test holds the
 * outcomes): the first two send more edits and each makes a tail wait longer
 * than main does; the third spares the tails and leaves hub pages late; the
 * last two are this change with more room always left for tails, where four
 * hub pages miss the day by up to an hour, and with none, which does no
 * better on these days and keeps nothing for a sixth tail. */
export const WEIGHED: ReplayRule[] = [
  {
    name: "edits like new pages: while the site's count is under 32",
    factRoom: ({ sent }) => NEW_PAGE_SHARE - sent,
  },
  {
    name: "an edit that waited 6 h goes while the count is under 32",
    factRoom: ({ sent, fresh, waitedSec }) =>
      (fresh || waitedSec >= 6 * HOUR_SEC ? NEW_PAGE_SHARE : EDIT_SHARE) - sent,
  },
  {
    name: "an edit that waited 12 h goes while the count is under 32",
    factRoom: ({ sent, fresh, waitedSec }) =>
      (fresh || waitedSec >= 12 * HOUR_SEC ? NEW_PAGE_SHARE : EDIT_SHARE) - sent,
  },
  {
    name: "this change, but 8 always left for tails",
    factRoom: ({ sent, tailSent, fresh }) =>
      (fresh ? NEW_PAGE_SHARE : Math.min(NEW_PAGE_SHARE, EDIT_SHARE + tailSent)) - sent,
  },
  {
    name: "this change, but nothing always left for tails",
    factRoom: ({ sent, tailSent, fresh }) =>
      (fresh ? NEW_PAGE_SHARE : Math.min(DAILY_URL_CAP, EDIT_SHARE + tailSent)) - sent,
  },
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
}

export interface ReplayResult {
  rule: string;
  edits: EditScore[];
  tails: TailScore[];
  /** Per host: the most addresses sent in any 24 hours. */
  peak: Record<string, number>;
  /** Per host: addresses sent from SCORE_FROM to LAST_EVENT_READ. */
  sent: Record<string, number>;
  sends: Array<{ at: number; host: string; paths: string[] }>;
  /** The new fixed pages, with each send that named them. */
  pages: PageScore[];
}

export async function replay(
  rule: ReplayRule = { name: "this change" },
  opts: ReplayOptions = {}
): Promise<ReplayResult> {
  const newPages = opts.fixedPages ? (opts.newPages ?? []) : [];
  const db = makeFreshDb();
  let clock = REPLAY_START;
  const sends: ReplayResult["sends"] = [];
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
    const indexNow = createIndexNow({
      db,
      key: ensureIndexNowKey(db, {}) as string,
      now: () => clock,
      factRoom: rule.factRoom,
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
        const noindex = url.host === HUB && HUB_NOINDEX.has(url.pathname);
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
    const waitingSites = (name: string): string[] => {
      const row = db
        .query("SELECT value FROM meta WHERE key LIKE '%indexnowWaiting'")
        .all() as Array<{ value: string }>;
      const all = row.flatMap(
        (r) => JSON.parse(r.value) as Array<{ tail: string; sites: string[] }>
      );
      return all.find((w) => w.tail === name)?.sites ?? [];
    };
    const pass = async () => {
      await indexNow.announceNewTails();
      await indexNow.announceFactChanges();
      for (const t of tails) {
        if (t.announcedAt !== null) continue;
        const key = t.host === UA ? SITES.united.key : SITES.airline.key;
        if (!waitingSites(t.tail).includes(key)) t.announcedAt = clock;
      }
    };

    let pings = 0;
    const queue = [
      ...EVENTS,
      ...newPages.map((p): Event => ({ at: p.at, kind: "page", host: p.host, path: p.path })),
    ].sort((a, b) => a.at - b.at);
    // The job's first pass comes a minute after boot and only records the facts.
    for (let tick = REPLAY_START + 60_000; tick <= REPLAY_END; tick += PASS_MS) {
      while (queue.length > 0 && queue[0].at <= tick) {
        const event = queue.shift() as Event;
        clock = event.at;
        if (event.kind === "ping") {
          const n = ++pings;
          await indexNow.submit(
            "UA",
            event.firstReadOf
              ? ["/", "/fleet", "/newly-equipped", "/feed.xml", `/fleet/${event.firstReadOf}`]
              : Array.from({ length: event.size }, (_, i) => `/replay-ping/${n}-${i}`)
          );
          continue;
        }
        if (event.kind === "page") {
          // The list above gains it by the clock; the pass below notices.
        } else if (event.kind === "tail") {
          addPlane(db, event.tail, "Starlink");
          addFleet(db, event.tail, "confirmed", { verifiedWifi: "Starlink" });
          for (const host of [UA, HUB]) {
            tails.push({ tail: event.tail, host, noticedAt: event.at, announcedAt: null });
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
      edits: edits.filter((e) => e.editedAt >= SCORE_FROM),
      tails: tails.filter((t) => t.noticedAt >= SCORE_FROM),
      peak,
      sent,
      sends,
      pages: newPages.map((p) => ({
        ...p,
        sentAt: sends
          .filter((s) => s.host === p.host && s.at >= p.at && s.paths.includes(p.path))
          .map((s) => s.at),
      })),
    };
  } finally {
    db.close();
  }
}

export const hoursLate = (e: EditScore) =>
  e.sentAt === null ? Number.POSITIVE_INFINITY : (e.sentAt - e.editedAt) / 3600_000;

const stamp = (ms: number | null) =>
  ms === null ? "never" : new Date(ms).toISOString().slice(5, 16);

export function summary(result: ReplayResult): string {
  const late = result.edits.filter((e) => hoursLate(e) > 24);
  const worst = Math.max(...result.edits.map(hoursLate));
  const lines = [
    `## ${result.rule}`,
    `edits scored: ${result.edits.length}; later than 24 h: ${late.length}; longest wait: ${worst.toFixed(1)} h`,
    ...late.map(
      (e) =>
        `  late: ${e.host} ${e.path} edited ${stamp(e.editedAt)} sent ${stamp(e.sentAt)} (${hoursLate(e).toFixed(1)} h)`
    ),
    ...result.tails.map(
      (t) =>
        `  tail ${t.tail} on ${t.host}: noticed ${stamp(t.noticedAt)}, announced ${stamp(t.announcedAt)}`
    ),
    `most in any 24 h: ${Object.entries(result.peak)
      .map(([h, n]) => `${h} ${n}`)
      .join(", ")}`,
    `sent 30 Nov 00:00 to 1 Dec 08:30: ${Object.entries(result.sent)
      .map(([h, n]) => `${h} ${n}`)
      .join(", ")}`,
    ...result.pages.map(
      (p) =>
        `  new page ${p.host} ${p.path}: listed ${stamp(p.at)}, sent ${p.sentAt.map(stamp).join(" and ") || "never"}`
    ),
  ];
  return lines.join("\n");
}

if (import.meta.main) {
  const chosen = `this change: an edit leaves tails ${FACT_TAIL_RESERVE} less what tails used, never under ${EDIT_TAIL_FLOOR}`;
  for (const rule of [MAIN_RULE, { name: chosen }, ...WEIGHED]) {
    const result = await replay(rule);
    console.log(`${summary(result)}\n`);
    if (process.argv.includes("--sends")) {
      for (const s of result.sends.filter((x) => x.at >= SCORE_FROM)) {
        console.log(`  ${stamp(s.at)} ${s.host} ${s.paths.length}: ${s.paths.join(" ")}`);
      }
    }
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
}
