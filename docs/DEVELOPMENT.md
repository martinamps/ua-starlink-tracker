# Development

## Setup

```bash
bun install
cp plane-data.sqlite.example plane-data.sqlite
bun run dev    # Development server with hot reload
```

The example database is a small sampled subset (≈50 aircraft) so the app boots and renders. Background jobs will populate it further over time, or point `DB_PATH` at your own snapshot.

## Environment Variables

Every variable the code reads is listed, one line each with its default, in
[`.env.example`](../.env.example) — none is required for local dev. The ones you
will reach for: `DB_PATH` (point at a snapshot), `DISABLE_JOBS=1` (serve only, no
upstream scraping), `DEV_SITE` / `DEV_TENANT` (which tenant localhost serves).

## Data Sources

| Source | Purpose | Rate Limit |
|--------|---------|------------|
| **Google Sheets** | Starlink installation reports, confirmed or contradicted by the United.com check | Hourly scrape |
| **FlightRadar24 API** | Flight schedules (free, no auth) | 2s between requests |
| **United.com** | Verification via Playwright scraping | 60s between checks |
| **FlightAware AeroAPI** | Fallback for flight data (paid) | 1s between requests |

## Scripts

### Development
```bash
bun run dev              # Dev server with hot reload (recompiles CSS on source change)
bun run start            # Production server
bun run build:css        # Compile Tailwind → static/tailwind.css
bun run lint             # Check code with Biome
bun run typecheck        # Check types with TypeScript (src/, scripts/, server.ts, scrape.ts; not tests/)
bun run format           # Auto-format
bun run knip             # Unused files and exports (entries in knip.json)
```

### Tests
```bash
bun run test:setup       # Snapshot plane-data.sqlite → .test-snapshot.sqlite (readonly)
bun run test             # Everything under tests/
```

`test:setup` shells out to the `sqlite3` command-line tool, which Bun does not
provide: install it first (`apt-get install sqlite3`, `brew install sqlite`).
Without it the script stops before the snapshot is ready and every test that
opens the snapshot fails.

Shared fixtures live in `tests/helpers.ts`: `openSnapshot()` / `makeSyntheticDb()`,
`req` / `jsonOf` for app dispatch, and `postMcp` / `mcpTool` / `mcpDirect` /
`toolText` for MCP JSON-RPC. Tests read structure from runtime data
(`createApp(db).routes`, `app.routeTags`, registry objects), not by parsing source.

Contract goldens pin the public wire formats byte-for-byte:
`tests/golden/api-contracts.json` (check-flight, check-any-flight, MCP
`check_flight`, .ics feeds; hermetic synthetic DB) and
`tests/golden/mcp-tools-list.json`. Regenerate only for an intentional contract
change: `bun run capture-golden` rewrites and formats both, then review the
diff. JSON bodies are stored parsed and .ics bodies as lines; each must
re-encode to the live bytes.

### Styling

Tailwind utilities are compiled from `src/styles/tailwind.css` by `bun run build:css`
into `static/tailwind.css` — a build artifact, gitignored, produced by the Docker
build (and by `dev`, `start`, `pretest`, `preview-hosts`). The server fingerprints
it and serves it from `/static/tailwind.<hash>.css`; in production it refuses to
boot if the file is missing, since an unstyled render fails no test.

The practical consequence: a class only works if Tailwind's scanner can see it in
`index.html` or under `src/`. Classes assembled at runtime (`` `text-${color}-500` ``)
compile to nothing. `tests/stylesheet.test.ts` fails on any rendered class the
scanner can't find, and separately asserts the served CSS actually contains rules
for the utilities the pages render — a build that compiles to a valid but
empty-of-utilities stylesheet leaves every page unstyled and would otherwise pass
every other check.

In `dev`, the recompile is **not** sequenced ahead of the server reload: `bun --watch`
restarts the server on the same save that schedules the compile, so the server
regularly comes up on the previous build. It absorbs that itself — outside
production it re-reads `static/tailwind.css` whenever the file changes, so the
compile is picked up on the next request instead of the next save.

