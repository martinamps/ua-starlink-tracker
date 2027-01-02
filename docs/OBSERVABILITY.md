# Observability

This document describes the Datadog APM integration for the UA-Starlink-Tracker application.

## Overview

The application uses [dd-trace](https://github.com/DataDog/dd-trace-js) to provide:
- **JSON structured logging** with trace correlation
- **Custom metrics** (counters and gauges) via DogStatsD
- **APM tracing** with manual spans for background jobs and HTTP requests

## Bun Compatibility

dd-trace works with Bun v1.1.6+ but with important limitations:

| Feature | Status | Notes |
|---------|--------|-------|
| Manual tracing (`tracer.trace()`) | ✅ Works | Use the `withSpan` helper |
| DogStatsD metrics | ✅ Works | Use `metrics.increment()`, `metrics.gauge()` |
| Log injection | ✅ Works | Automatic trace ID injection in JSON logs |
| Automatic instrumentation | ❌ Does not work | ESM import hooks not supported |
| Profiling | ❌ Must disable | Set `profiling: false` |
| Runtime metrics | ❌ Must disable | Set `runtimeMetrics: false` |

## Configuration

### Docker (Production)

The Dockerfile pre-configures most Datadog settings. You only need to enable tracing:

```bash
docker run -e DD_TRACE_ENABLED=true ...
```

The Dockerfile sets these automatically:
- `DD_ENV=production`
- `DD_SERVICE=ua-starlink-tracker`
- `DD_VERSION=<git-hash>` (from the `SOURCE_COMMIT` build arg)
- `DD_TRACE_AGENT_HOSTNAME=host.docker.internal`

**Agent Setup:** The container connects to the Datadog agent on the Docker host via `host.docker.internal`. Run one agent on the host machine - no need for a sidecar per container.

### Building

Pass the commit hash as a build arg so `DD_VERSION` is tagged correctly:

```bash
docker build --build-arg SOURCE_COMMIT=$(git rev-parse --short HEAD) -t ua-starlink-tracker .
```

Most container platforms can inject the git SHA as a build arg automatically; set `DD_TRACE_ENABLED=true` in the runtime environment to enable APM.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DD_TRACE_ENABLED` | `false` | **Set this to `true` to enable tracing** |
| `DD_ENV` | `development` | Environment tag (set by Dockerfile in prod) |
| `DD_SERVICE` | `ua-starlink-tracker` | Service name (set by Dockerfile) |
| `DD_VERSION` | `unknown` | Version tag (from `SOURCE_COMMIT` build arg) |
| `DD_TRACE_AGENT_HOSTNAME` | `localhost` | Agent hostname (set by Dockerfile to `host.docker.internal`) |
| `DD_TRACE_AGENT_PORT` | `8126` | APM trace agent port |
| `DD_DOGSTATSD_PORT` | `8125` | DogStatsD metrics port |

## Metrics Reference

All metrics are prefixed with `starlink.` for easy filtering in Datadog.

### Counters (Low Cardinality Tags)

| Metric | Tags | Description |
|--------|------|-------------|
| `starlink.scraper.sync` | `source:spreadsheet\|fr24\|ship_numbers\|…`, `airline`, `status:success\|partial\|noop\|error` | Sync operation completed |
| `starlink.planes.discovered` | `source:spreadsheet\|fr24\|sighting\|bts` | New plane discovered (`sighting`: our lookups saw it on a United number with no fleet row; `bts`: the government's monthly flight file names it on a partner's United flights and no row holds it) |
| `starlink.fleet.left` | `in_total:yes\|no`, `airline` | Planes that left an airline's roster, one count per plane, in the hourly sheet read or the fleet sync (`reportLeavers`, `src/database/fleet-standing.ts`). `in_total:no` is a type outside the Wi-Fi programme (United's ERJ-145s), which the fleet pages list and no total holds. The `fleet total: …` log line names every tail. When more than 10 of either kind go at once it is an error line. A monitor: `sum(last_1h):sum:starlink.fleet.left{*} by {airline,in_total}.as_count() > 10` |
| `starlink.planes.starlink_detected` | `fleet`, `aircraft_type`, `airline` | Trusted positive Starlink verification — fires on every positive re-check, not just new installs. For installs use `starlink.fleet.status_change{to:confirmed}` |
| `starlink.verification.check` | `result:success\|error\|refused\|aircraft_mismatch\|tail_unknown\|not_published`, `source`, `fleet`, `aircraft_type`, `wifi_provider`, `airline` | One check of a tail on its airline's site, by how it ended. A check united.com turns away while it is known to refuse us isn't here: it is in `united_check.refused` (below), so that the share of `result:error` goes on showing failures nobody knows of yet. `refused` is Alaska's and Hawaiian's flight status site turning us away: it pauses the reader for both ([A site that refuses us](#a-site-that-refuses-us)), so it stands beside no check of theirs that it could hide |
| `starlink.verification.mismatch` | - | Spreadsheet/United.com WiFi mismatch |
| `starlink.vendor.request` | `vendor:flightaware\|fr24\|united`, `type:flights\|fleet\|verification`, `status:success\|rate_limited\|error` | External API call. A live aircraft lookup refused by the request-path guard is `vendor:fr24 type:assignments status:shed`, with `reason:breaker\|bucket\|queue\|budget` and `caller:page\|api\|extension\|mcp\|other`. `reason:budget` is a caller past its own share of lookups (`src/api/lookup-budget.ts`: a few in hand at once, a burst, then six a minute, kept per limiter bucket and address, in memory only); it got the estimate without asking for a queue place, so it cost nobody else a lookup. The other three reasons are the guards everyone shares. `reason:queue` is also what a `page`, `api` or `other` caller reads from its fourth lookup in a row onward (until its share has refilled, one every ten seconds) when it already has a lookup in hand and the next one would need the furthest queue place (`queueReachMs`); its first three in a row reach the whole queue, so two or three flights asked together from one address are refused only when the queue is full for anyone, unless that address was held as below. An `extension` lookup waits its turn, up to six seconds, before it queues (`EXTENSION_ALLOWANCE`, `claimFr24SlotInTurn`), so its `reason:queue` means that no place came in eight, that five of its own address were waiting already, or ten in all. It is also what a caller reads until a minute has passed since a lookup of its own address was last refused a queue place (`REFUSED_HOLD_SEC`): it is then held, and leaves one place more, so one of `page`, `api` or `other` takes only a slot free at once and one of `mcp` two places, and a burst spread over several addresses leaves the later places to the next person. A refusal while the address already had two lookups of its own in hand (`SELF_FILLED_PLACES`), one by its own share (`reason:budget`) and one by the shared bucket do not count. A held caller with nothing in hand, whose own lookup took the last slot and that was not refused in the last second or two (`OWN_TURN_QUIET_SEC`), queues as if not held: a store extension pass asks card after card behind its own. Nor is a held caller held again for a refusal behind a job's slot (the flight updater's, say), behind its own while it holds fewer than its allowance less one, or behind its own with that many in hand unless it was refused in the 20 seconds before (`BURST_PACE_SEC`): such a hold ends a minute after the refusal that started it. A refusal behind another caller's place holds it again, so while others keep the queue busy a caller that keeps asking stays held. Like every queue refusal it took no place and is given back to the caller's share. `caller`: `page` is a browser on our own pages, `api` any other request with a browser's agent (the API opened directly, another site's page, a script dressed as a browser), `extension` our own store build, `mcp` a tool call on `/mcp`, `other` the rest (named tools and crawlers, bare scripts, copycat extensions). A script can forge `page` and `extension`. Requests that joined a lookup already under way are not counted, so `caller` names who asked for the refused slot. An MCP `check_flight` asks twice for one flight (the verdict, then the route's legs), so a refused one can count twice |
| `starlink.fr24.flight_status` | `word:scheduled\|estimated\|delayed\|canceled\|cancelled\|cancellation\|departed\|landed\|diverted\|unknown\|missing\|other`, `type:flights\|assignments`, `airline` | Flights in FR24's answers by the status word it gave them, one count per flight and read. The feed can say it in two places: a flight whose two words differ is counted under both. A flight is taken as cancelled only by a word in `CANCELLED_WORDS` (`src/api/flightradar24-api.ts`), today `canceled` alone. If that count stays at zero while flights are being cancelled, the feed uses another word: a listed one shows here, any other is in the log line "FR24 flight status not listed", with the words that follow it. `missing` means no status word was found: none was sent, or it stands where the reader does not look |
| `starlink.fr24.list_reply` | `type:flights\|assignments\|routes`, `asked:20\|25\|50`, `rows:0\|1-19\|20\|21-24\|25\|26-49\|50\|over_50\|refused\|failed`, `order:latest_first\|earliest_first\|mixed\|none`, `reach:date\|gap\|later\|earlier\|unplaced\|departed\|ahead\|none`, `airline` | One per FR24 list reply (`src/api/fr24-listing.ts`); for `flights` only the replies that were read, as its failures are in `vendor.request`. A flight number's list (`assignments`, `routes`) is asked for 50 rows, or 25 by a lookup with under 4.5 s left to fetch. `asked:50 rows:25` alone, never a longer list, means FR24 cuts it to 25; `asked:50 rows:refused` is a 4xx, for the length or for a throttle, which look the same. After one, or after four asks with no row, or with no more than 25 that all lie past the day (an ask found too long can be answered with fewer), asks go out as `asked:25` for an hour. If the first of those is refused too (or, after the four, brings nothing either), the length wasn't why and 50 is asked again; if it is answered, the next such pause is twice as long, up to a day, until a list longer than 25 comes. So `asked:50` always `refused` beside `asked:25` answered means FR24 won't send that many. `reach` says whether the list got to the day asked: `date` holds a flight that day; `gap` has one before and one after and none on it, the only reply an answer reads as "may not fly that day"; `later` stopped short of the day; `earlier` ended before it; `unplaced` holds a row with no readable airport or time, or whose days run back and forth. A plane's own list (`flights`, asked 25) is `departed` or `ahead`: `rows:25 reach:ahead` is a list cut before its next flight |
| `starlink.vendor.request` (`vendor:indexnow`) | `type:ping\|fact\|flight`, `airline` (the airline whose list changed; `all` for a hub fact send), `status:success\|rate_limited\|timeout\|error\|shed` | One IndexNow submission: the few pages that changed when a tail joined a list (or a United tail's status flipped, or a first-read count was made: a status ping, which names the home page and `/fleet` at most once in 24 hours a site and the tail's own pages each time; or a first-read count was taken back, below), posted for one live site. `success` is a 200 or 202; `rate_limited` a 429, after which that site stays quiet for the time the engine asked; `timeout` no answer in 10 s; `error` any other answer (403 = key file not found or not matching, 422 = an address that is not the host's) or a network failure. After a `timeout` or `error` the site stays quiet for 10 minutes, doubling with each failure in a row up to 6 hours. `shed` refused by our own guard: the site's 40-addresses-a-day cap (a new tail's announcement goes whole or waits, so it is also shed when only part would fit, with the one exception below), the places kept for new tails, or a pause still running. A new tail's announcement may take any free place. A status ping may not: pings and edited fact pages together hold at most 10 of the 40 on an airline's own site and 20 on the hub, whatever tails' own announcements used (the ledger's `tails`), and never the last 5, so room for five announcements a day is the tails' alone (six addresses each on an airline's own site, four on the hub). A ping sends what fits of it and is `shed` when nothing does. An announcement that does not fit whole may go without summary pages (`/`, `/fleet`, `/newly-equipped`, `/feed.xml`) that another tail's accepted announcement named earlier the same UTC day: the last of those four first, only as many as it takes, never the tail's own page or its type page, and never a page no announcement named that day, so the day's first announcement on a site always names all four. It is then a `success` with fewer addresses, and the engine is not told of the spared pages again for that tail. A first-read count that is taken back is not a status ping. The tail's own page takes any free place under the 40, outside the share and while a new tail waits too; its four summary pages go only into the places pings and edits share (10 on an airline's own site, 20 on the hub, never the last 5) and none while a new tail waits, since the next tail's announcement names them anyway. They are not held to the ping's once-in-24-hours rule for the home page and `/fleet`: only a send after the take-back tells the correction. What has no place, or was sent in a pause or to an engine that did not accept it, waits in `meta` (`indexnowTakenBack`, per airline, at most 50 counts, 7 days) and is tried again each 5-minute pass after the new tails, until an engine has accepted every page or another accepted send named it since. The tail's own page is sent although it reads `noindex` once the count is gone: that is the correction, and it is the one address this job sends that is not indexable (it must still answer 200). If it does not answer 200 when it is checked it keeps waiting and is checked again an hour later, about 170 renders at most before the 7 days are up; a summary page that does not serve and index is dropped. Only a tail that matches the airline's tail pattern is queued (a WARN line otherwise). A count that flickers is bounded: each page is told for one plane's take-backs at most once in 24 hours (`meta` `indexnowTakenBackTold`, per airline), so a later take-back of the same plane waits for that day to pass and is told then. While a take-back's pages wait (less than a day) pings, edits and new pages for that site are `shed` as for a waiting tail, but not for a page that waits out its plane's 24 hours or its next self-check. `type:ping status:shed` each pass with no `success` is then its summary pages waiting for the share. Its send's log line reads `N page(s) submitted for <host> (engine answered 200): count taken back: 1 tail, 2 summary (<paths>)`; `page(s) of N … taken-back count(s) wait to be told` is the queue. A status ping's and a new tail's announcement's lines have the same shape (`ping: …`, `new tail(s) N12345: 3 summary, 1 type, 1 tail (<paths>)`), so an announcement that went without a summary page shows as one, and a 202 can be told from a 200. Every address is entered on the ledger as not accepted (`missed`) before its POST and marked accepted only at a 200 or 202, so a second call, or the other process during a deploy, that looks while the POST is in flight never takes the page for told; a pass that finds a new tail's pages inside the ten-minute gap of such an unanswered send counts nothing (the send in flight counts its own answer) and leaves the tail waiting. While a new tail's announcement waits for a site (one on its airline's list now, noticed less than 24 hours ago), every status ping, edited page and new page for that site is `shed` and nothing is rendered, so the places that come free add up to the announcement. So `type:ping status:shed` with no `success` near it is the pings' share spent, a tail waiting, or a taken-back count waiting for a place, not a fault. The cap is looked at before any page is rendered for the self-check, so a `shed` at a full ledger, or under a pause, costs no page render. The one `shed` that does render is a new tail's announcement with some room left but not enough for all of it: which of its pages serve is known only once they are rendered, so each 5-minute pass renders them (its summary, type and tail pages, 14 at most) and sends nothing until the whole announcement fits. A new tail whose announcement was not a `success` waits in `meta` (`indexnowWaiting`, at most 50 tails an airline, 7 days) and is tried again each 5-minute pass, so a steady run of `shed` with no `success` is a tail waiting; each retry that is sent is counted like any other submission. A hub submission carries the same `airline`. Nothing is counted when no page was due. The key file's fetches are in `http.request` as `route:unmatched status_code:200`. `type:fact` is a rollout fact that was added or replaced (hub `/timeline`, airline and type pages; at most 10 pages a pass). A fact send takes the places that are free, not all or nothing. An edited page goes into the same places as a status ping (above: 10 on an airline's own site, 20 on the hub, shared with pings): a tail that went takes none of that room, so on a day of new tails an edit still goes. A new page (the hub page of an airline that had no facts before) goes ahead of edits and leaves 8. A fact page the engine accepted in the last 24 hours is not sent again that day: it waits in `meta` (`indexnowFactsWaiting`, at most 60 pages a site, each page 7 days from its own latest change), and a pass where every waiting page is held that way counts nothing. A waiting page that another accepted send (a tail's announcement, a status ping) named after its change stops waiting unsent. So `type:fact status:shed` is a pass where a page was due and none had room (or a pause ran, or a new tail waited for the site); a steady run of it is fact pages waiting for the day's ledger to age. The send's log line names its pages, new ones marked. `type:fact` also counts a fixed page that a live site's sitemap gained (an entry of the sitemap's fixed list such as `/mcp` or `/how-to-check`; never a flight, tail, type, airport, route or airline page): each pass compares that list with the paths recorded for the site (`meta` `indexnowFixedPages:<site>`, every fixed page the sitemap has ever listed, so a page that leaves and returns is not news again) and queues what is new in the same `indexnowFactsWaiting`, as a new page: ahead of edits, leaving 8, self-checked, told once, `airline` the site's own (`all` on the hub). Until an accepted send names it the page is also kept in `meta` `indexnowFixedUntold:<site>` (at most 3 a site, 7 days from when it was listed): one that did not answer 200 and indexable when it was checked is never sent as it is, and is queued and checked again an hour later, about 170 renders at most before it is given up (`no longer wait to be told`); one that a process on the earlier build dropped from the queue is queued again. One queue holds both kinds, so a page that a fact also changed is sent once. The first pass after a deploy of this rule, and any pass that finds a site's record missing, empty or unreadable, only records and logs `fixed page(s) recorded … none announced`; of more than 3 pages new at once on one site (or new while others still wait) the first 3 in the sitemap's order are told and the rest are recorded and never announced (a WARN line, `new at once`), so a lost record can never announce a sitemap. A queued page logs `new page(s) on <host>`. `type:flight` is the hourly flight answer watcher handing over flight pages whose next plane on the same leg flipped between Starlink and not (never a first sighting, a new leg, a lead that appears or goes, verified ↔ likely, the usual band or the quiet note): one send per airline site per pass, each page at most once a day, at most 25 flight pages a site a day on a ledger of their own (`meta` `indexnowFlightSent:<site>`), so they never spend the tails' and facts' 40; what does not fit, and a send that failed, is left to the sitemap's lastmod, never retried. A pause set by any kind of send sheds the others too. |
| `starlink.http.request` | `method`, `route`, `status_code`, `tenant`, `client_class`, `ext_version` (extension only), `fetch_purpose` (assistant fetchers only), `visit_source`, `market`, `preload` | HTTP request served (`route` is the matched route-table entry, or `unmatched`; `method` is GET, HEAD, POST, OPTIONS, PUT, PATCH, DELETE or OTHER; `status_code:499` is a caller who hung up while an earlier request of theirs was being answered, so nothing was sent) |
| `starlink.landing` | `tenant`, `airline`, `family` (the `http.request` route), `page`, `source:search\|assistant\|social\|link\|extension\|opensearch\|other`, `market`; on `source:search` alone, `engine:google\|bing\|duckduckgo\|yahoo\|other` | One clicked arrival on a page, with which page it was. Emitted beside `http.request` for the subset of it described in [Landing](#landing-starlinklanding) |
| `starlink.landing.referrer` | `landing`'s own but `source` (`tenant`, `airline`, `family`, `page`, `market`), `referrer`, `dest:document\|iframe\|empty\|other\|none`, `activated:yes\|no` | Beside each `starlink.landing` with `source:other`, never otherwise: which site sent the arrival. See [Referring site](#referring-site-starlinklandingreferrer) |
| `starlink.http.bad_host` | `method` (as on `http.request`), `airline:unknown` | A request whose Host header is not a host (`a/b`, `x.com:abc`, empty) was answered 400. It has no tenant or route, so it is not in `http.request`. Cloudflare and the proxy refuse most of these first; a rise means something reaches the origin around them |
| `starlink.http.body_unsized` | `outcome:passed\|bodiless\|over\|shredded\|broken\|unbuildable`, `route`, `method`, `tenant`, `airline` (all three as on `http.request`; `unknown` for a Host we don't serve), `client_class` (HTTP enum), `ext_version` (extension only), `fetch_purpose` (assistant fetchers only), `address_group:cloudflare\|no_peer\|local\|no_hop\|unlisted_edge\|direct\|other` | A request that states no body length (`Transfer-Encoding`), counted once by the body guard (`sizedBodies`, `src/server/request-body.ts`) before the app runs. `passed` reached the app with the length filled in, so it is also in `http.request`; every other outcome is a refusal that nothing else counts. `bodiless` is a body on a method Bun hands over none for (411), `over` past the 64 KB limit (413; on Bun 1.4 Bun cuts the body and answers 413 itself, and it is still `over`), `shredded` more pieces than its size allows (411), `broken` a stream that failed (400), `unbuildable` a method the request copy refused (400). The answers are unchanged by the count. `address_group` is how the request reached us, never the address, in the same words as `http.unverified`'s `reason` (`arrivalPath`, one list for both): `cloudflare` through Cloudflare's edge (every public visitor), and the five that `http.unverified` describes, with `local` the proxy's health check and our own jobs; `other` only if reading the caller failed. The team's post-deploy live check comes through Cloudflare as `client_class:bot`. The client tags are `http.request`'s own (`requestClientTags`), so which assistant fetchers send no length reads `by {client_class,fetch_purpose}`. Share of `/mcp` posts with no stated length: `sum:starlink.http.body_unsized{route:/mcp,outcome:passed}.as_count()` over `sum:starlink.http.request{route:/mcp,method:post}.as_count()`; refusals: `sum:starlink.http.body_unsized{!outcome:passed} by {outcome,address_group,route}.as_count()`. Each refusal also writes one `warn` line a minute per reason and address group, `request body refused`, with `status` (what the caller got), `reason`, `address_group`, `route` and a `suppressed` count. A declared length past the limit is refused by Bun before any of our code and is counted nowhere |
| `starlink.http.rate_limited` | `route`, `tenant`, `airline`, `bucket:api\|ext\|mcp\|page`, `key_kind:v4\|v6_64\|v6_addr\|other`, `client_class`, `ext_version` (extension only), `fetch_purpose` (assistant fetchers only) | Per-caller limiter returned a 429 (also counted in `http.request` as `status_code:429`). The address is the proxy-verified one (`unforgeableIp` in `src/server/client-ip.ts`; see [Market](#market-httprequest-only)), counted by `capBucket`: an IPv4 address, or an IPv6 address by its /64, since one home or host is handed a whole /64 and could take a new address per call. Ranges whose /64 many callers share (IPv4 written as IPv6, NAT64, Teredo) keep each address. `key_kind` says which of those one count covered (`v6_addr` is the kept-whole case), so `sum by {key_kind}` shows how often a shared /64 meets the limit; never the address itself. `/api/*` calls classified `client_class:extension` use the `ext` bucket (`EXTENSION_RATE_LIMIT`, 300/min); every other bucket allows `API_RATE_LIMIT` (100/min). One more kind of call is counted in `ext`: a `GET` of United's `/api/check-flight` (the `ua` tenant only, never the hub's) that is `client_class:browser` and `visit_source:direct` in `http.request`, which is what the store's extension 1.2.0 sends (a browser's agent, no referrer, no origin, no `client`). The limiter reads those two words from the same classifiers the metric does. Such a 429 is `bucket:ext client_class:browser`, with no `ext_version`; a tagged extension's is `bucket:ext client_class:extension`. Tagged and untagged calls from one address share the one 300, so an address is answered at most 300 in `ext` and 100 in `api` a minute, as before. Only the count moves: these calls keep `caller:api` and their own share of live lookups (`starlink.vendor.request`, above) |
| `starlink.http.rate_limit_exempt` | the `http.rate_limited` tags plus `crawler:googlebot\|bingbot` | Over the `page` limit but served: the UA claims Googlebot/Bingbot and the IP's reverse DNS (forward-confirmed) is in the engine's domain. Cached per IP |
| `starlink.http.unverified` | `reason:no_peer\|local\|no_hop\|unlisted_edge\|direct`, `tenant`, `airline`, `client_class`, `ext_version` (extension only), `fetch_purpose` (assistant fetchers only) | A request that reached the socket without a hop in Cloudflare's ranges, so the limiter counts it by the address it connected from (`arrivalPath` in `src/server/client-ip.ts`). Emitted beside `http.request`, never instead of it. `no_peer`: the socket had closed before we asked who it was (a caller that hung up). `local`: a call that started on this machine or its container network, as a loopback socket with no forwarded entry or a hop our proxy wrote that is itself a private address. `no_hop`: our proxy forwarded it without writing the hop it saw. `unlisted_edge`: the hop is outside the ranges, yet the request carries Cloudflare's `cf-ray` (an edge in a range we don't hold, or a caller writing Cloudflare's headers). `direct`: outside the ranges and claiming nothing. In-process renders (IndexNow's self-checks) have no socket and are never counted. See [Market](#market-httprequest-only) for the monitor |
| `starlink.cloudflare_ranges.added` | `airline:all` | A range from Cloudflare's published list added to the trust list without a deploy (`src/scripts/cloudflare-ranges.ts`). The range is in the WARN log line `cloudflare-ranges: added …`. Rare: Cloudflare's list has not changed in years, so every one is worth a look |
| `starlink.route_flights.view` | `airline`, `surface:api\|page`, `outcome:nonstop\|no_nonstop`, `dated:true\|false` | "Every flight on this route" board served (`/api/route-flights`, route pages) |
| `starlink.consensus.settle_transition` | `direction:to_starlink\|from_starlink\|first_settle`, `reason` (settle rule), `path:reconcile\|verifier`, `airline` | A listing's settled wifi crossed the equipped line. Normal is ~0–1 `from_starlink` a day; a burst means upstream feed noise. `first_settle` is a never-settled listing's first settle off Starlink (a new sheet row read as another provider), not a move; the hourly job logs each change with its tail |
| `starlink.consensus.first_read_count` | `outcome:counted\|confirmed\|taken_back`, `reason:first_read\|second_read\|other_provider\|sheet_delisted\|no_wifi`, `path:reconcile\|verifier`, `airline` | A sheet-listed tail counted on our first Starlink read (`src/database/first-read.ts`), and how that count ended. `taken_back` over `counted` is the rule's error rate: zero of 24 in the 30-day backtest, so any `taken_back` with `reason:other_provider` is worth a look. A stale sheet import takes no count back, and neither does a read of "no Wi-Fi" until our checks settle the tail on it (`reason:no_wifi`) |
| `starlink.mcp.tool_call` | `tool`, `airline`, `outcome:success\|error\|unknown_tool`, `reason:none\|missing_argument\|invalid_argument\|unknown_airport\|same_airport\|not_tracked\|config\|exception\|not_held`, `client_class` (MCP enum below), `answer:firm\|estimate\|fleet_guess\|unknown\|empty\|refused\|none`, `called_as:listed\|alias\|unknown`, `probe:none\|name\|sweep` | MCP tool dispatched; `starlink.mcp.tool_duration_ms` carries the same tags but `answer`, `called_as` and `probe`. `answer` says how much the answer said, `called_as` how the tool was named and `probe` whether the call was a directory's or health checker's probe (all three under "MCP answer tag" below). `reason` says why an `outcome:error` call failed: only `config` and `exception` are the server's fault, the rest are correct refusals of a bad call (registry crawlers call every tool with no arguments daily, which is `missing_argument`). Read a tool's health as `outcome:error AND reason:(config OR exception)`. `reason:not_held` rides on an `outcome:success`: `get_airline_starlink_status` answered for an airline no entry holds (its answer says so and is unchanged); the name asked is in the asked-airline log |
| `starlink.mcp.discovery` | `kind:card\|catalog`, `status_code` (`200`, `304` for an unchanged copy, `204` a preflight, `405`), `tenant`, `airline`, `client_class`, `ext_version` (extension only), `fetch_purpose` (assistant fetchers only) | One fetch of the MCP Server Card (`/mcp/server-card`) or the AI Catalog that lists it (`/.well-known/ai-catalog.json`), on a host that serves them: a live site with the MCP page (`src/api/mcp-discovery.ts`). Elsewhere both stay a plain 404 and count nothing here. `http.request` counts the same fetch as `route:unmatched`, so neither address takes a route tag; read who fetches them with `sum:starlink.mcp.discovery{*} by {kind,client_class}` |
| `starlink.flight_lookup.untracked` | `prefix` (`normalizeCarrierPrefix`: registry codes plus 27 named, else `other`), `route:check_flight\|check_any_flight\|predict_flight\|mcp`, `caller:page\|api\|extension\|other\|mcp` (`classifyLookupCaller`; `mcp` for a tool call), `airline:unmapped`, and `reason:number_only\|code_only\|too_long\|word_number\|words\|other` (`classifyUnparsedShape`) only when no airline code could be read from the input | A flight number whose carrier the asked site doesn't answer. `prefix` is bounded, so most absent airlines read `other`; the code itself, for every one, is in the asked-airline log below. `reason` says what an unread ask looked like, never what it said: `sum:starlink.flight_lookup.untracked{route:check_any_flight,caller:page} by {reason}.as_count()` is a week of them from the hub's own box. A load of the hub's answer page (`/check-flight/{number}[/{date}]` on the hub) asks `/api/check-any-flight` in-process and records nothing here, in `flight_lookup.result`, the leg-scope count, the prediction distribution or the asked-airline log: it is one `http.request` on `route:/check-flight` |

### Client tags

`client_class` is always a fixed enum, never the raw user agent:

- **HTTP metrics** (`classifyRequest`): `extension`, `other-extension`, the named crawlers (`claude`, `googlebot`, `bingbot`, `meta-ai`, …), `social`, `scraper`, `bot`, `browser`, `unknown`.
  - `meta-ai` is Meta's AI crawlers (`meta-externalagent`, `meta-externalfetcher`, `meta-webindexer`). They were counted as `social` (and `meta-webindexer` as `bot`) until this class shipped, so `social` drops to link previews (`facebookexternalhit`, X, Slack, Discord) on that day.
  - `scraper` is a known scraper that sends a browser's agent, matched on the whole agent string (`KNOWN_SCRAPER_AGENTS`). Today that is one fixed Mac Chrome 139 agent, plus any agent that names itself `PageIndexer` (`NAMED_SCRAPER_AGENTS`: a name no browser carries, so the name alone is matched and a new version stays in the class). It was counted as `browser` until this class shipped. It only counts, nothing is blocked, and it is a floor: the scraper leaves the class when it changes its agent, other browser-dressed scrapers (rotating versions, proxies) are still `browser`, and a person on that exact Chrome build lands in `scraper`.
  - `bot` also holds the team's own post-deploy live check, which names itself `ua-starlink-live-check` in a browser's agent (`OWN_MONITOR_AGENT`), in HTTP and MCP metrics alike, and sends no Plausible MCP event. Before this rule it was `browser` and MCP `other`. The name grants nothing: it is metered and budgeted like any other caller.
  - `browser` therefore still means "sends a browser's agent and isn't a scraper we know by name", not "a person". `browser` and `social` counts from before and after the deploy of these two classes are not comparable.
- **MCP tool metrics** (`classifyMcpClient`): `claude`, `chatgpt` (includes Codex), `cursor`, `vscode`, `bot`, `other`, `unknown`. MCP here is stateless, so tool calls carry no `clientInfo`; the user agent is the only signal.
- **`ext_version`** rides along only with `client_class:extension`, from the extension's `client=ext-<version>` param: `1.x`, `2.0`, `2.1`, `2.x` (2.2+), `other`, `none` (pre-2.0.1 builds, which sent no param). Graph adoption with `sum:starlink.http.request{client_class:extension} by {ext_version}`.
- **`fetch_purpose`** rides along only with an assistant company's fetchers (`client_class:claude`, `gptbot`, `perplexity`, `meta-ai`), from the same agent name the class was matched on (`classifyFetchPurpose`). A class is the company, so without this tag ChatGPT-User (a page fetched because someone asked a question) and GPTBot (training crawl) were one number, and people's fetches had to be estimated from route shares. Four fixed words:

| Value | Fetchers |
|---|---|
| `person` | Fetched now because a person asked: `Claude-User`, `ChatGPT-User`, `Perplexity-User`, `meta-externalfetcher` |
| `index` | Building the index the assistant answers from: `Claude-SearchBot`, `OAI-SearchBot`, `PerplexityBot`, `meta-webindexer` |
| `training` | Collecting pages for model training: `ClaudeBot`, `GPTBot`, `meta-externalagent` (Meta documents it as training and product indexing together) |
| `other` | The class matched on a looser name (a bare `anthropic`), or a fetcher the company has shipped since. A run of `other` means a new agent name to look at |

  People's fetches per assistant are `sum:starlink.http.request{fetch_purpose:person} by {client_class}`; the same tag on `http.rate_limited` says which of them we refused, and on `http.body_unsized` which of them sent a body with no stated length. No address and no raw agent string is kept — only the word.

### Visit source (`http.request` only)

`visit_source` says where a request came from, as one of twenty-three fixed words
(`classifyVisitSource` in `src/observability/metrics.ts`). The first rule that
fires wins:

| Value | Rule |
|---|---|
| `extension` | `client_class` is `extension` or `other-extension`: the extension's own marks (its version param or its origin) and nothing else |
| `search` | Referer (else Origin) host is a search engine's results host, on any path but `/api/*`: `google.com` and Google's country hosts (bare or `www.`), Bing, DuckDuckGo, `search.yahoo.com` and its country hosts, Yandex, Baidu, Ecosia, Brave Search, Kagi, Startpage, Qwant, `search.naver.com`, `search.aol.com`, or the Google app on Android. Exact hosts: a portal's mail, news, finance, blog and forum hosts are `other` |
| `assistant` | Referer host or `utm_source` names an assistant: ChatGPT, Claude, Perplexity, Gemini, Copilot, Grok, Meta AI, Mistral, DeepSeek, Poe, You, Phind. This is the assistant's own citation of a page |
| `mcp-link` | The URL carries the mark of the live-page link this site writes at the end of an MCP flight or route answer (`src/api/mcp-live-page.ts`): `utm_source=mcp`, spelled so and once in the query as sent. Another casing (`MCP`), an encoded spelling (`%6dcp`), padding or a repeated mark is not the mark and reads `other`. A second `utm_source` that names an assistant, in either order (`utm_source=mcp&utm_source=chatgpt.com`: an assistant adding its own word to our link), is still `mcp-link`; any other second value (empty, a social site, free text) reads `other`. An assistant's Referer on such a URL is still `mcp-link` (our link, shown inside that assistant); a search, social or own Referer outranks the mark, as it does any copied `utm_source` |
| `extension-link` | The URL carries the mark of the link on the Chrome extension's badge (`flightPageUrl` in `chrome-extension/lib.js`), which opens the flight's page from Google Flights in a new tab with no referrer: `utm_source=chrome-extension`, spelled so and once in the query as sent, with no other `utm_source` beside it. Any other spelling, a repeated mark or a second `utm_source` reads `other`. A search, social or own Referer outranks the mark, as it does any copied `utm_source`. Not to be confused with `extension`, the extension's own lookups |
| `social-<network>` | Referer host or `utm_source` names one of ten social sites or forums; the value carries which one. See [Social networks](#social-networks) for the ten and what names each |
| `social` | Referer host or `utm_source` names a social site that is not one of the ten: TikTok, Pinterest |
| `calendar` | `utm_source=cal`, the link this site writes into its own calendar events |
| `opensearch` | `utm_source=opensearch`, the search template of this site's OpenSearch description (`/opensearch.xml`): a traveller typed in the browser's address bar after the browser added the site as a search engine. The template's `/check-flight?q=` hop keeps the mark on the page it sends them to, so the hop and the page each read `opensearch` |
| `own` | Referer/Origin is this site's own host (apex or `www`), or `Sec-Fetch-Site` is `same-origin`/`same-site`. Our pages send `Referrer-Policy: no-referrer`, so the fetch-metadata header is what marks in-site clicks, assets and our own scripts' API calls |
| `sister` | Referer/Origin is another of our live sites (`LIVE_SITE_HOSTS` in the registry): a click from the hub to United or Alaska, or back. A site that is built but not live (Hawaiian, Qatar) reads as any outside host until its `live` flag flips. Links between our sites carry `referrerpolicy="strict-origin"` (`src/airlines/sister-links.ts`), so the click sends our origin and no path; every other link and the page-wide policy still send nothing. Judged against the site the request's Host names. See [Clicks between our sites](#clicks-between-our-sites) |
| `other` | Any other referrer, origin or `utm_source`, or `Sec-Fetch-Site: cross-site` with nothing named. Also a search engine's page as referrer/origin of an `/api/*` call: some script on that page, which is neither a search visit nor our extension (the extension sends no referrer) |
| `direct` | `Sec-Fetch-Site: none`: typed, bookmarked, or opened from an app outside the browser |
| `none` | No signal at all: most robots and scripts, and browsers too old to send fetch metadata |

**Budget: 23 values, closed** (thirteen words, plus ten `social-<network>`). An
unknown host or `utm_source` is `other`, never a new value; to recognise a new
site, add its host to one of the lists. The lists a visitor's value is looked
up in are `Map`s and `Set`s, and `classifyVisitSource` turns anything outside
the twenty-three into `other` before it returns.
Only the word is emitted: the referrer's host, path and query are read inside
`classifyVisitSource` and go to no metric, span or log.

#### Social networks

A social arrival is counted under its network's name when the network is one
of ten. Nothing else about the visit is kept: not the post, the subreddit, the
account or the referrer's address.

| Value | Referer or Origin host (itself or any subdomain) | Android app referrer | `utm_source` |
|---|---|---|---|
| `social-reddit` | `reddit.com` (so `www.`, `old.`, `out.`) | `com.reddit.frontpage` | `reddit`, or the host |
| `social-x` | `t.co`, `x.com`, `twitter.com` | `com.twitter.android` | `twitter`, or a host (`x.com`) |
| `social-facebook` | `facebook.com` (so `l.`, `lm.`, `m.`) | `com.facebook.katana` | `facebook`, or the host |
| `social-instagram` | `instagram.com` (so `l.`) | | the host (`instagram.com`) |
| `social-threads` | `threads.net`, `threads.com` | | a host (`threads.net`) |
| `social-linkedin` | `linkedin.com`, `lnkd.in` | `com.linkedin.android` | `linkedin`, or a host |
| `social-youtube` | `youtube.com` | | the host (`youtube.com`) |
| `social-bluesky` | `bsky.app` (so `go.`) | | the host (`bsky.app`) |
| `social-hackernews` | `news.ycombinator.com` | | the host (`news.ycombinator.com`) |
| `social-flyertalk` | `flyertalk.com` | | the host (`flyertalk.com`) |
| `social` | `tiktok.com`, `pinterest.com` | | the host |

These are the hosts, packages and words that read `social` before the networks
were named, each moved under its network and none added. So every value of the
family starts with `social`, and one filter sums them to what
`visit_source:social` alone used to read:

```
sum:starlink.http.request{client_class:browser AND method:get AND status_code:200 AND visit_source:social* AND NOT route:unmatched AND NOT route:/api* AND NOT route:/static AND NOT route:/feed.xml AND NOT route:/robots.txt AND NOT route:/sitemap.xml AND NOT route:/llms.txt AND NOT route:/badge.svg AND NOT route:/data/starlink-tails.csv AND NOT route:/cal AND NOT route:/embed AND NOT route:/.well-known/mcp-registry-auth} by {tenant}.as_count().rollup(sum, 86400)
```

Split it `by {visit_source,tenant}` to read the networks apart. The series
runs unbroken across the deploy that named them: before it everything is
`social`, after it `social` is TikTok and Pinterest only. **A query that still
filters on `visit_source:social` exactly reads only those two from that deploy
on, and shows no error**; write `visit_source:social*`.

A link's mark is how an arrival is named when the app sends no referrer, which
most phone apps' built-in browsers do not. The mark is `utm_source` and the
word after it is one from the table, in any case, with spaces around it
dropped: `https://unitedstarlinktracker.com/?utm_source=reddit`. A page reached
by a marked link is the same page, prints no mark and names the unmarked
address as its canonical. A real referrer outranks a mark, so a marked link
copied from one network to another counts where it was clicked. The mark is a
caller's to write: anyone can send `utm_source=reddit`, so the value is a
ceiling, read with `client_class:browser` like every other.

What names nothing: a network's name inside another host
(`reddit.com.example.net`, `notreddit.com`), in a referrer's path or query, or
after a userinfo `@`; an app package or `utm_source` that is not in the table
(`x`, `hn`, `bluesky`, `social-reddit`); Meta's `fbclid` parameter. Those read
as they did before: `other`, or whatever the rest of the request says.

`assistant` and `mcp-link` are both a person sent by an assistant, split by
whose link they followed. Until `mcp-link` shipped, both read `assistant`, so
`visit_source:assistant` counts from before and after that deploy are not
comparable; `visit_source:assistant OR visit_source:mcp-link` is the series
that runs unbroken across it. The mark is a caller's to write, so `mcp-link`
is a ceiling on real clicks of our link: read it with `client_class:browser`,
on the routes the links point at (`/check-flight`, `/route-planner`). An assistant
that replaces our mark with its own word leaves nothing of ours in the
request, so that click reads `assistant` and cannot be told from a citation.

A user agent alone never makes a request `assistant`. An assistant's fetcher is
already `client_class:claude|gptbot|perplexity`; `visit_source:assistant` is a
person who followed a link out of an assistant. Robots can send any referrer,
so read the tag with `client_class:browser`, and leave out `visit_source:own`
(a page view's own assets and API calls) to count arrivals. The query keeps
pages only: GETs, without the API, static files, feeds, robots and sitemap
files, the badge, the CSV, calendar files and the embed route. `/mcp` stays in
as a page, since `method:get` leaves its POSTed tool calls out. A new route
that isn't a page needs its own `NOT route:` here.

```
sum:starlink.http.request{client_class:browser AND method:get AND status_code:200 AND NOT route:unmatched AND NOT route:/api* AND NOT route:/static AND NOT route:/feed.xml AND NOT route:/robots.txt AND NOT route:/sitemap.xml AND NOT route:/llms.txt AND NOT route:/badge.svg AND NOT route:/data/starlink-tails.csv AND NOT route:/cal AND NOT route:/embed AND NOT route:/.well-known/mcp-registry-auth AND NOT visit_source:own} by {visit_source,tenant}.as_count().rollup(sum, 604800)
```

#### Clicks between our sites

Every page sends `Referrer-Policy: no-referrer`, a header set since the
first commit with the rest of the security headers. Links from one of our
sites to another (the hub's fleet list to a tail's page on United's or
Alaska's site, the footers' tracker list, the hub's airline pages) are the one
exception: `markSisterLinks` gives each such `<a>` `referrerpolicy="strict-origin"`
as the page is rendered, and `sisterLinkAttr` does the same for links the
browser writes (the hub's find-box answer, its in-the-air board). The click
then sends `https://airlinestarlinktracker.com/`, never the path or query,
and only to our own live hosts (`OWN_SITE_HOSTS`, held equal to the registry's
`LIVE_SITE_HOSTS` by `tests/sister-links.test.ts`). Before this, such a click read
`visit_source:other` with no referrer, and Plausible counted it as direct.

A hop through a redirect still sends nothing: the hub's fleet search (`/fleet?q=`)
and `/check-flight?q=` are forms, which take the page's own policy, so the
request that gets the 302 already carries no referrer and the redirect has
none to pass on.

Clicks from our other sites, a day, by the site that received them:

```
sum:starlink.http.request{visit_source:sister AND client_class:browser AND method:get AND status_code:200 AND NOT route:/api* AND NOT route:/static} by {tenant,route}.as_count().rollup(sum, 86400)
```

The same clicks are `starlink.landing{source:other}`, as they were before;
`starlink.landing.referrer` now names the sending site in place of `none`:

```
sum:starlink.landing.referrer{referrer:airlinestarlinktracker.com} by {tenant,family}.as_count().rollup(sum, 86400)
```

In Plausible, each receiving site shows the sender under Sources as
`airlinestarlinktracker.com` (or `unitedstarlinktracker.com`, `alaskastarlinktracker.com`),
from the day after the deploy; before it those visits were in Direct / None.

### Market (`http.request` only)

`market` says whether a request came from the site's home market, as one of
three words (`classifyMarket` in `src/observability/metrics.ts`):

| Value | Rule |
|---|---|
| `home` | Came through Cloudflare, and Cloudflare's `cf-ipcountry` is one of the site's home countries |
| `abroad` | Came through Cloudflare, with any other country |
| `unknown` | Didn't come through Cloudflare, or no country, Cloudflare's `XX` (unknown) or `T1` (Tor), or anything that isn't two capital letters |

A site's home countries are its airline's aircraft register
(`registerCountries` in `src/airlines/registry.ts`, read by
`homeMarketCountries`): United, Alaska and Hawaiian are `US`, Qatar `QA`. The
hub's are every enabled airline's together (US, QA, FR, IE, GB, SE, NO, DK).

"Came through Cloudflare" is read from the one hop a caller can't choose: the
address that handed the request to our proxy, which the proxy writes as the
last `x-forwarded-for` entry, must be in Cloudflare's ranges
(`cameThroughCloudflare` in `src/server/client-ip.ts`). A request sent straight
to the origin can write `cf-ipcountry: US`; it is `unknown`. If Cloudflare's
IP Geolocation setting is off, every request is `unknown`.

The ranges are the built-in list in `src/server/cloudflare-ranges.ts` plus any
the `cloudflare_ranges` job has added since. It reads Cloudflare's published
list (`api.cloudflare.com/client/v4/ips`) twice a day, and at the next hourly
pass after a failed read. The read refuses redirects, asks for the answer
unencoded and refuses an encoded one (so the 64 KB stop counts what came over
the wire, before anything is unpacked), stops at 64 KB and gives up after 15
seconds. A published range is added, at once and without a deploy,
when it passes this rule; a read never removes one:

- It parses, and is a range's own start (no host bits).
- It is no wider than the widest Cloudflare has published (IPv4 /13, IPv6 /29)
  and no narrower than a routed block (/24, /48).
- It touches no private, shared, loopback, link-local, documentation,
  benchmarking, multicast or reserved space, and an IPv6 range lies in global
  unicast (`2000::/3`).
- The read as a whole is refused, and the list held kept, when it is not
  Cloudflare's JSON with `success: true`, holds more than 64 entries, lists
  fewer than half of the built-in ranges, would add more than 4 ranges at once,
  or would hold more than 16 beyond the built-in list.

An entry the rule refuses is left out, logged at error level
(`cloudflare-ranges: Cloudflare lists …, left out (…)`), and counted in
`cloudflare_ranges.differ{kind:missing}` until a person adds it by hand. The
additions are stored in `meta` (`ALL:cloudflare_ranges`, with a second copy
under `ALL:cloudflare_ranges_copy`, both in one write) and trusted from boot
after a restart, each checked against the rule again. Every hourly pass, due
or not, takes in that row again, so a range another process's read added is
trusted here within the hour, not at this process's own next read.

A range Cloudflare stops listing stays trusted, counted in
`cloudflare_ranges.differ{kind:unpublished}`. A deploy does not remove an added
one: the stored rows outlive it. To remove one, run this in the app's
container, with the range in place of `203.0.113.0/24` (another spelling of the
same range works too):

<!-- remove-added-range -->
```sh
bun src/scripts/remove-cloudflare-range.ts 203.0.113.0/24
```

It takes the range out of both stored copies in one write and prints the range
removed and the added ranges still held. When the range isn't held it changes
nothing, says so, and exits 1; a built-in range it names as built in. Every
running process stops trusting it at its next hourly pass, with no restart or
deploy, and a read in flight at the time keeps the edit. If Cloudflare still
lists the range, the command says so: the next read (within 12 hours) adds it
again, and keeping it out then takes a code change. A built-in range goes only
by editing the list in `src/server/cloudflare-ranges.ts` and deploying.

A stored row that is missing or no longer parses (or whose `added` holds
anything but text) changes nothing a running process holds: it is logged at
error level and the next good read writes it again. At a restart the copy
stands in for it, logged the same way, so a bad edit can't drop the added
ranges at the next boot; with more than 4 of them, no read could add them back.
Only when both are missing or broken does a restart trust the built-in list
alone.

The per-address limiter reads the same hop (`unforgeableIp`, same file): a
request that came through Cloudflare is counted by Cloudflare's
`cf-connecting-ip`, any other by the address that reached our proxy. Every
request with a socket that isn't counted by Cloudflare's header is counted in
`starlink.http.unverified`, by `reason`. Two reasons mean visitors may be
counted together: `unlisted_edge` (edges connecting from a range we don't
hold) and `no_hop` (our proxy stopped writing the hop, so everyone behind it
is counted as one). `no_peer` is a caller that hung up before the request was
read, and `local` a call on this machine; leave both out. `market:unknown`
outside `client_class:bot` was the earlier stand-in for this count (3 to 23 a
day in the week to 5 Dec 2026, of about 100,000), but it counts hang-ups and
Cloudflare's own `XX` and `T1` too, and leaves out bot-class callers, where
the server's own in-process page checks (63 to 103 a day) hide a small rise.

Monitors to set (Datadog settings; none is created by the code):

```
sum(last_1h):sum:starlink.http.unverified{reason:unlisted_edge OR reason:no_hop}.as_count() > 20
max(last_1d):max:starlink.cloudflare_ranges.differ{kind:missing} > 0
sum(last_1d):sum:starlink.cloudflare_ranges.added{*}.as_count() > 0
max(last_1d):max:starlink.cloudflare_ranges.differ{kind:unpublished} > 0
```

The first catches visitors counted together whatever the cause (warn at 5);
the second a range Cloudflare publishes that the rule refused; the third every
range added without a deploy; the fourth a range we trust that Cloudflare no
longer lists (remove it as above, or from the built-in list). A read that keeps failing shows as
`source.quiet{source:cloudflare_ranges}` after 30 hours (see
[Source health](#source-health)), with each failure in
`source.failure{source:cloudflare_ranges}`.

**Budget: 3 values, closed.** Only the word is emitted: the country is read
inside `classifyMarket` and goes to no metric, span or log.

Weekly page arrivals from browsers, per site, home against abroad (proxy pools
of one-page foreign addresses show up as `abroad`):

```
sum:starlink.http.request{client_class:browser AND method:get AND status_code:200 AND NOT route:unmatched AND NOT route:/api* AND NOT route:/static AND NOT route:/feed.xml AND NOT route:/robots.txt AND NOT route:/sitemap.xml AND NOT route:/llms.txt AND NOT route:/badge.svg AND NOT route:/data/starlink-tails.csv AND NOT route:/cal AND NOT route:/embed AND NOT route:/.well-known/mcp-registry-auth AND NOT visit_source:own} by {tenant,market}.as_count().rollup(sum, 604800)
```

### Preload (`http.request` only)

`preload` says whether the browser made the request ahead of any click, as one
of three words (`classifyPreload` in `src/observability/metrics.ts`):

| Value | Rule |
|---|---|
| `prerender` | `Sec-Purpose` (or `Purpose`) carries the token `prerender`. Chrome sends `Sec-Purpose: prefetch;prerender` when it renders a page in the background: from speculation rules, or for the address bar's top suggestion |
| `prefetch` | `Sec-Purpose` carries the token `prefetch` and not `prerender`: Chrome's speculation-rules prefetch, the prefetch a Google results page orders through Chrome's private prefetch proxy (`prefetch;anonymous-client-ip`), and `<link rel=prefetch>` in Chrome and Firefox. Also the older marks: `Purpose: prefetch` (Chrome before `Sec-Purpose`), `X-Moz: prefetch` (Firefox), `X-Purpose: preview` (Safari) |
| `none` | None of those headers, or none of those tokens: an ordinary load |

Only whole tokens count (`notprefetch` is `none`), only the first 128
characters of a header are read, and only the word is emitted: the header's
text goes to no metric, span or log. **Budget: 3 values, closed.** No response
changes with it.

`visit_source` is deliberately untouched: a search prefetch reads
`visit_source:search, preload:prefetch`. If the person then clicks, the browser
shows the copy it already has and sends **no second request**, so a preload is
a possible arrival, neither a sure one nor a failed one. Counting them
overstates arrivals; dropping them understates. Read both as a range: add
`AND preload:none` to an arrivals query for the floor (loads that certainly
followed a click), leave it off for the ceiling, and split `by {preload}` to
see the share. Requests from before this tag shipped carry no `preload` at
all, so `preload:none` matches nothing there.

A robot can send the header like any other; it only moves its requests out of
`preload:none`.

Daily page arrivals on the United site from the US, by preload:

```
sum:starlink.http.request{tenant:ua AND client_class:browser AND market:home AND method:get AND status_code:200 AND (visit_source:search OR visit_source:assistant OR visit_source:mcp-link OR visit_source:social*) AND NOT route:/api* AND NOT route:/static AND NOT route:unmatched AND NOT route:/feed.xml AND NOT route:/robots.txt AND NOT route:/sitemap.xml AND NOT route:/llms.txt AND NOT route:/badge.svg AND NOT route:/data/starlink-tails.csv AND NOT route:/cal AND NOT route:/embed} by {preload}.as_count().rollup(sum, 86400)
```

### Landing (`starlink.landing`)

`http.request` counts every arrival, but by route only: every hub airline
page sums under `route:/airlines`, every flight page under `/check-flight`,
so no single page's draw can be read. `starlink.landing` counts the team's
clicked arrivals once more, with a closed `page` word
(`src/observability/landing.ts`). It is emitted in `countRequest` right
after `http.request`, from the very tags that request carried, so it is a
subset of `http.request` by construction.

A request is counted when all of these hold on its `http.request` tags:
`method:GET`, `status_code:200`, `client_class:browser`, `preload:none`,
`route` one of the HTML page families below, and `visit_source` one of
`search`, `assistant`, `social*`, `mcp-link`, `extension-link`, `opensearch`, `other` or `sister` (counted as `source:other`). `own`,
`direct`, `none`, `extension` and `calendar` are never counted.

| Tag | Values |
|---|---|
| `family` | The route of a page: `/`, `/check-flight`, `/route-planner`, `/fleet`, `/routes`, `/methodology`, `/timeline`, `/how-to-check`, `/check-trip`, `/is-starlink-free`, `/live-tv`, `/chrome`, `/airlines`, `/compare`, `/newly-equipped`, `/embed`, `/install-rate`, `/mcp` (its GET is the setup page). Never the API, `/static`, `/cal`, feeds, the badge, the CSV, robots, `llms.txt`, sitemaps or `unmatched` |
| `page` | `/airlines`: `index`, or the airline's slug when the airline facts list (`AIRLINE_FACTS` in `src/airlines/rollout-facts.ts`) holds it, else `unknown`. `/check-flight`: `index`, `undated`, `dated`, or `flown` when the address's date is before the UTC day it was asked on. `/fleet`: `index`, `type` (a lowercase type slug) or `tail`. `/routes`: `index`, `airport` or `pair`. `/timeline`: `index`, `month` or `year`. `/route-planner`: `index` or `pair`. Everything else, the home page included: `page` |
| `source` | `search`, `assistant`, `social` (every `social-<network>` and `social`), `link` (`mcp-link`, our MCP answer's link), `extension` (`extension-link`, a click on the Chrome extension's badge, landed on the flight's page), `opensearch` (an address-bar search on this site, landed on the page it was sent to), `other` (another site, or a cross-site click with nothing named). `other` is kept apart so it can be left out: the team's clicked arrivals are the other six. `extension` is new with extension 2.5.0's badge link: before that version reaches people it reads nothing, and a series that filters `NOT source:other` gains it from then on. `opensearch` stands in for the search visit the same traveller used to make, so it is one of them |
| `engine` | On `source:search` only, never on another source: which engine's results page sent the click, from the Referer, else the Origin (`classifySearchEngine`, `src/observability/metrics.ts`). `google` (google.com and its country hosts, and the Google app on Android), `bing`, `duckduckgo`, `yahoo` (search.yahoo.com and its country hosts), `other` (every other host the search list names: Yandex, Baidu, Ecosia, Brave, Kagi, Startpage, Qwant, Naver, AOL, and Yahoo Japan, which is another company showing Google's results). DuckDuckGo and Yahoo show Bing's results: all three falling together points at Bing's index, one alone at that engine |
| `tenant`, `airline`, `market` | As on `http.request` |

**Budget: `page` 68 values, closed** (eleven words plus the 56 airline facts
slugs; a new facts entry adds one). No flight number, tail, airport code,
date or any other piece of the address is ever a value: a slug is emitted
only when it is already in the facts list, and a tail page is the word
`tail`. `family` is 17 of `route`'s 40, `source` 7, `market` 3. Airline
slugs only occur on the hub, so the series in use stay near
17 × 4 × 5 × 3 per airline site and (17 + 57) × 5 × 3 on the hub.

**Budget: `engine` 5 values, closed**, on `source:search` alone, so it
multiplies the search series and no other. Sized before it shipped: over the
week to 12 Dec 2026, `starlink.landing` held 227 series by
`tenant,family,page,market,source`, 121 of them `source:search`. The most
`engine` can make of those is 121 × 5 = 605 (+484), and in practice far fewer,
since a page that draws a search click or two a week draws it from one engine.
A `sum` over `source:search` without `engine` reads exactly as it did before.

Search landings a day, by engine, per site:

```
sum:starlink.landing{source:search} by {tenant,engine}.as_count().rollup(sum, 86400)
```

Which pages lost clicks from one engine (here Google, on Alaska's site):

```
sum:starlink.landing{tenant:as AND source:search AND engine:google} by {family,page}.as_count().rollup(sum, 86400)
```

Search landings from before `engine` shipped carry none, and read as `N/A`
when grouped by it.

Clicked arrivals per hub airline page, a day:

```
sum:starlink.landing{tenant:all AND family:/airlines AND NOT source:other} by {page}.as_count().rollup(sum, 86400)
```

Address-bar arrivals a day (`source:opensearch`), one per search that ended
on a page: the `/check-flight?q=` hop is a 302, never a landing, and its
in-place answer for text that is no flight is a 200 on `/check-flight` (page
`index`). Browsers fetching the search description, the step before any
such search, are `http.request{route:/opensearch.xml}`:

```
sum:starlink.landing{source:opensearch} by {tenant}.as_count().rollup(sum, 86400)
sum:starlink.http.request{route:/opensearch.xml AND client_class:browser} by {tenant}.as_count().rollup(sum, 86400)
```

Clicks on the extension's badge a day (`source:extension`), by site. The
badge links only United's and Alaska's flight pages, the two sites with one,
so the series lives under `family:/check-flight` on those tenants; `page`
says whether the click opened a dated or an undated page:

```
sum:starlink.landing{source:extension} by {tenant,page}.as_count().rollup(sum, 86400)
```

The same total from `http.request`, to check one against the other:

```
sum:starlink.http.request{client_class:browser AND method:get AND status_code:200 AND preload:none AND (visit_source:search OR visit_source:assistant OR visit_source:mcp-link OR visit_source:extension-link OR visit_source:opensearch OR visit_source:social*) AND NOT route:/api* AND NOT route:/static AND NOT route:unmatched AND NOT route:/cal AND NOT route:/feed.xml AND NOT route:/robots.txt AND NOT route:/sitemap.xml AND NOT route:/llms.txt AND NOT route:/badge.svg AND NOT route:/data/starlink-tails.csv AND NOT route:/.well-known/mcp-registry-auth} by {tenant}.as_count().rollup(sum, 86400)
```

Requests from before this counter shipped have no `starlink.landing`.

### Referring site (`starlink.landing.referrer`)

`source:other` on `starlink.landing` is an arrival from a site no list names,
or a cross-site click that carried no referrer at all. It held no host, so the
outside sites behind it could not be named. `starlink.landing.referrer` counts
each such landing once more, with `referrer`
(`classifyReferringSite`, `src/observability/metrics.ts`):

| Value | Meaning |
|---|---|
| a registrable domain | The Referer's (else the Origin's) host cut to the name its owner registered: `forum.example.co.uk` reads `example.co.uk`, `someone.github.io` stays itself. Never a subdomain, path or query |
| `android/<package>` | An Android app's referrer, which names its package where a site names a host |
| `none` | No Referer and no Origin: the other site withheld it (`rel="noreferrer"`, a no-referrer policy, or a redirect that set one). Our own sites sent none here before their links carried our origin; a click from one now reads as that site's domain |
| `utm` | No referrer, only a `utm_source` that names nobody the visit-source lists know |
| `ip`, `invalid` | A bare address, or a Referer that is no http(s) address with a host |
| `unlisted` | A domain seen once so far, or one past the slots |

A domain takes one of 20 slots per process on its second arrival, so a one-off
or forged Referer never holds one; once 20 are held, every new domain reads
`unlisted` until the next start. Which sites send people to United's fleet list:

```
sum:starlink.landing.referrer{tenant:ua AND family:/fleet AND page:index AND market:home} by {referrer}.as_count()
```

Its total equals `starlink.landing{source:other}` over the same tags.

Two fixed words say what kind of arrival it was. `dest` is the browser's
Sec-Fetch-Dest: `document` for a click or a typed address, `iframe` for a
page that loads ours in a frame (our pages refuse frames, so that visitor
saw nothing), `empty` for a script's `fetch()`, `none` when the header is
absent. `activated` is `yes` when Sec-Fetch-User says a person's click or
keypress started the navigation. A site whose arrivals read
`dest:document activated:yes` sends people; one reading `iframe` or `empty`
loads the page without showing it, which is why most such arrivals send no
`fleet_page.view`.

### Rate-limit log

Each 429 also writes a `warn` line, message `rate limited`, carrying the `http.rate_limited` tags plus `suppressed`. It's throttled to one line per distinct tag set per minute; `suppressed` counts the 429s folded into that line since the previous one. IPs and raw user agents are never logged.

### Asked-airline log

Which airlines readers ask about that we lack. Each flight look-up for a
carrier the asked site doesn't answer (`flight_lookup.untracked`, every
surface), and each `get_airline_starlink_status` call that names nothing held
(`reason:not_held` on the hub; any unheld name on an airline's own server),
writes one `info` line, logger `asked-airline` (`src/observability/asked-airline.ts`).
So does a person's hub check of a flight of an airline held only by its own
statement (`statementRule`: Virgin Atlantic, SAS, Aer Lingus, ZIPAIR), which
no stored row names a plane for: `kind:statement`, below.
The code space is open (any two letters), so it is a log attribute, never a
metric tag. `data` holds:

| Key | Values |
|---|---|
| `kind` | `flight` (a flight number), `status` (the airline-status tool) or `statement` (a statement airline's flight, people only) |
| `flight`, `outcome` | `statement` only: the canonical number answered (`SAS909` and `sk 0909` typed are both `SK909`; never the raw input), and `flight.lookup_result`'s outcome for it: `no_data` is the hub's "depends on the aircraft", `type_yes` / `type_no` an answer from the type sent, `predicted` one from the route sent |
| `code` | `statement`: the airline's IATA code (`VS`, `SK`, `EI`, `ZG`). `flight` only: the designator typed, three letters as ICAO (`DAL`), else two characters as IATA (`DY`, `3K`); `unparsed` when the input isn't a flight number's shape. Never the number or the raw input. An ICAO code the hub reads (`SWA`, `UAE`: `hubDesignators`) stays as typed here, though the hub answers it with that airline's card |
| `shape` | only with `code:unparsed`: what the input looked like, `number_only` (`1736`), `code_only` (`DL`, `SWA`), `too_long` (a code and five digits or more), `word_number` (four letters or more then digits, as `Emirates 215`), `words` (letters alone) or `other` (`classifyUnparsedShape`). Never the input itself |
| `name` | `status` only: the name asked, lowercased, letters, digits and `space - ' & .` only, a run of four or more digits as `#`, at most 40 characters; `blank` (empty after cleaning, or holding an `@` or a domain such as `example.com`) or `non_string` |
| `route` | `check_flight`, `check_any_flight`, `predict_flight` or `mcp` |
| `site` | the tenant or MCP scope asked: `UA`, `HA`, `AS`, `QR`, … or `ALL` (the hub) |
| `asker` | `people` (our own page or our store extension; a script can forge either), `unsure` (a browser's agent off our pages: the API opened directly, another site, a script dressed as a browser), `assistant` (an MCP client other than a bot), `robot` (named crawlers, bare scripts, our own live check, an MCP call with no or a bot agent) |
| `caller`, `client_class` | the words behind `asker`: `classifyLookupCaller` and `classifyRequest`, or `mcp` and `classifyMcpClient` |

No address, agent or other query text is kept. A process writes at most 120
lines a minute; past that it counts what it left out and says so once, in a
`warn` line from the same logger the next minute it writes (the metric still
counts every ask). Logs keep 15 days.

Read a week back by site and airline, people and robots apart (Datadog log
analytics, or `analyze_datadog_logs`), from `now-7d`:

```
filter:        service:ua-starlink-tracker @logger:asked-airline @data.kind:*
extra_columns: @data.kind, @data.site, @data.code, @data.name, @data.asker (varchar)
SELECT "@data.site", "@data.kind", "@data.code", "@data.name", "@data.asker", count(*)
FROM logs
GROUP BY "@data.site", "@data.kind", "@data.code", "@data.name", "@data.asker"
ORDER BY count(*) DESC
```

A line says the asked site, or the asked route, lacks the code, not that we
hold nothing on it. A flight number of an airline we hold writes a line when
it is asked on another airline's site, or on a route that doesn't answer it
(the hub's `/api/check-flight` answers United only). To list only absent
airlines, add this to the filter. It holds every code in
`src/airlines/registry.ts`: each airline's `iata` and `icao`, and its
`operators` and `sharedOperators` (United's regionals among them).
`tests/asked-airline.test.ts` fails when the registry and this list differ.

```
held-codes:    -@data.code:(AF OR AFR OR AS OR ASA OR ASH OR AWI OR C5 OR EI OR EIN OR G7 OR GJS OR HA OR HAL OR OO OR QR OR QTR OR QX OR QXE OR RPA OR SAS OR SK OR SKW OR TZP OR UA OR UAL OR UCA OR VIR OR VS OR YV OR YX OR ZG OR ZW)
```

In the Log Explorer the same filter, grouped by `@data.site`, `@data.code` and
`@data.asker`, draws it.

**Most-asked statement-airline flights.** A `statement` line is written only
for `asker:people` (the hub's own form, or our store extension), from
`/api/check-any-flight` alone: the hub answer page's own load, a
`/check-trip` row and MCP calls write none, as they record no
`flight.lookup_result`. That metric counts every caller's asks and this
log only people's, so the log's total for an airline is at most the metric's.
Read a week, from `now-7d`:

```
filter:        service:ua-starlink-tracker @logger:asked-airline @data.kind:statement
extra_columns: @data.code, @data.flight, @data.outcome (varchar)
SELECT "@data.code", "@data.flight", "@data.outcome", count(*)
FROM logs
GROUP BY "@data.code", "@data.flight", "@data.outcome"
ORDER BY count(*) DESC
```

Add `@data.outcome:no_data` to the filter for the asks answered "depends on
the aircraft" alone. If a handful of numbers per airline carry most of the
rows, a per-flight source for those numbers is worth a brief; if the asks
spread over many numbers, only the booking's aircraft type answers them.

### MCP answer tag

`answer` on `starlink.mcp.tool_call` is how much a call's answer said, so a
read counts empty and unknown answers per tool and caller without joining
`flight.lookup_result` by the minute. Set in `src/api/mcp-server.ts` through
`src/api/mcp-answer.ts`, normalized by `normalizeMcpAnswer`:

| Value | When |
|---|---|
| `firm` | A checked aircraft is assigned (`flight.lookup_result` `verified_yes` / `verified_no`), a published aircraft type says it (`type_yes` / `type_no`), or a search listed published Starlink departures |
| `estimate` | A percent from the flight's, the route's or the itinerary legs' own history |
| `fleet_guess` | A percent from a fleet's or a type's share: a flight number with no history (its lookup records `no_data`, but the answer prints the fleet's share), or a carrier answered by its type rule or rollout share (`predicted` / `low` from `carrierPredictionTelemetry` or the hub) |
| `unknown` | No percent and no verdict: no data on the flight or route, the live lookup failed, or the assigned aircraft is one we haven't checked ("Not sure yet") |
| `empty` | The answer is that nothing is held: a search with no Starlink departure in its window, or `get_airline_starlink_status` for an airline no entry holds (`reason:not_held`) |
| `refused` | Every `outcome:error` and `outcome:unknown_tool` call |
| `none` | A success that is no flight or route verdict: `get_fleet_stats`, `list_starlink_aircraft`, a held airline's status |

Where a tool records `flight.lookup_result`, `answer` follows the same
outcome and confidence (`mcpAnswerFromLookup`), so the two read alike; the
tools correct it only where the text says more than the outcome (the history
and fleet-share splits above, and "Not sure yet"). `predict_route_starlink`
follows the outcome alone: its headline flight reads `estimate` at high or
medium confidence and `fleet_guess` at low, even when that low figure comes
from a few departures of its own.

`called_as` is `listed` for a name on the tools list, `alias` for one the
server answered as the listed tool it plainly names (the client's own prefix
such as `Starlink_Tracker__` or `starlink-tracker:` dropped, case and
separators ignored, and then the word `starlink` ignored: `check-flight`,
`checkFlight`, `search_flights`; never when the prefix itself names a tool,
nor past 96 characters), and `unknown` for one it refused.
Aliases are answered, never listed: `tools/list` is unchanged. Each alias and
each unknown name also writes one `info` line, logger `mcp-tool-name`
(`src/api/mcp-input.ts`), with `data.name` (lowercased, letters, digits and
`_ - . : /` only, a run of three or more digits as `#`, at most 48
characters; `freeform` for a name holding a space or an `@` or longer than 96
characters, `blank` when nothing is left), `data.as` (the tool it was answered as, or `none`),
`data.suggested` (the refusal's "Did you mean", or `none`), `data.site` (the
MCP scope) and `data.client_class`. At most 60 lines a minute, the rest
counted in one `warn` line. Read the names in use from `now-7d`:

```
filter:        service:ua-starlink-tracker @logger:mcp-tool-name
SELECT "@data.name", "@data.as", "@data.client_class", count(*)
FROM logs
GROUP BY "@data.name", "@data.as", "@data.client_class"
ORDER BY count(*) DESC
```

`probe` says whether a call was a probe from an MCP directory or health
checker rather than someone's assistant, so people's calls read
`sum:starlink.mcp.tool_call{probe:none,!client_class:bot}.as_count()` with no
join by the minute. Set in `src/api/mcp-probe.ts`, normalized by
`normalizeMcpProbe`. Both rules are wrong only towards `none`: a probe can
pass as a person, a person's call is never a probe.

| Value | When |
|---|---|
| `name` | A refused tool name that says it was made up to be refused: it holds `nonexistent` (or `non-existent`), or `probe` as a word of its own (`__mcpcheckup_probe_nonexistent_tool__`, `__mcp_index_nonexistent__`). Always `outcome:unknown_tool` |
| `sweep` | One caller (address as the limiter counts it, site, `client_class`) asked six different tools, none twice, inside one minute: a directory testing every tool with empty or sample inputs. Only `client_class:other` and `unknown` are watched, since claude.ai's and ChatGPT's connectors call from a few shared addresses where several people could look like one caller. A tool asked twice ends the watch for that minute |
| `none` | Every other call |

A watched caller's counts wait until its minute settles (the sixth tool, a
repeated tool, or the minute's end), so every call of a sweep carries the
word, the first five too; those calls reach Datadog up to a minute late, and a
restart drops the few still waiting. Named assistants and `bot` are counted at
once, as before. At most 512 callers are watched at once, each holding at most
one waiting count per tool; a caller past that bound is counted `none` at
once. The address is held in memory for that minute only and never tagged or
logged. Answers, errors and the tools list are unchanged. Not tagged, since
no rule for them is safe for people: a caller asking fleet stats and the
aircraft list in one minute (a monitor at 08:00 UTC daily, and a twice-daily
trio with a refused `check_flight`), and a Claude-class caller asking fleet
stats every few hours. Series from before the deploy carry no `probe` tag at
all, so a read that spans it filters `{!probe:name,!probe:sweep}` instead.

The date tools read more than YYYY-MM-DD since the same change: a time after
the day, an unpadded or slash-separated day, a month by name, D/M/YYYY or
M/D/YYYY when one part is over 12, and today, tomorrow or yesterday at the
flight's departure airport (the planner's origin). Those answers open with a
`Date: read "…" as YYYY-MM-DD` line and count as their own tool's answer;
a date still refused counts `reason:invalid_argument`, as before.

### Route Tag Cardinality (`http.request` and friends)

There is no `KNOWN_ROUTES` allowlist any more — it was replaced by
`metricRoute()` in `src/server/app.ts`, which tags every request with the
**route table entry that matched it**, never the raw path. Bots and scrapers
hitting random URLs therefore cannot inflate cardinality: an unmatched path
tags `unmatched`, and the prefix families collapse to their prefix
(`/check-flight/UA123` → `/check-flight`, `/static/x.png` → `/static`).

That makes the `route` tag's cardinality exactly *(exact routes) + (prefix tags not already in the table) + 1 (`unmatched`)*, and
the route table is the thing to watch:

| Source | Count |
|---|---|
| Exact entries in `routes` | 38 |
| Prefix families in `prefixRoutes` | 7 (5 of which reuse an exact entry's tag) |
| `unmatched` | 1 |
| **Distinct `route` tag values** | **41** |

**Budget: keep it under 45.** The old "max 25" predates the distribution
surfaces (`/newly-equipped`, `/feed.xml`, `/badge.svg`, `/embed`,
`/install-rate`), the hub `/compare` family, and the per-airline API families,
and was already exceeded by the routes it did not list. The budget was 40
until `/opensearch.xml` took the room it left (its count is how many browsers
fetch the search description, the first step of an address-bar search); 45
again leaves room for a new URL family without a re-audit while staying well
inside a sane per-metric tag budget.

The share pictures (`/static/share/{flight|tail|airport|airline}/….png`, the
og:image of a flight, tail or airport page, or a hub airline page, and
`/static/share/replay/{year}.png`, the hangar replay's address `/fleet/replay`, and
`/static/share/pace/{day}.png`, `/install-rate` once a stated count's day is over and its count stored) are drawn per request but ride the
`/static` family and its tag, for that reason. Tell them apart with
`share_picture.request` (tags: `airline`, `kind`, `outcome`): `drawn` and
`cached` are pictures, `moved` a dated flight address answered by the undated
picture, `site_card` an address with no picture (redirected to the site's
card), `shed` a request over the process-wide drawing budget
(`SHARE_PICTURE_LIMITS` in `src/server/app.ts`), and `error` a drawing that
threw (logged; the request still gets the site's card). A rising `shed` count
means something is enumerating picture addresses.

The share control's tap beacon (`POST /static/share/tap`, body `sheet` or
`copy`) rides the same family and tag. Read it with `share.control` (tags:
`airline`, `action`): `shown` is a dated answer page served with the control
to a browser that asked for the page itself (not a robot by its agent, not a
preload); `sheet` and `copy` are taps, by how the tap was served. Taps over
`shown` is the use rate on an airline site. The hub draws its control in the
browser, so it has taps (`airline:all`) and no `shown`; set those against
`http.request{route:/api/check-any-flight,visit_source:own}`. A tap is counted
only for a POST with `Sec-Fetch-Site: same-origin` from a `client_class:browser`
agent whose body is exactly one of the two words; every other POST gets the
same empty 202 and no count. The flight, date and page are in neither the
beacon nor the metric.

"Your flights" on a homepage (the dated flights a browser checked, kept in
that browser's localStorage; `src/client/recent-checks.ts`) rides the same
family and tag with two addresses, both answered only for a `Sec-Fetch-Site:
same-origin` request from a `client_class:browser` agent. `GET
/static/recent/{FN}/{date}` returns the flight page's own headline for one
row, from the database alone: it is not counted as a flight lookup, a share
control shown or a calendar offer shown, and it makes no live aircraft lookup.
`POST /static/recent/tap` (body `shown`, `opened` or `cleared`) feeds
`recent.checks` (tags: `airline`, `action`): `shown` is a homepage that drew
the list with at least one flight, `opened` a row's link followed, `cleared`
the list emptied by its button. `opened` over `shown` is the use rate; `shown`
over homepage visits is how many visitors come back with a flight kept. The
hub's rows ask `/api/check-any-flight`, so they do appear in
`http.request{route:/api/check-any-flight,visit_source:own}`. No flight, date
or list is in the beacon or the metric, and the list itself never leaves the
browser.

What people looked at (`src/client/view-count.ts`, `src/server/view-count.ts`)
rides the same family and tag with one address, `POST /static/seen/tap`. The
page's own script sends one line once an answer is on a screen, so these two
counts do not move with where an answer is drawn (by the server, by a live
re-check, from an API call), which the request counts on `/api/check-flight`
and `/api/plan-route` do.

- `flight_answer.view` (tags: `airline`, `answer`, and `surface` on an
  answer that is not a dated one): a flight answer, body
  `answer|nodate|recent yes|no|likely|unknown|not_found`. `likely` is any
  estimate with odds, high or low; a yes on some legs is `yes`; `not_found`
  is an answer that was an error. `answer` is a dated answer and carries no
  `surface`: on an airline site the dated page, counted after its live
  re-check settles (with what the re-check drew) or when the visitor leaves
  first (with what was on the screen); on the hub (`airline:all`) each
  answered search of the form with a date. `nodate` is `surface:undated`, the
  undated flight page's verdict: the assigned departure's yes or no where it
  leads the page (`unknown` where a sooner departure is unheld), else the
  usual answer its opening prints (odds are `likely`, "no history yet"
  `unknown`). Such an `unknown` page, unless the airline
  lists the flight as cancelled, looks the departure up itself once it is on a
  screen (`src/client/next-flight.ts`) and is still one view: it is
  counted when the look-up ends, with the answer then on the screen and
  `action:looked_up` (body `nodate <kind> looked_up`), so `answer:unknown`
  there is a look-up that found no plane, a cancelled flight, a refusal, a
  failure, or a page shown only after the departure had gone; a visitor who
  leaves first is counted `unknown` with no `action`.
  How often the look-up answers:
  `sum:starlink.flight_answer.view{surface:undated,action:looked_up} by {answer}.as_count()`.
  Before the page looked anything up, every such view was `unknown`: the old
  number compares with `unknown` without `action`, plus every `looked_up` view
  whatever its answer.
  `recent` is `surface:recent`, one per "Your flights" row whose
  answer a homepage drew; a row that failed or whose date passed sends
  nothing. The dated count as it read before the two were added is
  `flight_answer.view{!surface:undated AND !surface:recent}`; the whole
  count, every answer seen, is the metric unfiltered.
  A hub answer from an airline held by its own statement about one aircraft
  type (Virgin Atlantic, SAS) or about routes (Aer Lingus) adds a third word,
  counted as the `action` tag: body `answer <kind>
  type_asked|type_entered|route_asked|route_entered`. `*_asked` is a search
  that sent no type (or not both airports), so the form opened its box under
  the answer ("It depends on the aircraft", "Route needed"); `*_entered` a
  search that carried them, whatever it answered. It rides the answer's own
  view, so the dated count is unchanged; only the step is sent, never the
  type or the airports. So
  `sum:starlink.flight_answer.view{airline:all,action:type_entered} by {answer}.as_count()`
  over `{airline:all,action:type_asked}` is how many who were asked for a
  type went on to give one, and what they were told. An answer page opened
  at its own address (a shared or bookmarked hub answer) counts no view, so
  a type entered there has no `type_asked` before it.
- `plan.view` (tags: `airline`, `via`, `found`): a plan, body
  `plan link|form found|none`. `via:link` is the planner opened at an address
  that names two airports, as a link or the homepage's route search does;
  `via:form` a search sent from the planner's form. `found` says whether it
  listed any flight. A refused or failed search, and the note that asks for
  two different airports, are no plan.
- `flight_answer.route_line` (tags: `airline`, `action`, `answer`): the one
  line under a no or odds answer on a dated flight page that links its
  route's page ("See 2 SFO → ORD flights likely to have Starlink"), body
  `next shown|opened no|odds`. `shown` is sent with the answer's own
  `flight_answer.view`, on its rules, when the answer then on the screen
  carries the line; `opened` is its link followed, once per view and on
  the same fresh-arrival rule. `answer` is what the card
  said: `no`, or `odds` (a forecast). The line is drawn only where the
  route's page lists a likely flight (70% or more, or a Starlink plane
  assigned) other than the one asked, that beats a forecast's own figure;
  so `shown` over the dated `flight_answer.view{answer:no|likely}` (no
  `surface`) is how many answers had a better flight to offer, and `opened`
  over `shown` the use rate. A dated no or odds answer on an airline site
  that drew no line says why on its own view: body
  `answer no|likely <reason>`, counted as `flight_answer.view`'s `reason`
  tag, one of `off` (the site has no route planner), `flown` (the date's
  flown panel stands in for the card), `passed` (the date is over at the
  origin), `far` (past the route board's window), `failed` (reading the
  routes threw; its log line is "Route line failed"), `no_route` (the answer
  has no route to read, or its number is leaving it), `unlisted` (the route has no flights on record),
  `none_likely` (no other flight on it is rated likely), `not_better` (some
  are, none beating the answer's own odds) or `other_route` (a no whose
  plane, found by the live re-check, flies a route the page didn't read).
  An answer that drew the line, the hub's, and the undated and recent
  surfaces carry no `reason`. So
  `sum:starlink.flight_answer.view{answer:no OR answer:likely,!surface:undated,!surface:recent} by {airline,reason}.as_count()`
  splits the dated misses by rule and site; its `reason` N/A row is the line
  shown, plus the hub.
- `fleet_page.view` (tags: `airline`, `part`, `screen`): a fleet list
  (`/fleet`) and its hangar ("Every aircraft", one square per plane), body
  `fleet|hangar narrow|wide`. `part:fleet` is the page on a screen;
  `part:hangar` is at least 100 px of the hangar's squares on a screen, sent
  once per view, after the page's own. `screen:narrow` is under 768 px, where
  the page folds the registry and the pipeline's hangar notes and last 14
  days; `wide` the rest, read when the page is first looked at. So
  `hangar` over `fleet`, per `screen`, is how many visits reach the picture.
  A jump from a type chip into a hangar block counts, as it puts the squares
  on the screen. A browser with no IntersectionObserver sends `fleet` alone.
  `part:likely` (body `likely narrow|wide`) is the pipeline's "Likely
  Starlink, not counted yet" list (United planes our flight data saw leave a
  fit line that no list names) with at least 100 px of it, or all of it, on a
  screen, once per view; folded on a phone, that is its heading. `likely`
  over `fleet` is how many visits reach the list.
- `fleet_page.step` (tags: `airline`, `action`, `screen`): what a fleet list
  visit did next, body `flchip|flcheck|flfree|flfocus|flsent|flmiss
  narrow|wide`, each word at most once a view and only on a fresh arrival,
  like `fleet_page.view` (`src/client/fleet-steps.ts`). `action:chip`
  (`flchip`) is a type chip under the count followed, to its type page or,
  on a site with none, to its block of squares; `check` (`flcheck`) the "Check
  your flight" link followed; `free` (`flfree`) the "Starlink is free for …"
  link followed (United's list alone carries those two); `focused`
  (`flfocus`) the find box taken up; `sent` (`flsent`) the box sent with
  something typed, which sends `focused` first where it went unseen;
  `missed` (`flmiss`) the page arrived as the box's answer and matched
  nothing (an empty box is no search). A followed link is a tap, a click or
  a middle click. `screen` is read as `fleet_page.view` reads it, so each
  step over `fleet_page.view{part:fleet}` on the same `screen` is the share
  of list visits that took that way on, and `missed` over `sent` how often
  the box found nothing; a box that found one thing went straight to its
  page, and one that found several lists them on the list again. A search's
  answer page is a fresh view of the list too, so it adds one
  `part:fleet` per list or miss shown. Nothing typed is read but whether the
  box is empty.
- `newly_equipped.view` (tags: `airline`, `screen`, and `part` on the likely
  list's count only): the newly-equipped log
  (`/newly-equipped`) on a screen, body `installs narrow|wide`, once per
  view on a fresh arrival, like `fleet_page.view`. An anchor link from the
  feed to one tail's row counts as a view of the log. Weekly sums, by
  `airline`, are how the log's readership is judged; the page's rows that
  left a fit line show the ferry, the day we counted the plane and the day
  our check of the airline's site first read Starlink on it. `part:likely`
  (body `loglikely narrow|wide`) is the log's "Likely Starlink, not counted
  yet" list coming on a screen, once per view: a second count of a visit
  already counted, so the log's own views are `{!part:likely}` and `likely`
  over them is how many reach the list. `via:since` (body `installs
  narrow|wide since`) is a view that came through the "since your last
  visit" line on the homepage or `/fleet`: the line links
  `/newly-equipped#since`, the log's script reads the fragment, sends the one
  word and takes the fragment out of the address, so an address copied or
  bookmarked from the log's own address bar is not counted as the line's (a
  copy of the line's link itself still carries it, and a visit by that copy
  counts as `via:since`). The page's own request never carries the
  fragment; the analytics script, which runs before the log's, may see the
  address with it, the one word "since". The beacon's word carries no date,
  no visit time and nothing the browser kept for the line. Any other view, the likely
  list's included, carries no `via`, so `{via:since}` over `{!part:likely}`
  is the share of log views the line brought; it counts taps on the line,
  not whether it brings anyone back.
- `home_page.step` (tags: `airline`, `action`, `screen`, `source`): an
  airline site's homepage before any answer, body
  `homeview|homefocus|hometyped|homesent|homedown|routefocus|routesent|routedated
  narrow|wide {arrival}`, each word at most once a view and only on a fresh
  arrival, like `fleet_page.view`. `action:shown` (`homeview`) is the page
  on a screen; `focused` (`homefocus`) its flight-number field taken up, by
  a tap, a click or a Tab; `typed` (`hometyped`) a first character in that
  field; `sent` (`homesent`) the form sent with a number in it; `scrolled`
  (`homedown`) the page scrolled half a screen, where the count and the form
  above are half gone. Where the homepage has a route search under the
  flight form (United's, and Alaska's from mid-December 2026), `route_focused` (`routefocus`) is either airport
  box taken up and `route_sent` (`routesent`) that search sent with both
  boxes filled. `route_sent` counts tries, not trips to the planner: it is
  sent on submit, before the names are read, so a search that then stops on
  a box that needs an airport chosen, or on a name the page can't place,
  still counts once. `route_dated` (`routedated`) is such a send with a day
  picked under the boxes (a day chip or the date field), sent right after
  `route_sent`: its plan arrives dated, so `route_sent` less `route_dated`
  is the undated sends. Only whether the date field is empty is read, never
  the day. Searches that reach the planner are `plan.view`'s
  `via:link` (shared with other links that name two airports). A later step sends any earlier one that went unseen, so
  `sent` never exceeds `typed` nor `typed` `focused`, nor `route_sent`
  `route_focused`. Nothing typed is read but whether a field is empty.
  `screen` is read once, when the page is first looked at, so every step
  reads over its own `shown`: `focused`/`shown` is how many start a flight
  check, `typed`/`focused` how many had a number to give, `sent`/`typed`
  how many finished, `route_sent`/`shown` how many try a route search instead,
  `scrolled`/`shown` how many read past the first screen; `shown` by
  `screen` is the phone and desktop split of home visits.
  `source` is how the visit arrived: the homepage's own request's
  `visit_source`, cut by `homeArrival` (`src/observability/landing.ts`) to
  `search | assistant | social | link | extension | opensearch | other`
  (`starlink.landing`'s `source` words, mapped the same way) or `own` (a
  click from one of this site's pages) or `direct` (`direct` or `none`: typed,
  a bookmark, an app, no signal). The server writes the word on the page
  (`data-arrival` around the flight form) and the beacon sends it back; the
  browser reads no referrer for it, and the HTML is never kept in a shared
  cache (`Cache-Control: private, no-store`), so the word is that visit's.
  `{source:search}` is a step for search arrivals alone; a line from a page
  served before the word was carries no `source`. The view beacon reads at
  most 32 bytes (the longest lines, `routefocus narrow opensearch` and
  `routedated narrow opensearch`, are 28). The hub's homepage,
  whose form answers in place, sends none.

  Reading Alaska's home route search: its steps carry `airline:alaska`
  (`sum:starlink.home_page.step{airline:alaska,action:route_sent}.as_count()`,
  over `{airline:alaska,action:shown,!source:own}` for the share of
  landings), so they never mix with United's `airline:united`. Before it,
  Alaska's homepage had a text link to the bare planner instead, whose
  plans counted as `plan.view{airline:alaska,via:form}`, about 12 a week
  in 10-16 Dec 2026, nearly all within 3 minutes of a home view; the
  search replaces that link, and its plans count as `via:link`. So a
  week's `route_sent` on Alaska is the search's own count, and
  `plan.view{airline:alaska}` before and after, by `via`, shows what it
  added over the link (sized at ~20 more plans a week, 5 to 50). The
  `form` property of Plausible's "Day chip" event reads `home-route-search`
  on both sites; Plausible keeps each site apart.

  Reading the day choice on the home route search, a test, not a sure win
  (the gain was sized at near zero to ~40 answers a week): a dated plan
  links dated flight pages, so what it should move is dated flight answers
  on United's site shortly after a home route send. Per minute, take
  `sum:starlink.home_page.step{airline:united,action:route_dated}.as_count().rollup(sum, 60)`
  (dated sends), the same with `action:route_sent` less it (undated sends),
  and `sum:starlink.flight_answer.view{airline:united,!surface:undated,!surface:recent}.as_count().rollup(sum, 60)`
  (dated answers), leaving out the dated answers in minutes :03, :04, :18,
  :19, :33, :34, :48 and :49 of each hour, the minutes of a scheduled
  browser that runs every quarter hour. For each send, count the dated answers
  in the 1–10 minutes after it against the 16–25 minutes before it: the
  window before is the same length and stands for the answers that would
  have come anyway.
  The lift per send is (after − before) over sends, read separately for
  dated and for undated sends; dated minus undated is what the day choice
  adds. Before the day choice shipped every send was undated, and that
  read stood at −0.07 ± 0.18 answers a send (mid-December 2026, read with
  those minutes left out). Read whole weeks: there are about 145 route sends
  a week. Taps on the day chips reach Plausible as the "Day chip" event from
  both the flight box and this search, so read its taps split by the `form`
  property: `home-route-search` is this search, any other value a flight box.
- `check_trip.step` (tags: `airline`, `action`): a check on the
  paste-a-booking page (`/check-trip`, every airline site and the hub, where
  `airline` is `all`), body `trip shown|read|answered`, each word at most
  once a page view however often the visitor checks again. `shown` is the
  page drawing its result for a check sent with something in the box; `read`
  that result naming at least one flight, the site's own or, on an airline
  site, another airline's that it names and leaves out; `answered` at least
  one of its rows getting an answer rather than a failure (a row with no date
  asks nothing, so never answers, and a paste of other airlines' flights
  alone has no row). An empty box sends nothing, and a page loaded
  and left unchecked sends nothing: its loads are `starlink.http.request`'s
  `route:/check-trip`. Nor does a trip that Back or a reload draws again: its
  rows are looked up anew, and nobody pressed Check. So `shown` over those loads (by `client_class:browser`,
  `visit_source:own` first) is how many visits check something, `read` over
  `shown` how often a paste is read, and `answered` over `read` how often a
  read check reaches an answer. The beacon carries the word alone: no
  pasted text, flight, date or count of flights (the page's separate
  Plausible "Trip check" event carries a bucketed count of flights). Sent without the
  fresh-arrival rule, since each word follows a press of Check. The rows
  themselves stay out of the single-flight counts: an airline site's rows ask
  `GET /static/recent/{FN}/{date}` (above), the hub's ask `GET
  /static/trip/check` with `/api/check-any-flight`'s query and body, both
  riding the `/static` family and tag and answered only for a
  `Sec-Fetch-Site: same-origin` request from a `client_class:browser`
  agent. So a pasted booking adds nothing to
  `http.request{route:/api/check-any-flight}` or to the flight lookup
  counts (`flight.lookup_result`, `flight.leg_scope`,
  `flight_lookup.untracked`, `prediction.probability`).
- `flight_answer.extension_line` (tags: `airline`, `action`): the offer
  beside a dated United answer that says the free Chrome extension marks
  United flights with Starlink in Google Flights results, with a button to
  its Chrome Web Store listing and a link to `/chrome`, body
  `ext shown|opened|about`. The offer is drawn on United's site alone (the
  published extension answers no other airline) and shown only on a screen
  `lg` or wider with a fine pointer, so phones and touch tablets never see it
  and never send it. `shown` is sent with the answer's own dated
  `flight_answer.view` (no `surface`), on its rules, when the offer is on the
  screen; `opened` is its store button followed and `about` its `/chrome`
  link followed (a click or a middle click), each once per view and on the
  same fresh-arrival rule. `opened` over `shown` is the use rate, the same
  series as when the offer was one line (16 Dec 2026 and before); installs
  are counted by the store, not here.

Once per view: sent the first time the page is visible and not a prerender;
an answer, plan or fleet list the page arrived with is not sent again on a
reload or a step back (the browser's navigation type), while each search a
visitor sends from a form is. "Your flights" rows follow the same rule:
counted on a fresh arrival at the homepage, not on its reload. Preloads and
prefetches send nothing.

Who is counted. A count needs a POST with `Sec-Fetch-Site: same-origin` from a
`client_class:browser` agent whose body is exactly one of the lines; every
other POST gets the same empty 202 and no count. The beacon is not metered:
the page limit is counted per address, which passengers on one aircraft
share, and a beacon per answer would spend their pages' budget. So:

- A plain fetch of a page or an API address counts nothing: no script runs.
  A GET of the beacon's address is a 405.
- A browser that declares itself automated (`navigator.webdriver`) sends
  nothing, and a headless browser under its stock agent is `client_class:bot`.
  That covers the team's own page draws unless they hide both.
- A script that reads our bundle for the address and the words, and writes a
  browser's agent and `Sec-Fetch-Site` by hand, is counted. So is a driven
  browser that hides that it is driven. Nothing on the server can tell either
  from a person, and no fingerprint is taken to try.

No flight, airport, date, page, address, agent or cookie is in the beacon or
the metric, and nothing about a reader is stored in the browser or on the
server.

"Tell me if this changes" on a dated flight page (`src/database/flight-notice.ts`)
rides the same family and tag with three addresses, and only while the meta
row `ALL:flight_notice_enabled` is `1`; otherwise each falls through to the
static directory and answers as it always did. `GET /static/notice/sw.js` is
the notice's service worker at a stable path (its bundle also has the usual
hashed name). `POST /static/notice/subscribe` and `/unsubscribe` answer only a
`Sec-Fetch-Site: same-origin` request from a `client_class:browser` agent on a
pinned airline host, for that host's own flight number and a date up to 330
days out. They feed `flight_notice` (tags: `airline`, `action`): `subscribed`
and `unsubscribed` are taps; `sent`, `gone` and `failed` are the sender job's
posts to a push service (`gone` removed every subscription of that browser;
`failed` is retried up to five times); `expired` counts a sender tick that
removed subscriptions whose flight had left, under `airline:all`. No flight,
date, endpoint, address or agent is in the metric, a span or a log.

"Did it have Starlink?" on a flown flight (`src/server/flown-report.ts`,
`src/database/flown-reports.ts`) rides the same family and tag with one
address, `POST /static/flown/report`, body `had|didnt {flight} {date}
{airport} {scope origin|-} {scope destination|-}`. The buttons are on a dated
page of United's and Alaska's sites, per leg, from two hours after the leg's
scheduled arrival to two weeks after it; the count of answers shows beside the
answer, marked as travellers' word. Alaska's answer card names the plane only
while `flight_assignment_log` holds the flight (a week), so on Alaska's site the
buttons and the count go after that week. A leg with twenty answers shows no
buttons. A POST gets an empty 202 when the
answer is held (`stored`, `duplicate`) and an empty 204 otherwise, and the
page thanks the traveller only on a 202. The tap is under the `page` meter,
like the dated page it works out again. It feeds `flown.report` (tags:
`airline`, `action`, `outcome`, `answer`):

- `action`: `had` or `didnt`; `other` for a POST refused before its body was read.
- `outcome`: `stored`; `duplicate` (this address already answered this leg);
  `limited` (this address made its ten taps in the last day: a tap that
  reached the page's legs counts whether or not it was stored); `full` (the
  leg holds twenty answers, or the site 500 in the last day); `closed` (the
  page names no such leg open for answers now: not yet two hours past
  arrival, past two weeks, or no leg there; a date no leg could be open on
  is turned away before the page is worked out; and a tap whose page could
  not be worked out); `invalid` (not one of the
  lines); `refused` (not a `Sec-Fetch-Site: same-origin` POST from a
  `client_class:browser` agent on United's or Alaska's site).
- `answer`: what our page said of the leg when the tap came (`yes`, `no`,
  `unsaid`), `none` where no leg was found. `stored` taps by `action` over
  `answer` is the first accuracy figure from outside our own data.

The server works the page's legs out again from the database for each tap
(no live lookup) and takes the plane, the leg and the time from that, never
from the caller. An address is the IPv4 address or IPv6 /64 the caller cannot
write (`ctx.peerIp`), kept only as a keyed hash in the process's memory and
forgotten on restart; the browser also keeps its own answers
(`flown_reports_v1` in localStorage) and shows them instead of the buttons.
A stored row holds the flight, date, leg, the plane we named, what we said,
the traveller's word and the hour: nothing about the traveller. Nothing reads
the rows but the count on the same page: no verdict, fleet count, consensus,
API or MCP answer changes with them. A forger with many addresses can move a
leg's shown count up to twenty and no further; read `stored` beside browser
page loads of past dated pages, as for the view counts.

The onboard banner's answer to a typed flight feeds `passenger.answer` (tags:
`airline`, `answer` plane|none|stale|invalid|not_tracked, `leg`
in_air|next|landed|several|none), never the flight. `answer:none` by `leg` is
why no plane was named: `next` and `landed` are a flight that isn't in the air
by our stored times (the answer then names the plane on that leg instead),
`several` more than one leg around now, `none` a flight we can name no plane
for: none stored, only an old read, or rows that disagree. Nobody but a visitor
on a Starlink address is answered, and a flight sent twice counts twice.

The onboard banner's speed check (`src/server/speed-check.ts`,
`src/client/speed-check.ts`, `src/database/speed-samples.ts`) rides the same
family and tag with three addresses: `GET /static/speed/ping` (an empty 204,
timed for the round trip), `GET /static/speed/down` (4 MiB of random bytes,
`no-store, no-transform`, with a one-use token in `X-Speed-Token`) and
`POST /static/speed/sample` (the result with that token; answers JSON
`{recorded, counts, type}`). Nothing runs until a passenger taps the banner's
button. All three answer only the banner's audience (United's site, an
address in Starlink's published list) and only a `Sec-Fetch-Site:
same-origin` request from a `client_class:browser` agent; anyone else gets
the static directory's not-found page and no payload. That keeps out
crawlers and other sites' pages, not a script on a Starlink connection that
writes those headers: the limits bound that. They count per connection (an
IPv6 /56, which one dish's clients share, or an IPv4 address; kept as a keyed
hash in memory only): a payload goes to one connection six times an hour and
to everyone together 120 times an hour (a 429 past either); a result needs
the token of a payload that same connection fetched in the last 70 seconds,
once; a plane keeps five results a day and the site 300 (both counted in the
table), and a connection five (counted in memory, so it starts over at a
restart; one dish is two connections, its IPv4 address and its IPv6 /56).
The flight is the caller's word; the plane is the server's own reading of it
from stored rows (`onboardAnswer`). It feeds `speed.check` (tags: `airline`,
`action` download|sample, `outcome`
served|stored|limited|full|expired|invalid|error, `tied` yes|no) and, per
stored result, the distributions `speed_check.down_mbps` and
`speed_check.rtt_ms` (tags: `airline`, `tied`). A stored row holds the
speeds, the hour, the airline, the plane named with its type and what our
record said of its Wi-Fi, that the address was in Starlink's list, and
phone|tablet|computer|other: never an address, a hash of one, the flight
number or the agent string. Rows go after a year (the six-hourly report
sweep). A result whose flight our schedule held no leg of when it came is
stored with no plane, and its flight number and the minute it was sent are
held apart (`speed_unplaced_flights`) for at most two days. The same
six-hourly sweep (`src/server/speed-settle.ts`) then looks for the plane in
our flight log (`flight_assignment_log`, then `flown_assignments`), with no
outside read: the leg in the air at that minute by the banner's rule, once it
has landed, its plane last seen on it close to departure and no other plane
so. It fills the row's plane, type and our answer as a send-time match would,
stamps `settled_at` (the hour) and `settled_from` (`flight_log`), and drops
the held flight. The pass looks for 40 hours; a hold past that is erased at
the top of the next sweep (and at boot), before any read that could fail, so
it is gone within the promised two days, and the row stays without a plane.
It feeds `speed.settle` (tags: `airline`, `outcome`
placed|placed_counts|full|lapsed|failed; failed: a read for one hold threw,
and the pass went on to the next). No page, feed or answer shows a figure from
these results: 4 MiB is over before a satellite link is up to speed, so they
read far too low (`SPEED_FIGURES_FROM`, null until a longer check sets its
start). From then on pages show medians only for an aircraft type with 20 tied
Starlink checks from at least five planes on at least three days in the last 30
days (its type page) and for the airline with 100 (`/is-starlink-free`); never a
plane's. Nothing proves a check ran on board, since home dishes share
Starlink's list and the flight is typed, and nothing tells senders apart, so a
few senders could sway or make up a figure; the pages say both.

To add a route, add it to `routes` (or `prefixRoutes`) in
`src/server/app.ts` — the metric tag follows automatically. If a change would
push the table past the budget, group the new URLs behind a prefix family
rather than raising the number. Pure redirects (the www aliases, `/extension`
→ `/chrome`) are answered in `dispatch` before the table and take no tag.

The MCP Server Card (`/mcp/server-card`) and the AI Catalog
(`/.well-known/ai-catalog.json`) are answered the same way, where an unmatched
path would 404, so they stay in `route:unmatched`; `starlink.mcp.discovery`
counts them apart.

The addresses page fetchers guess for a plane (`/aircraft/{tail}`,
`/tail/{tail}`, `/plane/{tail}`) are answered where an unmatched path would
404, like the IndexNow key file, so they stay in `route:unmatched`: a tail the
host can place is `status_code:301` (to its tail page) or `302` (to its row on
`/fleet`), and every other guess is the `404` it was before.

The addresses an assistant guesses for a page ride the same place and the same
tag, `route:unmatched`, each a `status_code:301` (the hub's `/check?q=`, a
`302`) in one hop to the page that already answers it, and only where that
page serves:

| Guessed address | Goes to | Where |
|---|---|---|
| `/flight/{number}[/{date}]`, `/flights/{number}[/{date}]` | `/check-flight/{number}[/{date}]` | a site with flight pages, for a flight it checks; the hub sends one to its airline's own site |
| `/route/{origin}-{destination}`, `/route/{origin}/{destination}` | `/route-planner/{origin}/{destination}` (the hub: `/routes/{origin}-{destination}`) | a pair with data on that site |
| `/airport/{code}`, `/airports/{code}` | `/routes/{code}` | a site with airport pages, for an airport with a board; never the hub |
| `/check/{number}[/{date}]` | `/check-flight/{number}[/{date}]` | as `/flight/{number}` |
| `/check` | `/check-flight` (the query kept); the hub: `/#check`, or with a typed `?q=` a `302` where its `/check-flight?q=` sends that text (the flight's page on its airline's site, or `/?flight_number=…#check`) | every site |
| a fixed page's address with punctuation after it (`/check-flight.`, `/fleet),`) | the page, the query kept | a page the site serves, as its sitemap's fixed list has it |

Every other guess under those families stays the `404` it was. So
`http.request{route:unmatched,status_code:301}` (with `302`, a tail placed on
`/fleet` or the hub's `/check?q=`) is guessed addresses that landed (tails and
pages together) and `status_code:404` the rest; neither
family has a tag of its own, and none of these addresses is in a sitemap,
llms.txt or a page.

The hub's `/route-planner` family has its tag but no planner: the bare
address is a `route:/route-planner` `301` to the home page's route
comparison (`/#hub-compare-route`), one with `?origin=`/`?destination=` a
`302` to the hub's route search (`/routes/?from=…&to=…`), and
`/route-planner/{origin}/{destination}` a `301` to `/routes/{origin}-{destination}`
where the pair has data there; anything else is the `404` it was.

Three more guesses land inside families that have a tag, so they count under
it, not under `unmatched`: the hub's pair address on an airline's site,
`/routes/{origin}-{destination}`, is a `route:/routes` `301` to
`/route-planner/{origin}/{destination}` (with a `?date=` the page shows, and
no other part of the query) where the pair has data there (else the `404`); a partner's plane that the site's `/fleet` lists as a row
(Hawaiian's Airbus jets on Alaska's) is a `302` to that row under the tag of
the address it came by (`/fleet`, `/check-flight`, or `unmatched` for
`/aircraft/{tail}`); and a spelling whose canonical address has no page
(lowercase, a trailing slash) answers as that address would, in one hop: a
pair the planner can search is the `302` to its search, and an airport with no
board, a pair nobody serves or another carrier's flight is the `404` at once,
never a `301` into it.

### Discovery lag

`starlink.discovery.lag_hours` (distribution; tags `first_source:own|sheet`,
`trigger:scheduled|ground_gap|sheet`, `fleet`, `airline`) is the number the "fastest to find new
tails" claim is judged by. One point per tail that becomes known as Starlink after our own checks
had read it as something else: the hours since that last non-Starlink reading.

- `first_source:own`: a fleet-discovery check confirmed the tail before the community sheet listed it.
  `trigger` says which check: `scheduled` (the tail's regular re-check) or `ground_gap` (a check
  pulled forward when the tail flew again after 36 hours unseen).
- `first_source:sheet`: the sheet listed a tail our checks still held as non-Starlink.

Read it three ways: the **count by `first_source`** is who got there first, **p50/p90 of the value**
is how stale our last look was when the tail turned up, and the **count by `trigger`** is whether the
ground-gap allowance finds anything. A tail never read as non-Starlink (a new delivery) emits
nothing, so the count is retrofits only.

The schedule behind it lives in `src/database/discovery-cadence.ts`. Negative tails are re-checked
on a per-family interval (3 to 28 days, by installs found per negative tail over 30 days) that
spends 90% of what the old flat 14 days did. The other 10% is a daily allowance of ground-gap
checks, for negative tails of a family being retrofitted. A third of that allowance is kept for fit
returns, tails the sheet doesn't list that its own note or United's progress sheet puts in a
Starlink fit (not one our own fit-line listing counts already); they also go first in a sweep, and
one never seen airborne since before its fit counts as silent from the first sweep on record. For a
day after a pull, an empty flight lookup is tried again in two hours rather than on the parked
tail's weekly pace (a lookup reads FR24, not united.com). The two never add up to more than the old
budget, so `starlink.vendor.request{vendor:united}` should not rise because of them.

`trigger:sheet` has a second use since the sheet sync began moving such a tail to the front of the
discovery queue (once, on its first listing; a look already due within 36 hours is left alone; at
most 10 tails a read). That changes how soon the tail is read, not this number: the point is still
emitted at the listing, from our last non-Starlink reading.

Tails the sheet's Wi-Fi column marks "SL MOD" (in the shop) or "SL unvrfd" (fit not confirmed) are
not listed and not counted. Each is looked at daily instead of on its family's interval while the
label stands, as it was when the sheet listed it (`src/database/sheet-fit-labels.ts`; at most 60
tails, past which every label is ignored and a warning is logged; a label moves at most 10 turns up
a day). These looks are on top of the
interval plan's budget, as the verifier's daily look at a disputed listing is, and under the
ceiling below.

### The united.com check ceiling

Both jobs that check united.com (the verifier and fleet discovery) claim a slot from one budget
before each check: 364 in any rolling 24 hours (`src/scripts/united-check-budget.ts`). Everything
the schedule above asks for, the ground-gap pulls and the sheet-listing move included, goes through
that claim.

While united.com refuses us, that budget is one check in any rolling 24 hours, whichever job makes
it, and the verifier takes the tail longest due, with no turn ahead for a disputed one. "Refuses" is
at least 20 checks in a row without a reading and more than six hours since the last one
(`unitedRefusesUs` in `src/database/source-health.ts`); both are kept in `meta`, so a restart
changes neither. The first reading ends it, and for a day after the last such check the ceiling is
spread evenly: a `settle` check at most every four minutes, a re-confirmation at most every eight.
Discovery goes on looking up the flights of tails still being settled, because that is how a jet
leaving its fit line is seen. A tail whose turn passed that way is due as soon as the site answers.

| Metric | Tags | Reading it |
|--------|------|------------|
| `starlink.united_check.budget_used` (gauge) | `airline` | Checks started in the last 24 hours, sampled on every tick of either job. Never above the limit, except in the first day of a refusal, while the checks made before it leave the window |
| `starlink.united_check.budget_limit` (gauge) | `airline` | The ceiling in force, so a dashboard can draw the line: 364, or 1 while united.com refuses us |
| `starlink.united_check.held` (counter) | `job:verifier\|discovery`, `class:settle\|reconfirm\|sighted`, `airline` | One per tick a job had an aircraft due and sat out. `class:reconfirm` (a settled Starlink tail looked at again) with `settle` at zero is the ceiling working. `class:sighted` (discovery only: a tail no list names yet, held on our own sightings of it on a United number) goes through the re-confirmation gate, so it rises with `reconfirm` and is no alarm either. `class:settle` (an unknown, unequipped or disputed listed tail) above zero means even new aircraft are waiting: the one to alarm on, unless `budget_limit` is 1 or was within the last day |
| `starlink.united_check.refused` (counter) | `job:verifier\|discovery`, `airline` | A check united.com turned away (`net::ERR_HTTP2_PROTOCOL_ERROR` on the page load) while it was refusing us already. It replaces that check's point in `verification.check`; it is not a `result` there, because an alarm on the share of failed checks divides by every result, and one such refusal among the few Alaska and Hawaiian checks could hide a failure of theirs. The first 20 or more failures of a refusal, a timeout, any other error, and the first failure after an answer are `verification.check{result:error}` as always. A page that loads and holds nothing we can read is there too, as always: `tail_unknown` from the verifier, `error` from discovery. `source.quiet{source:united_site}` says that the refusal goes on |
| `starlink.united_check.due_no_flight` (gauge) | `class:settle\|reconfirm`, `airline` | Aircraft due a check that the verifier cannot try, because we hold no coming flight united.com can be asked about (none stored, or only flights dated past tomorrow or with no plain flight number). Sampled on every verifier tick, zero included; a tick whose count cannot be read sends none. No check is made and none is held for them, so `held` and `vendor.request` both stay flat: read this before calling a late re-check missed. `class:settle` above zero for days is a listed or disputed aircraft we hold no such flight for: parked, or our stored schedule for it is empty. Discovery counts its own turns of the same kind in `fleet.check_skipped{reason:no_flights}` |
| `starlink.fleet.check_skipped` (counter) | `reason:no_flights\|verifier_fresh\|just_read\|same_departure\|site_refuses`, `fleet`, `airline` | A discovery turn that made no check. `verifier_fresh`: a settled tail the verifier confirmed inside its own window, put off a week. `just_read`: a tail still being settled that either job read in the last 12 hours; its next reading waits the usual 36 hours from that one, so two jobs cannot read one page twice in a minute and count it as two. The verifier counts one too when its reading is the first since a sheet listing: it sets the turn the listing moved up to where discovery's own reading would have set it. `same_departure`: a tail the sheet does not list, waiting on the second Starlink reading the two-read rule asks for, whose flight pick was still the departure the first reading looked at; put off until that flight has landed, with no check slot claimed. `site_refuses`: a tail whose flights were looked up while united.com refuses us; it is looked up again at its usual pace, and is due a check as soon as the site answers |

`starlink.vendor.request{vendor:united}` is still the count of checks, refused ones included, and means
what it meant.

### Gauges

| Metric | Description |
|--------|-------------|
| `starlink.planes.total` | Total tracked planes |
| `starlink.planes.verified_starlink` | Verified Starlink-equipped count |
| `starlink.planes.pending` | Planes pending verification |
| `starlink.data.freshness_seconds` | Age of each pipeline's newest write, tagged `job`/`dataset`, `airline`. While united.com refuses us and we ask once a day, `job:verifier,airline:united` counts from a day after the last check: 0 until the next is due, and rising if that one is late. `job:fleet_progress,airline:alaska` is the Alaska tracker ingest (daily; ages only when it fails) |
| `starlink.fleet_progress.count` | Per-segment `total`/`complete` rollups, `UA` from the progress sheets, `AS` from Alaska's newsroom tracker |
| `starlink.fleet_progress.unattributed` | `aircraft_type`, `airline`: aircraft Alaska counts as connected that we can't yet name by registration (its connected count minus our equipped listings). Persistently above 0 = manual tail attribution backlog |
| `starlink.fleet_progress.type_rule_over_chart` | `aircraft_type`, `airline`: for a type the airline calls fully connected (Alaska's E175s, Hawaiian's A321neos and A330s), roster tails beyond the connected count on the airline's own dated chart. Sent hourly with the type rule's reconcile, 0 when they agree. Above 0, the rule names no further tail of the type and a `Type rule: … is over …` warning lists the tails waiting; look at the fleet list for a new delivery or a misfiled plane. Not sent while no chart can be read (none stored, undated, past its age bound): the rule then counts as before and logs why |
| `starlink.fleet_progress.chart_rejected` | Counter. `stage` (`parse`/`store`/`sync`/`settle`/`read`), `reason`, `airline`: Alaska's chart failed its bounds (a date that is no real day, in the future or too old; a count out of range; a row that counts a type we can't place, `type_unknown`: add it to `FAMILY_CODE` in src/scripts/alaska-tracker.ts, whose comment names the two other places; two rows that count one type, `type_twice`; a type or total far from our fleet list, planes that joined it since the chart's date allowed for). At `parse` and `store` the last good chart is kept. `store` is a chart that reads well but must not replace the stored one while the pages can show that: one the pages would refuse, one dated before it (`date_backwards`), or one that adds more connected aircraft than `CHART_MAX_MONTHLY_GAIN` allows for the time between their dates (`connected_jump`: each type counted from the most any kept chart or our own list gave it, so a chart that read too low keeps no right one out), or one with no row for a type that the stored chart counts connected aircraft of and our fleet list still holds (`types_left_out`, the warning names the type; if Alaska took a finished type off on purpose, `chartLostTypeProblem` has to let that type go, or the old chart stands until it is `CHART_MAX_HEADLINE_AGE_DAYS` old; src/database/chart-bounds.ts). Its warning, `chart bounds: AS chart refused at store (…)`, gives the kept chart and the refused one type by type, each day until Alaska corrects it or the kept chart passes its age bound; at `sync` and `read` the chart is stored but leaves the headline, and our named count leads. `settle` counts beside `sync` when that refused chart also called a type "Update complete": no tail of any type is settled from it. Any value above 0 wants a look at Alaska's page and our fleet list |
| `starlink.fleet.equipped` | `airline`: the headline equipped count (5-min sweep) |
| `starlink.day_count.age_seconds` | `airline` (every enabled airline): seconds since the last write to that airline's newest row in `equipped_by_day`, which the 5-min sweep writes just before it sends this. Normally about 0; about 300 from a run that met midnight and wrote nothing. It grows only while runs go on and their writes fail. A stopped server sends no age at all: only a monitor's missing-data notice shows that. With no row stored it is the age since the epoch, so a monitor fires. A passed target's day is stated from the row written in that day's last half hour UTC (`closingCount`): an old age, or none, in that half hour means the day reads "not stored" on the pages unless a write lands before midnight. A gap earlier in the day that ends before then costs nothing |
| `starlink.day_count.days_behind` | `airline`: UTC days from the newest stored day to today's; 0 from every run that wrote today's row. No run sends in the minutes after midnight before the day's first, so a 1 comes only from a run that met midnight (its count crossed it, so it wrote nothing; or it wrote just before and sent just after) or whose write failed. Above 1, writes have failed for days. Not sent with no row |
| `starlink.day_count.yesterday_closed` | `airline`: `1` where yesterday's row was written in its last half hour UTC, so the pages can state that day's count; `0` where they will say no count was stored. The sweep also logs one line a day per process, at its first run of the day: a warning naming each airline whose day did not close, with its last write (`No count stored in the last half hour of …`), or an info line that all closed |
| `starlink.day_count.equipped` | `airline`: the count on the newest stored row, to set beside `fleet.equipped`. Alaska's row is its own list's count, not the programme figure its pages show; no Alaska page states it. Not sent with no row |
| `starlink.alaska_status.unknown_fields`, `.new_fields`, `.wifi_like_fields` | `airline:alaska`, once a day (`alaska_field_report`, src/scripts/alaska-field-report.ts): field names in Alaska's flight-status data that our reader does not use, those first seen in the last day, and those whose name reads like Wi-Fi. The names come from answers the verifier already fetched (no request of its own), are kept in the `meta` row `AS:alaska_status_fields` with when each was first seen, and are listed in the job's log lines (`alaska-fields: …`); a value is never read, stored or logged. `new_fields` above 0 after the first day, or `wifi_like_fields` above 0 at any time, wants a look: it is how a per-aircraft Wi-Fi field would first show. An object keyed by data (airports, tails, days) is one path, `name{}`, so its keys are not kept as names. The row holds at most 500 names; at 500 the job warns each day (`alaska-fields: the list holds its 500 names and keeps no new one…`), since a full row would drop the new name it exists to show. The reader itself (`src/api/alaska-status.ts`) warns once for an answer with no data node (`alaska-status {flight}/{date}: no data node; top-level keys: …; nodes: …`): key names and node types, no value, beside the `status:parse_error` count on `vendor.request{vendor:alaska}` |
| `starlink.precision.firm_call` | `airline` (United only), `window` (`14d`), `call:yes\|no`. Plane level, each hour at the start of the sheet job, whatever the sheet answers: of the clean united.com readings in the window, the share that agreed with the newest earlier confirmed reading of the same aircraft. It re-reads one aircraft and says nothing of whether that aircraft flew the flight |
| `starlink.precision.firm_call.n` | Same tags: the readings that share is of |
| `starlink.precision.firm_call.miss` | Same tags plus `cause:swap\|stale\|unattributed`. `stale` is the same aircraft reading differently. `swap` stays 0 here: a check that found another aircraft is stored with an error and is no clean reading |
| `starlink.precision.legacy_prior_pct` | `airline`, `window`: share of those calls whose earlier reading predates the tail-confirmed column |
| `starlink.precision.flight_call` | `airline`, `window`, `call`. Flight level, same hour and window: one count per check of a flight. The call is the same earlier reading, for the aircraft we expected; the outcome is what the aircraft united.com showed on the flight read as. Another aircraft with the same answer is right. Not sent while its n is 0 |
| `starlink.precision.flight_call.n` | Same tags: the checks scored. A swap-captured reading belongs to the check that found it and is not a second check |
| `starlink.precision.flight_call.miss` | Same tags plus `cause`: `swap` another aircraft with the other answer, `stale` the expected aircraft reading differently, `unattributed` a Starlink reading on a page that named no aircraft |
| `starlink.precision.flight_call.unscored` | `airline`, `window`, `cause`: checks in the window the flight level could not score, never counted as right. `no_belief` the expected aircraft had no earlier confirmed reading; `swap_no_reading` another aircraft, and no reading of it stored; `error` the check failed or its reading could not be attributed; `no_reading` a page with no provider on it |
| `starlink.precision.swap_share` | `airline`, `window`: `swap.n` over `swap.checks`. Not sent while `swap.checks` is 0 |
| `starlink.precision.swap.n` / `.swap.checks` | `airline`, `window`: checks that found another aircraft on the flight than the schedule gave, and all checks whose page named the aircraft |
| `starlink.consensus.conflicting_tails` | `airline`: tails with both a Starlink and a named other-provider read in the last 7 days (5-min sweep) |
| `starlink.consensus.disputed_tails` | `airline`: listed tails held on Starlink against a non-Starlink window by their established history (hourly reconcile) |
| `starlink.community_guide.age_seconds` | Age of a frozen community fleet guide (AF), from its own date; tags `airline`, `stale`. Not a `data.freshness_seconds` job: it ages by design, so the freshness monitors would page forever |
| `starlink.community_guide.tails` | Roster tails by what answers may still say under the aging policy; tags `airline`, `state` (`starlink_listed`, `not_starlink_current`, `not_starlink_expired`, `not_in_guide`) |
| `starlink.outlook.route_backtest.error_points` | `airline`, `source:numbers\|placed`: the rollout outlook's route months replayed once a day on a fixed sample of routes (`ROUTE_BACKTEST_SAMPLE`, src/database/outlook.ts): each month's Starlink share projected from the month before (its type mix, each type's pace) against the share its departures had, mean absolute miss in points (0–100) pooled over the sample. `numbers` finds a route's departures by the flight numbers seen only on that pair (what the outlook reads); `placed` by the draws seen on the ground at both airports. One `route-backtest` log line per route and source gives the months, the type mix and each check. Not sent while no month was checked |
| `starlink.outlook.route_backtest.checks` | `airline`, `source`: how many route months the error above pools |
| `starlink.odds_calibration.gap_points` | `airline`, `subfleet:mainline\|express\|all`, `horizon:3d\|7d\|14d\|21d`, `arm:shown\|projected`: United's unscoped flight odds replayed once a day (src/scripts/odds-calibration.ts): every ADS-B departure of the last 14 days priced as the answer would have priced it at midnight UTC that many days before its day, from the checks and draws made by then and each tail's status then; the share of them that flew a Starlink plane minus the mean odds, in points (positive: the odds ran low). Since #994 a number that the log's week held no leg of is priced from an older logged day, as its page is since #991: a change in what is scored, not in the odds served. In the first run with it (06:08 UTC on 31 Dec 2026) that was 2 to 5% of the mainline departures (`path=leg` or `pooled_legs` with `legs_at_ask=no` in the `odds-calibration-leak` lines), and mainline's gap moved by 0.1 points at most, no more than on other days. Express's rose by 0.3 to 1.0 points in the same run, and the `all` gap with it. #977, which lowered the odds of some SkyWest numbers, came between the same two runs, and the leak lines cover mainline alone, so the log can't say which did it: don't read that step as better or worse odds. `shown` is the figure served on today's fleet, after the swap pool; `projected` adds each type's last 30 days of installs as a per-plane rate carried to the departure (src/outlook/odds-ahead.ts), applied to that pooled figure, each part on its own planes and more than a week out with the pool weighted up to `SWAP_POOL_FAR_WEIGHT` by two weeks (`swapPoolWeight`, src/scripts/leg-estimate.ts), and counted to at most 21 days (`PROJECTION_HORIZON_DAYS`): the figure a dated answer two or more days out serves. Express answers don't project (`projectsOnDate`, src/scripts/starlink-predictor.ts), so Express's `projected` arm equals `shown`. One `odds-calibration` log line per subfleet, days ahead and odds band (`0-20%` … `80-100%`) gives the count, mean shown, flown and projected; one `all` line adds the Brier score of each arm; one `all` line per family of the tail that flew (`odds-calibration UA B737-MAX9 14d all …`, logged only) gives the same by type. Beside them, per mainline or Express and days ahead: `odds-calibration-split` lines split each band by the model that priced it (`path=leg`, `number` or `cold`), `odds-calibration-depth` lines by the draws behind the price (`draws=0-9`, `10-29`, `30+`), and `odds-calibration-type` lines give each priced type with 100+ departures; each adds `off_type` (departures flown by a type the price never drew), and the first two the flown share of the rest and the distinct tails. `odds-calibration-raw` lines band the mainline departures again by the odds before the swap pool (`SWAP_POOL_WEIGHT`, src/scripts/leg-estimate.ts), each with count, mean shown and flown, and an `all` line with the Brier score, so one run shows what the pool moved. `odds-calibration-ahead` lines band the mainline departures by the projected figure twice, each arm by its own figure: `arm=fixed` with the pool at `SWAP_POOL_WEIGHT` whatever the days ahead and `arm=rising` at the weight served (the `projected` arm), with the same fields as the raw lines, so one run shows what the rising weight moved. `odds-calibration-widebody` lines take the departures a widebody flew and split them by how many of the number's last seven widebody departures before the ask flew Starlink (`last7=none`, `1-2`, `3+`, `short` with fewer than seven, `any` for all), each with count, flight numbers, mean shown, dated and flown (`formatWidebodyLines`). Two `odds-calibration-labels` lines (first and last cutoff) count roster tails whose newest check, which the number model labels by, disagrees with the listing, which the flown label reads |
| `starlink.odds_calibration.departures` | `airline`, `subfleet`, `horizon`: the departures the gap above pools |
| `starlink.renumbering.kept_share` | `airline` (United and Alaska, each from its own flights; the numbers Hawaiian flies for Alaska are left out): the day an airline moves many of its flight numbers to other routes, about once a month, read from the assignment log at each build of the leg index, about every 15 minutes while flights are asked about (`readRenumbering`, src/outlook/renumbering.ts). For each day in the log that holds enough, two days ahead included: the share of its flights on a route their number had in the three days before. This is the smallest of them: about 0.99 in a normal week, and under 0.83 is a move. On the list of a route it left, a number the log has on another one since stands last and says so. For United, from then until four days after it, the odds two or more days ahead of a number that has not flown since lean to the average, and its dated page says why, and a number whose flights since are all on routes new to it is priced on those alone, flown or with a plane assigned (`drawsSinceMove`, src/scripts/starlink-predictor.ts), and its page says how few they are. That lasts for 28 days after the move (`NEW_ROUTE_DAYS`) or until the number is back on a route it had: past the log's week the day is read again, by the same test, from the legs that left the log (`lastMove`), so nothing is stored for it and this metric doesn't show it. One `renumbering UA day=…` log line, and one `renumbering AS day=…`, gives the date, `none` included, at the airline's first build after the server starts and each time it changes. Not sent while no day can be judged |
| `starlink.renumbering.judged_days` | `airline`: the days in the log that hold enough to be judged, about 7. A day needs three full days right before it, so a gap in our reads takes it down for a few days; 0 means a move would go unseen |
| `starlink.renumbering.days_since` | `airline`: whole days from the start of that date (UTC) to now, -2 or -1 while it is still to come. Sent only while the log shows one |
| `starlink.answer_record.flights` | `airline`, `outcome:right\|wrong\|unplaced_right\|unplaced_wrong\|unheard\|unclear\|late`: the yes answers that stood 24 hours before each United departure of one local date, by what then flew (src/scripts/answer-record.ts), once a day about two and a half days after the date begins. The yes is a dated flight page's own answer with no live lookup, asked every ten minutes as flights come within a day of leaving, and kept once a flight (`day_ahead_answers`, 90 days). `right`: the plane that flew, whichever it is, counts as having Starlink on the day of the count (`equippedSql`); `wrong`: it doesn't, however late the change. `unplaced_right` and `unplaced_wrong`: the same of a plane that flew under the number at that hour but was seen on the ground at neither end, so add them to `right` and `wrong`. The rest are not checked, never counted as either: `unheard` no plane heard on the flight; `unclear` planes that disagree, or one listed on a later day than it left; `late` asked under 23 hours ahead, after a server stop. The seven add up to the answers kept. One `answer-record UA day=…` log line a date carries the counts with the date (its `right` and `wrong` include the unplaced ones, which it also gives apart), its sweeps (288 on a whole UTC day) and how many asked about the whole fleet (`whole_fleet`: the backup feed misses changes to planes we don't expect). One `answer-record-type UA day=… type=…` line for each type of plane named gives its answers, how many were checked and how many were wrong, and lists the wrong ones in `flights` with the plane named and the plane that flew. A run that catches up on several dates logs each; the gauge holds the last. A warning log line names any departures nobody asked about because the server was down for over a day |
| `starlink.adsb_draws.leg_match` | `airline`, `outcome:credited\|old_route\|wrong_class\|wrong_length\|wrong_airport\|tie\|one_day_unconfirmed`: once a day with the calibration run, every ADS-B sighting of the last 90 days at a logged leg's hour (within two hours of its clock), by what the per-leg match (`legSightings`, src/scripts/starlink-predictor.ts) made of it: credited to the leg, or kept off it as flown on a route the number has since left, before the route cache held the leg for it, as a mainline plane on an Express number or the reverse, too short or too long in the air, seen on the ground at another airport, equally near two legs logged on as many days, or on a leg logged on one day that no landing on another day confirmed. A sighting at two legs' hours counts for each. One `odds calibration UA: leg sightings` log line carries the same counts |
| `starlink.adsb_draws.routes_stamped` | `airline`: route-cache pairs (`flight_routes`) one ADS-B sweep moved `last_seen_at` forward on, from draws seen on the ground at both ends whose landing has stood 20 minutes (`stampCachedRoutesFromDraws`, src/database/adsb-flight-draws.ts). Sent every 5-min sweep, 0 included, so a stall reads as zeros rather than as no data; not sent when the sweep's draw rollup failed before the stamp. The `adsb-shadow sweep` log line ends with the same count |
| `starlink.process.zombies` | `airline:all`: the server's exited children not yet reaped (5-min sweep). 0 while the image runs the server under `tini`; a climb means it is PID 1 again and every United check's orphaned Chromium helpers pile up as zombies toward the container's task limit |
| `starlink.checking_browser.dropped` | `state:dropped\|same_user\|refused`, `reason`, `airline:all`: 1 while the browser that reads other sites' pages (United's flight status, the flight-tracking pages) is started as the image's unprivileged `browser` user with a short list of environment names, 0 otherwise (5-min sweep; `src/utils/checking-browser.ts`). `state:same_user` is a machine with no such user (`reason:not_root`, `not_linux`: a laptop, CI; `no_user`): browsers run as the server's own user, as they always did there. `state:refused` is the image's user present and the switch to it failing: **no browser and no United check starts at all**, never one as root, and a plan once refused never turns into `same_user` at a recheck, so United checks, fleet discovery and the flight-tracking reads stop until it works. Its `reason`: `no_setpriv`, `no_wrapper`, `no_binary` (the image lacks a piece), `no_user_list` (as root, the user list could not be read, so whether the user is there cannot be told; worked out again ten minutes later), `preflight_failed` (the start-up check failed twice, a second time after clearing the browser user's leftovers from the temp folders when the first failed for want of a temp folder; worked out again on the first use ten minutes later), `not_taken` (a started browser or checker was found under another user: it was stopped, and nothing more starts until the server restarts). `none` while dropped. In production anything but `state:dropped` wants a look; each refusal is also an error log line `Checking browser: refused (…)` |
| `starlink.cloudflare_ranges.held` | `airline:all`, hourly: Cloudflare ranges trusted, the built-in list plus those added at run time (22 built in) |
| `starlink.cloudflare_ranges.differ` | `kind:missing\|unpublished`, `airline:all`, hourly, once a good read has been stored: `missing` counts ranges in Cloudflare's last good read that we don't trust (the rule refused them); `unpublished` counts ranges we trust that it no longer listed (kept until a person removes them: an added one from the stored row, a built-in one by a deploy; see [Market](#market-httprequest-only)). Both 0 when the lists agree |

The hourly precision step also stores its counts for United under one `meta` row (`readPrecisionScore`, src/database/precision-store.ts), with the time computed and the time of the newest check in it. Both levels compare united.com with united.com: they show how well our list keeps up with that site, not what worked on board.

The Alaska tracker ingest also counts `starlink.scraper.sync{source:alaska_tracker}` with `status:success|error|refused`; `error` means the page failed to fetch or its table no longer parses, `refused` that the newsroom refused us ([A site that refuses us](#a-site-that-refuses-us)), and the last good chart keeps serving.

A chart refused at `parse` or `store` (`chart_rejected` above) is an `error` there too. Nothing is written, so `data.freshness_seconds{job:fleet_progress,airline:alaska}` ages.

### Source health

Every outside source a job reads on a schedule keeps a record in `meta` (`<scope>:source_health.<source>`): its last good read, its last failure and that failure's kind. A good read means usable data came back. A page that loads and parses to nothing is a failure of kind `empty` or `refused`. The record lives in the database, so a restart does not reset it. The ADS-B sweep is the one exception: its last good read is taken from its own `adsb_sweeps` table (the newest sweep that observed any aircraft). Code: `src/database/source-health.ts`.

| Metric | Description |
|--------|-------------|
| `starlink.source.hours_since_success` | Gauge, 5-min sweep. Tags `source`, `airline` (`all` for a source every airline shares). Hours since that source last gave usable data; for a source that has never succeeded, hours since it was first watched |
| `starlink.source.quiet` | Gauge, same sweep and tags. `1` while the source is past its own threshold, else `0` |
| `starlink.source.hold` | Gauge, same sweep, and at each change. Tags `source:qatar_schedule\|alaska_site\|alaska_tracker`, `airline`, `reason:forbidden\|rate_limited\|challenge\|robots\|silence` (`none` while it reads). `0` while the reader reads, `1` while it is paused after a refusal or for silence, `2` once it has stopped for good ([A site that refuses us](#a-site-that-refuses-us)) |
| `starlink.source.failure` | Count. Tags `source`, `airline`, `kind:error\|timeout\|blocked\|empty\|refused\|partial`. One per failed read. `source:flight_schedule,kind:empty` includes parked tails that have no schedule, so read that pair as a rate, not as errors. While 40% or more of an airline's listed tails have nothing from their latest read, an empty read no longer takes a tail's stored flights off; the read's span then carries `flights.source_blank:true` |

Thresholds, in hours: `sheet_scrape` 6, `sheet_tabs` 6, `united_site` 6, `flight_schedule` 3, `adsb` 3, `qatar_schedule` 6, `alaska_site` 72 (its good reads come in bursts with ordinary gaps of about two days), `bts` 1488 (62 days; the file is monthly), `cloudflare_ranges` 30 (read twice a day and retried hourly, so a day's failed reads), and 72 for the daily jobs (`fleet_roster`, `alaska_tracker`, `fleet_progress`, `fleet_progress_tails`, `ship_numbers`, `faa_registry`, `sec_filings`, `starlink_geofeed`).

`sheet_tabs` is good only when the hourly sheet read read every tab. A read may hold up to two tabs it could not read (deleted upstream while listings still cite it, or failing to load, which includes an export with no `Reg #` or `WiFi` column): their stored listings stand while every other tab's new tails come in, and the read still counts for `sheet_scrape`, though a held tab's rows are not a current listing for a first-read count. Each held tab counts `starlink.sheet.tab_held{reason:vanished|failed}` on a read that was not refused and logs one error line each read, and the run counts `starlink.scraper.sync{source:sheet,status:partial}`; `sheet_tabs` fails with kind `partial`, so a hold that lasts past six hours raises the quiet notice below. A vanished tab stays held until a person sorts its tails and drops its gid from `FLEET_SHEETS` (src/utils/utils.ts). Three or more unreadable tabs at once fail the whole read (before holds, one was enough).

`starlink.sheet.changes_held` (gauge, tags `change:added|dropped`, `airline:united`) is the number of aircraft the hourly read holds for a person because the sheet added, or dropped, more than 15 within 24 hours (`SHEET_DAILY_LIMIT`, `src/database/listing-rule.ts`). It is set on every read, 0 while nothing is held, and each read that holds any also logs one error line with their registrations. Aircraft added this way are listed but not in the count; aircraft dropped this way stay as they were. The day a listing stands once its row is missing (`DROP_WAIT_SECS`) is not counted here. To let a batch through, look at it in the sheet, then set `SHEET_CHANGES_REVIEWED_THROUGH` in that file to a time after it and deploy.

`starlink.fleet.leavers_blocked_hours` (gauge, `airline:united`) is how long ago a sheet read could last take a plane out of United's total, set by each hourly read: about 0 after a read that could. A read can't while a tab is held, while it is refused, or while more than 20 of the fleet list's planes are missing from it (`SHEET_ABSENT_LIMIT`, `src/database/fleet-standing.ts`). From 24 hours on, every such read also logs one error line, `fleet total: no sheet read has been able to take a plane out …`. The first two causes raise `sheet_tabs` or `sheet_scrape` after six hours already, and so does a read that fails outright, which sends no gauge; the third had only its hourly warning.

The hourly read stores a Starlink row's sheet cells only in a plain shape: the tail a registration, the Aircraft cell a model name and the Operated By cell an operator name (letters, digits, spaces and `( ) . / -`, up to 60 characters; `src/utils/outside-text.ts`). A cell of any other shape keeps its plane listed: the row stands by its registration and the listing keeps the type and operator it had (a plane new that read takes a looked-up type, or none, and the airline's name as operator). A stored type or operator of the wrong shape is not used as that fallback. A tail cell that is no registration skips its row, as it always did. Each such cell counts `starlink.sheet.cell_dropped{field:tail|aircraft|operated_by|sheet_type}` every read, and logs one warning a process naming the tail, the tab and the value, escaped and cut to 40 characters. No real cell has had another shape (25 Nov to 6 Dec 2026), so any count is an edit to the sheet worth a look.

When a source passes its threshold the server posts one notice to `SLACK_WEBHOOK_URL`, and one more when the source returns. Without the webhook nothing is posted; the outage is still logged once at error level (`source-health: … Data source quiet …`) and shows in the gauges. A Datadog monitor that does not depend on Slack:

```
max(last_15m):max:starlink.source.quiet{*} by {source,airline} >= 1
```

Set it to notify on missing data after 30 minutes: the sweep emits every 5, so silence means the server or its jobs are down.

A list can also stand still while every read of it succeeds. When no plane has joined United's list or count for more than seven days (`getListQuietSince` in `src/database/count-date.ts`, the rule by which the pages then date the count), the server posts one notice of the same kind and one more when planes join again (`src/scripts/list-notice.ts`, every 5 minutes). Its record is `UA:list_quiet` in `meta`, and it sends `starlink.source.quiet{source:list_growth,airline:united}`, so the monitor above covers it. From October to December 2026 planes joined four days apart at most, but for one gap of eight that ended on 4 November. No other airline has one: their lists stand still for months in the ordinary way.

While a source behind an airline's pages is quiet (`sheet_scrape`, `united_site`, `flight_schedule`, `fleet_roster`, `alaska_site`, `alaska_tracker`, `qatar_schedule`), that airline's "last updated" date is held at the source's last good read.

### A site that refuses us

The readers of Qatar's and Alaska's sites name the tracker in every request (`src/utils/tracker-agent.ts`). A 401, 403, 429 or 451, a page that asks a browser to prove itself, or a robots.txt that bars the path is a refusal, and the reader then leaves that site alone (`src/database/reader-hold.ts`): no retry, no other name, no other address.

- After a refusal the reader is paused for 23 hours, or for longer if the site's `Retry-After` says so. Then it makes one try: robots.txt first, and where that allows it, one ordinary request. An answer sets it reading again.
- The third refusal in a row, with no whole day of reading between them, stops it for good. Only a person sets it going again, in the app's container: `bun run reader-hold` shows each reader's state, and `bun run reader-hold clear qatar_schedule` clears one.
- robots.txt is read once a day while a reader reads. A file that isn't there (a 401 or 403 included) or fails to load bars nothing; after a failure it is asked for again an hour later, and the last rules read stand. A 429, a 451 or a challenge page in its place is a refusal.
- A site can refuse without a word, by dropping connections. A dropped connection therefore counts as a refusal after a few in a row: six hourly Qatar reads, or Alaska flight status checks for six planes, that the site leaves unanswered pause that reader too, once they span four hours. It is then down to one try a day until one is answered. A timeout, a 5xx or a 404 counts the same, and so does a Qatar read whose every call fails, or one that is answered at first and then broken off. Silence alone never stops a reader for good.
- Until then little is asked of a silent site. A Qatar read makes a call once, not three times, after three in a row without an answer; it ends at its 15th failed call if none was answered, and at the 40th unanswered one in a row otherwise; and the read after a silent one goes no further than its first call unless that is answered. Alaska's reader waits 40 minutes between checks after the sixth silent one.
- `bun run verify-citations`, run by hand, names the tracker on these airlines' sites too, keeps to their robots.txt, and after a refusal leaves that site alone for the rest of the day.

Each refusal, a robots.txt that bars us included, logs a line that starts `reader-hold:` (a warning on a pause, an error on a stop) and says why, and counts `starlink.source.failure{kind:blocked}`; a pause for silence logs the same line and has no failure kind of its own. Each look at a robots.txt that lets us read logs an info line, so a reader's first run shows which of the two it was; Alaska's flight status reader looks at the file only once a plane is due for a check. The state is the `meta` row `ALL:reader_hold.<source>`, so a restart keeps it. A monitor on it:

```
max(last_15m):max:starlink.source.hold{*} by {source,airline} >= 1
```

What the pages say while a reader is stopped: a Qatar flight still to come is answered from a read under 36 hours old. After that its answer is not known, with the past 28 days' aircraft types beside it as low-confidence odds under the date of our last read; once those days are used up only "not known" is left. Alaska's flight status only confirms which plane flies and its type, so nothing it told us goes stale into a yes or a no: planes it had not confirmed stay unconfirmed. Alaska's own chart is shown with its date and leaves the headline count after 92 days.

### The stored day's count

`equipped_by_day` holds each airline's count once a day, written on every 5-min sweep; a passed target's day (United's 880 by 31 Dec 2026) is stated from the row written in that day's last half hour UTC. Two monitors show a miss before the pages do:

```
max(last_5m):max:starlink.day_count.age_seconds{airline:united} >= 900
max(last_1h):min:starlink.day_count.yesterday_closed{airline:united} < 1
```

The first query's threshold fires only while the sweep runs and its writes fail: the age then reads about 300, 600 and 900 after one, two and three failed writes. A stopped server or a stopped sweep sends no age, so that is seen only as missing data: set the first monitor to notify on missing data after 10 minutes (two missed sweeps, and twice its 5-minute window), so a stop at 23:25 UTC is told by 23:35, with time to restart before the day's last write. The second fires the morning after a day that did not close. A run whose counting crosses midnight writes nothing, and the row from the run before stands; that run sends an age of about 300 and 1 day behind, and nothing else records it.

Each query's leading `max(...)` is the monitor's own evaluation over its window, a setting apart from the metric's aggregation after the colon (`max`, `min`); Datadog's screen starts it at the average. Both monitors are left on Datadog's default, "Do not require a full window of data". The first rests on it: the sweep sends one point every 5 minutes, and with "Require" a 5-minute window is full only with points in at least two of its minutes, so that monitor would not be evaluated.

## Tracing

### Span Names

Background job spans:
- `scraper.update_data` - Hourly spreadsheet scrape and database update
- `flight_updater.run` - Flight data update cycle (one plane a tick). `queue.tier` says
  whose turn the plane took: `starlink` (the main queue), `moved` (in the main queue's
  place, a plane that a look-up has since found on another flight), `slow_lap`,
  `roster_lap`, `fleet` or `community`
- `flight_updater.update_tail` - Single tail number update
- `flight_updater.check_new_planes` - Check flights for newly discovered planes
- `starlink_verifier.run` - Verification batch cycle
- `starlink_verifier.verify_plane` - Single plane verification
- `fleet_sync.run` - FR24 fleet sync cycle (daily)
- `fleet_sync.fr24` - FR24 scrape operation. "FR24 <slug>: whole list, N aircraft (…), 1.1s after the page loaded" says when the list was read. "FR24 <slug> page 21.3s after the page loaded (<the wait that ran out>): page …s old, busy …" says what the page was doing when it didn't answer in time: `script` near its age is its own script, "another page on its way" with little of it is a page being replaced, "gave no numbers" is layout or a synchronous request
- `fleet_discovery.run` - Discovery batch cycle
- `fleet_discovery.verify_plane` - Single plane discovery check

HTTP spans:
- `web.request` - Every incoming HTTP request (`http.request` is dd-trace's outbound fetch span)
  - `http.url` names the kind of page asked for, never the query. A flight, plane, airport,
    airline or day keeps its name; other text reads `(text)`, and under `/check-flight/`
    `(not a flight number)`. On an address no page answered (3xx, 4xx, 5xx), only plain
    lowercase words stay beside those (`src/server/unanswered-path.ts`). From a Starlink
    address a part with a digit reads `(number)`, dates aside. `http.route`,
    `resource.name` and the metrics go by the route, not by this path

### No visitor addresses

No span, log line or metric carries a visitor's IP address or raw user agent.
`web.request` spans carry `client_class` (plus `ext_version` for the extension
and `fetch_purpose` for an assistant company's fetchers) from
`requestClientTags`, the same words the request metric uses. The tracer is
initialised with `clientIpEnabled: false` and `headerTags: []`, so neither
`DD_TRACE_CLIENT_IP_ENABLED` nor `DD_TRACE_HEADER_TAGS` can turn collection back
on. `tests/no-visitor-ips.test.ts` fails if a request's span or log line holds
the caller's address or user agent again.

### Common Tags

All spans include these tags where applicable:
- `tail_number` - Aircraft tail number
- `flight_number` - Flight number (e.g., UA123)
- `route` - Origin-destination (e.g., SFO-LAX)
- `result` - Outcome (success, error, starlink, not_starlink)
- `error` - Error flag on failures

## Local Development

### Testing Without Datadog Agent

The tracer gracefully handles missing agents. To verify the integration works:

1. Enable tracing temporarily:
   ```bash
   DD_TRACE_ENABLED=true bun run dev
   ```

2. Look for startup logs:
   ```
   dd-trace initialized (not connected to agent)
   ```

3. Check JSON logs have trace fields:
   ```json
   {
     "timestamp": "2024-01-01T00:00:00.000Z",
     "level": "info",
     "logger": "server",
     "message": "Server running at http://localhost:3000",
     "dd": {
       "trace_id": "1234567890",
       "span_id": "0987654321"
     }
   }
   ```

4. Set back to false:
   ```bash
   DD_TRACE_ENABLED=false
   ```

### Viewing Logs

Logs are written to `logs/app.log` in JSON format:

```bash
tail -f logs/app.log | jq .
```

## Usage Examples

### Adding Metrics

```typescript
import { metrics, COUNTERS } from "../observability";

// Increment a counter
metrics.increment(COUNTERS.VERIFICATION_CHECK, { result: "success" });

// Set a gauge
metrics.gauge("planes.total", 150);

// Record a histogram value
metrics.histogram("request.duration", 125);
```

### Adding Spans

```typescript
import { withSpan } from "../observability";

// Wrap async operations with tracing
async function fetchData() {
  return withSpan("my_operation.fetch", async (span) => {
    span.setTag("custom_tag", "value");
    const result = await doWork();
    span.setTag("result.count", result.length);
    return result;
  });
}

// For background jobs, use withSpan with job.type tag
async function runBackgroundJob() {
  await withSpan(
    "my_job.run",
    async (span) => {
      span.setTag("job.type", "background");
      await doWork();
      span.setTag("result", "success");
    },
    { "job.type": "background" }
  );
}
```

## Troubleshooting

### "Cannot connect to agent" Errors

This is expected when `DD_TRACE_ENABLED=true` but no agent is running. The tracer continues to work and logs traces, but they won't be sent anywhere. This is safe for local development.

### High Memory Usage

If you see memory issues with dd-trace:
1. Ensure `profiling: false` is set
2. Ensure `runtimeMetrics: false` is set
3. Consider reducing sampling rate in production

### Logs Not Showing Trace IDs

Trace IDs only appear when there's an active span. Background logs during startup won't have trace context.

### Bun Crash on Import

If Bun crashes when importing dd-trace:
1. Update Bun to v1.1.6 or later: `bun upgrade`
2. Ensure the tracer is imported first in `server.ts`
3. Check that profiling and runtimeMetrics are disabled