### Data & Debugging
```bash
bun run scrape           # Fetch fleet data from Google Sheets
bun run db-status        # Database overview
bun run db-status --full # Detailed per-plane status (alias: -f)
bun run update-flights   # Bulk update flight data for all planes
bun run copy-database    # Make a private copy now (see Deployment)
```

### Verification
```bash
# Check a single flight on United.com
bun run check-starlink <flight> <date> <origin> <dest>
bun run check-starlink 4680 2026-01-01 AUS DEN

# Batch verify planes against United.com
bun run verify-starlink           # Verify up to 5 planes (default)
bun run verify-starlink 20        # Verify up to 20 planes
bun run verify-starlink --force   # Ignore rate limits, re-verify all
bun run verify-starlink --tail=N12345  # Verify specific aircraft
```

### Fleet Discovery
```bash
bun run discover                  # Background mode (90s intervals)
bun run discover --discovery      # Fast mode (30s intervals)
bun run discover --batch=10       # Run single batch for N planes
bun run discover --tail=N12345    # Verify specific tail, add if Starlink
bun run discover --stats          # Show discovery statistics only
```

### Fleet Sync
```bash
bun run sync-fleet                # Full sync (FR24 + spreadsheet)
bun run sync-fleet fr24           # Only sync from FlightRadar24
bun run sync-fleet spreadsheet    # Only sync from spreadsheet
bun run scrape-fr24               # Scrape FR24 fleet to JSON file
```

### Air France (community fleet guide)
Air France is hub-only (no tenant site). Per-tail status is the last imported
copy of the community "Complete Guide to the Air France Fleet", stored as
`starlink_planes.sheet_gid = 'flyertalk_af'` plus `fleet_guide_tails` at the
**community** evidence tier: `verified_wifi` stays NULL, answers say "likely",
never "verified", and nothing is ever written negative. There is no live import
any more (and no official per-tail source), so the data is frozen:
`AF:lastUpdated` and `AF:communitySourceUpdatedAt` hold the guide's own date,
and answers cite it.

**No automated official source exists.** corporate.airfrance.com,
airfranceklm.com and airfrance.com all refuse automated clients (bot
challenge / 403), the Air France-KLM developer API needs a key, and FR24,
the FAA/DGAC registries and planespotters carry no Wi-Fi field. Air France has
published a fleet-wide target (whole fleet by end-2026) but no per-type
completion statement, so no AF type can be settled by rule yet. The automated
parts are the FR24 roster and flight assignments, plus the aging policy below.
When Air France states that a type is complete, add a `typeDeterministicWifi`
rule for that type with the dated source, as QR does.

**Aging policy** (`GUIDE_MARK_TTL_DAYS` = 45, `isGuideStale` in `registry.ts`):

- A Starlink mark never expires. Retrofits aren't removed, so a tail listed
  ★ on the guide's date still has it; downgrading it would make answers worse.
- Every other mark — "legacy Wi-Fi", "no Wi-Fi", "not started on this type" —
  describes a rollout in motion (~15 installs a month in 2026). Past the TTL,
  answers stop stating it as the aircraft's status: they say the guide is old
  and quote the airline's dated fleet target (`communitySource.fleetTarget`).
  Type counts stay, labelled "at least". The wire carries `guide_updated` and
  `guide_stale`.
- `community_guide.age_seconds` and `community_guide.tails` (see
  OBSERVABILITY.md) show the age and how many tails each state covers.

QR and AS no longer take community tails either. QR is fully settled by its
type rule plus the Qatar schedule ingester; AS mainline tails keep their stored
confirmations, and the Alaska verifier plus the airline's own per-type figures
cover the rest.

### Alaska (official per-type tracker)
Alaska publishes no per-tail wifi: the alaskaair.com flight-status payload has
no wifi field, and its fleet and wifi pages carry no per-aircraft data. What it
does publish is a per-type table on its newsroom tracker
(`news.alaskaair.com/alaska-airlines-wifi-connectivity/`, refreshed monthly,
plain HTML, robots-allowed). `src/scripts/alaska-tracker.ts` reads it once a
day (`bun src/scripts/alaska-tracker.ts` runs it once by hand):

- Each Alaska type becomes an `AS` row in `fleet_progress` (connected =
  `starlink_complete`, connected + pending = `total`, chart date in
  `sheet_updated` as YYYY-MM-DD). Hawaiian's A321neo/A330 rows are skipped.
- `/fleet` shows them as "Install progress, per Alaska"; type pages take the
  count as the official figure (`newestOfficial`: the later of the tracker and
  any dated fact in `rollout-facts.ts`, the tracker on a tie).
- A type marked "Update complete" settles every roster tail of that type as a
  type-rule listing, unless our roster holds more of it than Alaska counts.
- The registry's standing type rule (every E175, and Hawaiian's A321neos and
  A330s) is held to the same figure: while the roster holds more of a type
  than the chart's connected count, the hourly reconcile and the verifier name
  no further tail of it, and those tails wait unconfirmed
  (`typeRuleCounts`, gauge `starlink.fleet_progress.type_rule_over_chart`).
  With no chart readable today the rule counts as before and logs why.

The tracker's percentage covers Alaska's E175s, 737s and 787s plus Hawaiian's
A321neo and A330s (stored under the `partner` segment). The Alaska site's
headline uses the same scope: registry `programmePartners` →
`tenantProgrammeRoster` / `programmeHeadline` (title, H1, JSON-LD, hero, FAQ,
"Cite this" and /fleet). Per-airline counts (`programmeRoster`, meta, the APIs,
MCP, hub cards) stay single-operator, so no Hawaiian tail is summed twice.

Still manual: the counts never say *which* tails are connected, so a
partly-done type (the 737-8 MAX today) gains named tails only from stored
confirmations. `starlink.fleet_progress.unattributed` measures that gap. A
failed fetch or a changed table writes nothing and logs a warning; the
`fleet_progress` freshness gauge for `AS` then ages.

Per-type counts (`fleet_guide_tails` +
`getTypeProgress`) key on the registry's `programTypes`, so the 777-200ER and
777-300ER are separate rows; A318/A319/A330 (`programExclusions`) and freighters
are outside every denominator.

## Architecture

### Background Jobs

`server.ts` opens one database handle (`openDatabase()`, then `migrate()` once)
and passes it to `createApp(db)` and to every job; jobs never open or migrate
their own. One-shot CLI scripts call `initializeDatabase()` (open + migrate).
`DISABLE_JOBS=1` starts none of them. The full job table is in
[CLAUDE.md](../CLAUDE.md#architecture); the core loop:

| Job | Interval | Purpose |
|-----|----------|---------|
| Spreadsheet scrape | 1 hour | Update Starlink plane list from Google Sheets |
| Flight updater | 22.5 sec | Keep flight data fresh (smart caching: 1-8hr based on proximity) |
| Starlink verifier | 60 sec | Verify planes against United.com (48-96hr per plane) |
| Fleet discovery | 90 sec | Find new Starlink planes across entire fleet |
| Fleet sync | 24 hours | Sync full fleet from FlightRadar24 |
| Day-ahead answers | 10 min | Keep the yes that stands 24 hours before each United departure (own database only) |
| Answer record | 24 hours | Count each date's kept answers against the plane that flew: a log line and gauges, nothing public |

### Database Tables

41 tables, all created by `setupTables` in `src/database/database.ts` (CLAUDE.md
lists them by area). The ones most code touches:

| Table | Purpose |
|-------|---------|
| `starlink_planes` | Aircraft with Starlink (from spreadsheet + discovery) |
| `united_fleet` | Full fleet per airline for discovery tracking |
| `upcoming_flights` | Cached flight schedules |
| `starlink_verification_log` | Audit trail of all verification attempts |
| `departure_log` / `flight_assignment_log` | Past departures and tail assignments |
| `flown_assignments` | Assignment rows over a week old, kept a year for past-dated calendar feeds and, for four weeks after United moves its numbers, their odds |
| `day_ahead_answers` | The yes that stood a day before each United departure and what then flew, kept 90 days; read by the answer record alone |
| `flight_routes` | Accumulated flight-number → route pairs |
| `meta` | Key-value store for stats (keys namespaced `AIRLINE:key`) |
| `fleet_guide_tails` | Per-tail marks from a community fleet guide (AF) |

"Equipped" is defined once in `src/database/sql/equipped.ts` (the `equippedSql`
predicate and its JS twin), and fleet denominators come from `programmeRoster()`
in `src/database/roster.ts`. Count queries use those rather than re-deriving.

### Key Files

```
server.ts                           # Boot: one DB handle, Bun.serve, job orchestration
src/server/app.ts                   # createApp(db): route table, pages, APIs
src/server/respond.ts               # json/text/xml response helpers, CACHE headers
src/api/check-flight-core.ts        # Flight verdicts (verdictSummary) shared by REST + MCP
src/api/mcp-server.ts               # MCP tools
src/api/flightradar24-api.ts        # FR24 flight data (primary)
src/api/flightaware-api.ts          # FlightAware fallback
src/api/flight-updater.ts           # Smart flight data caching
src/database/database.ts            # SQLite operations, schema (setupTables)
src/database/sql/                   # equipped predicate, shared fragments, time windows
src/scripts/starlink-verifier.ts    # Background verification
src/scripts/fleet-discovery.ts      # New plane discovery
src/scripts/united-starlink-checker.ts  # Playwright scraper
src/utils/checking-browser.ts       # The one browser launcher: which user it runs as, what environment it gets
src/utils/utils.ts                  # Google Sheets scraping
src/components/layout.tsx           # PageShell + UI primitives (Panel, Eyebrow, StatValue, ButtonLink…)
src/components/ui/                  # tone palette, Meter, number/date format
src/components/home/, page.tsx      # Homepage
src/client/entries/                 # Browser bundles, built at boot and served content-hashed
```

## API

### Check Flight Starlink Status

Used by the Chrome extension.

```
GET /api/check-flight?flight_number=UA123&date=2025-06-07
```

```json
{
  "hasStarlink": true,
  "flights": [{
    "tail_number": "N127SY",
    "aircraft_type": "737-900",
    "flight_number": "UA123",
    "departure_airport": "ORD",
    "arrival_airport": "LAX"
  }]
}
```

### Get All Starlink Aircraft

```
GET /api/data
```

Returns all Starlink aircraft with upcoming flights.

## Deployment

```bash
docker build -t ua-starlink-tracker .
docker run -p 3000:3000 -v /path/to/data:/srv/ua-starlink-tracker ua-starlink-tracker
```

The first start on an empty data folder needs `-e NEW_DATABASE=1`; take it away
after that. Without it, a production server that finds no database logs an
error and exits, so that a data folder that isn't attached is never taken for a
new, empty site.

### The daily database copy

Every Wi-Fi check, which plane flew which flight and each first flight are
history that no source gives twice. Once a day the server starts
`src/scripts/copy-database.ts` as a process of its own (by hand,
`bun run copy-database`), first 30 minutes after a start. It keeps private
copies in `DB_COPY_DIR`, a folder that only the server's user can open and that
no route serves. An empty `DB_COPY_DIR=` turns the job off.

The script only reads the live database, with SQLite's `VACUUM INTO` while the
site runs. From the copy it takes out visitors' network codes and browser
fingerprints, the flight, plane and date that an on-flight report names, the
flight-notice subscriptions and keys, the flight numbers held for speed checks,
and speed checks that could turn a year old before the copy goes (`TAKE_OUT` in
the script). A new table that can say anything about a visitor belongs there
too; `tests/copy-database.test.ts` fails until a new table has been looked at.
It also empties `adsb_observations`, the raw aircraft sightings, which nothing
reads after half an hour. Then it checks the copy, packs it, reads it back to
compare, and only then gives it its name:
`plane-data-<time>-<n>-checks-<n>-flights.sqlite.gz`.

- **Room:** it uses up to three times the database's size in the temp folder,
  and doesn't start with less than five times free there or in `DB_COPY_DIR`.
- **One at a time:** a second run beside the first stops at once.
- **Cut off:** the server ends a run after ten minutes. What a cut run left goes
  at the next run or the next start of the server.
- **When a copy goes:** once it is over seven days old and seven newer ones are
  there, each with at least three quarters of its checks and flown flights. So
  while runs fail, or the database has lost history, the older copies stay. At
  180 days a copy goes in any case, before a speed check in it turns a year old.

A run fails, after its copy is stored, when an older copy holds far more checks
or flown flights. If that history was meant to go, delete the older copies by
hand. A failed run says why in the log, and the next one comes a day later. A
copy that stops coming raises the notice and the gauges under
[Source health](OBSERVABILITY.md#source-health) (`source:database_copy`).

To put a copy back:

1. In the data folder, unpack the newest good one:
   `gunzip -c copies/plane-data-<…>.sqlite.gz > restored.sqlite`. It says so if
   the file is damaged.
2. Stop the server. Move `plane-data.sqlite` and its `-wal` and `-shm` files out
   of the folder: a copy beside an old `-wal` file can't be read.
3. Rename `restored.sqlite` to `plane-data.sqlite` and start the server.
4. Once the site looks right, and within a day, delete the files you moved out:
   they still hold what the site promises visitors to erase.

### The browser's own user

The image runs the server as root. The browser that reads other sites' pages
(United's flight status, the flight-tracking pages) does not: where the process
is root and the image's `browser` user exists, every launch goes through
`scripts/browser-as-user.sh`, which becomes that user before it starts the
browser, and the United check's helper process is started the same way. Both
get a short list of environment names instead of the server's whole
environment. On a laptop or in CI nothing switches user; the short environment
still applies. All of it lives in `src/utils/checking-browser.ts`, the only
file under `src/` that launches a browser.

At boot the server tries the switch (it starts no browser for this), then
logs `Checking browser: dropped to user browser …` or, where there is no such
user, `Checking browser: runs as the server's own user (reason)`. Every five
minutes it sends `starlink.checking_browser.dropped` (docs/OBSERVABILITY.md).
Where the `browser` user exists and the switch fails, nothing falls back to
root: the check runs a second time (after clearing what that user left in the
temp folders, if it could not make one there), and if that fails too every
launch and every United check is refused, with an error log line
`Checking browser: refused (reason)` and `state:refused` on the gauge. United
checks, fleet discovery and the flight-tracking reads then wait; the plan is
worked out again on the first use ten minutes later. A browser or helper found
running under another user is stopped, and nothing more starts until a
restart.

The data folder mounted at `/srv/ua-starlink-tracker` should not be writable
by other users. At boot the server clears that write bit on the database, its
`-wal` and `-shm` files, their folder, the log folder and the asset archive if
it finds it set; it leaves read bits alone. `logs/raw`, where the United check
saves a page it could not read, is handed to the `browser` user. The tests
that need root and the `browser` user skip in CI; run them in the built image:

```bash
docker run --rm --network none -v "$PWD/tests:/app/tests:ro" ua-starlink-tracker \
  bun test tests/checking-browser.test.ts
```

## Chrome Extension Compatibility

Two endpoints power the [Chrome extension](https://chromewebstore.google.com/detail/google-flights-starlink-i/jjfljoifenkfdbldliakmmjhdkbhehoi). Installed copies update on Google's schedule, not ours, so both shapes are backwards-compatible-only — add keys, never rename or drop them.

`/api/check-flight` (per-airline hosts) — United lookups:

- Accept `flight_number` and `date` query parameters
- Optionally accept `origin` / `destination` (IATA; K/P ICAO accepted) to scope the answer to one leg — also on `/api/check-any-flight` and MCP `check_flight`. The response then gains `leg: { origin, destination, match, reason?, otherLegs, not_seen_since?, flies_now? }` (the last two beside odds that are not for the asked route, as the number was last seen on it that day and flies others now); bad input answers unscoped with `match: "unscoped"`, never an error
- Return `hasStarlink` (boolean) and `flights` (array)
- Include CORS headers for Google Flights domains

`/api/check-any-flight` (hub host only) — Hawaiian/Alaska and any future carrier. The extension (`chrome-extension/lib.js`, `normalizeClaim`) reads exactly these top-level keys:

- `hasStarlink` — `true` / `false` / `null`. `false` means a *verified* negative; `null` means "no assignment yet", never "no".
- `confidence` — `"verified"` separates the verified rung from the installed rung on a `true`; predictor grades `"high" | "medium" | "low"`; `"type"` marks a registry-derived answer.
- `probability` — 0–1, top-level (NOT nested under `prediction`). Present on prediction and no_model penetration answers; absence keeps type-split answers off the badge.
- `airline` — display name for badge tooltips.
- `error` — settled answer body (untracked carrier / bad input), not an outage.
- `flights` — array; present on every branch.

Beside an untracked-carrier `error`, the hub adds `airline_info` when `src/airlines/rollout-facts.ts` holds a current fact for that airline (`untrackedAirlineInfo`, `src/airlines/untracked-airline.ts`): where the airline stands (`status`, `status_label`, `flying`), the `lead` that opens the answer, the newest fact that isn't superseded (`fact`), its date (`dated`, with `as_of`, or `checked` for an undated page), its `source`, a `caveat` saying why this is no answer for the flight, the airline's hub `page`, the airline's own `how_to_check` where one is on file, and the whole as one `summary`. For an airline flying Starlink the `lead` is "What we know about X: " followed by the entry's `summary` from rollout-facts.ts, so that summary may hold no colon and may say no more than the entry's dated facts. An airline with a "no Starlink" entry gets `airline_info` too, worded as the airline's choice of another system or as no deal found, never as a check of the flight. It is never a verdict, so the extension shows nothing for it. A single-airline host adds only `flight_number_note`, for an old Hawaiian HA number.

Both endpoints ignore unknown query parameters. v2.0.1+ appends `client=ext-<version>` so request metrics can separate extension traffic (`client_class:extension`, `ext_version:1.x|2.0|2.1|2.x|other|none`) from website visitors; the service worker's fetch otherwise carries a stock Chrome user agent. Requests whose `Origin` is the extension's own `chrome-extension://jjfljoifenkfdbldliakmmjhdkbhehoi` also count as `extension` (with `ext_version:none` when no param is sent); other extension origins land in `other-extension`. v2.1.0+ also sends `origin`/`destination` for each itinerary-decoded leg, so a through flight gets one lookup per leg.

### Releasing the extension

Published CWS version: 1.2.0 (2025-06-08). Update this line after each upload.

1. Bump `version` in `chrome-extension/manifest.json`. Never add a `permissions` or `host_permissions` entry: an update that asks for new permissions is disabled for every existing user until they re-approve it.
2. `bun run ext:package` builds `dist/ext-<version>.zip` from the files the manifest references (no docs).
3. Load `chrome-extension/` unpacked and run [QA-CHECKLIST.md](../chrome-extension/QA-CHECKLIST.md).
4. Owner: upload the zip in the Chrome Web Store developer dashboard and the Edge Add-ons dashboard.
5. Once review passes, `bun run ext:store-version` (warn-only; scrapes the public listing) should report the new version. Then update the "Published CWS version" line above.
