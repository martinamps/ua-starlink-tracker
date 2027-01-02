# UA Starlink Tracker

An open-source tracker of which airline flights and aircraft have Starlink Wi-Fi. It began with United's rollout and now answers for four airlines at flight level, with a hub that compares airlines' Starlink plans.

| Site | What it covers |
|---|---|
| [unitedstarlinktracker.com](https://unitedstarlinktracker.com) | United and United Express, tail by tail |
| [alaskastarlinktracker.com](https://alaskastarlinktracker.com) | Alaska and its regional flights, with Hawaiian's Airbus jets in the total |
| [airlinestarlinktracker.com](https://airlinestarlinktracker.com) | The hub: [every airline's rollout](https://airlinestarlinktracker.com/airlines), side-by-side comparisons, and flight lookups for United, Alaska, Hawaiian and Qatar Airways, plus Aer Lingus, Virgin Atlantic, SAS and ZIPAIR from each airline's own dated statements |

All three are served by one process from one database; the site is picked by the request's host (`src/airlines/registry.ts`).

Three ways to use it:

- **In a browser** — open a site and enter a flight number and date.
- **On Google Flights** — install the [Chrome extension](https://chromewebstore.google.com/detail/google-flights-starlink-i/jjfljoifenkfdbldliakmmjhdkbhehoi), which adds Starlink badges to flight results ([details](#chrome-extension)).
- **From an AI assistant** — add `https://unitedstarlinktracker.com/mcp` as a connector in Claude, ChatGPT, Cursor or VS Code ([details](#mcp-server)).

## What it does

Live counts are on the sites, not here, because they change daily.

- **[Flight check](https://unitedstarlinktracker.com/check-flight)** — a flight number and date usually gives a firm answer once the aircraft is assigned (about two days out), and odds before that.
- **[Route planner](https://unitedstarlinktracker.com/route-planner)** — which flights on a route have Starlink, including connections that trade a little time for more connected hours.
- **[Fleet](https://unitedstarlinktracker.com/fleet)** — every aircraft by tail number, with pages for most aircraft types.
- **[Newly equipped](https://unitedstarlinktracker.com/newly-equipped)** — a log of aircraft as they are found, with an [Atom feed](https://unitedstarlinktracker.com/feed.xml).
- **[Install pace](https://unitedstarlinktracker.com/install-rate)** and **[timeline](https://unitedstarlinktracker.com/timeline)** — how fast the rollout is going against what the airline said.
- **Calendar feeds** — subscribe to one flight (`/cal/{flight}/{date}.ics`) and the event updates when we see its aircraft assigned, and stays as a final record for a year after the flight. A number that flies several legs in a day has one for each (`?origin=ORD&destination=IAD`).
- **[Embeddable badge](https://unitedstarlinktracker.com/embed)** — an SVG with the live count, for other sites.
- **[Open data](https://unitedstarlinktracker.com/methodology)** — the tail list as [CSV](https://unitedstarlinktracker.com/data/starlink-tails.csv) and JSON.

Not every site has every page: each one serves only the pages its data supports.

## Use it from your own code

Everything below is open: no key, no account, CORS enabled, rate-limited per IP. Responses are served from the database, with one exception. For a flight in the next few days, `/api/check-flight` and the `check_flight` tool may look up the aircraft on Flightradar24 as they answer. `check_flight` and `predict_flight_starlink` may also look up a flight's route there. These lookups are limited, and past the limit an answer rests on the database alone.

### MCP server

A stateless Streamable HTTP server with eight tools: `check_flight`, `predict_flight_starlink`, `plan_starlink_itinerary`, `predict_route_starlink`, `search_starlink_flights`, `get_fleet_stats`, `list_starlink_aircraft` and `get_airline_starlink_status`.

| Address | Scope |
|---|---|
| `https://unitedstarlinktracker.com/mcp` | United |
| `https://alaskastarlinktracker.com/mcp` | Alaska |
| `https://airlinestarlinktracker.com/mcp` | United, Alaska, Hawaiian and Qatar Airways; Aer Lingus, Virgin Atlantic, SAS and ZIPAIR from the airlines' own statements |

```bash
claude mcp add --transport http starlink https://unitedstarlinktracker.com/mcp
```

Open any of those addresses in a browser for setup steps for Claude, ChatGPT, Cursor and VS Code. Append `?scope=UA`, `HA`, `AS`, `QR` or `ALL` to pin or widen the scope. Only United has a per-flight history model, so itinerary planning with connections is United's; the other airlines answer per flight and per nonstop route. The United and hub servers are listed in the [official MCP registry](https://registry.modelcontextprotocol.io/) as `com.unitedstarlinktracker/starlink-tracker` and `com.airlinestarlinktracker/starlink-tracker`; their entries are in [`registry/`](registry).

### JSON API

```
GET https://unitedstarlinktracker.com/api/check-flight?flight_number=UA4680&date=YYYY-MM-DD
```

returns `{ "hasStarlink": true, "flights": [...] }`. The main endpoints are below. A bare path is served on each airline's own site (United's, Alaska's); the two written with a host are served on the hub only, and are a 404 on an airline's site.

| Endpoint | Answers |
|---|---|
| `/api/check-flight` | One flight on one date, on that site's airline |
| `https://airlinestarlinktracker.com/api/check-any-flight` | The same for any tracked airline, detected from the flight number |
| `/api/predict-flight` | Odds for a flight number before an aircraft is assigned |
| `/api/plan-route` | Itineraries between two airports, ranked by Starlink coverage (United's site) |
| `https://airlinestarlinktracker.com/api/compare-route` | Odds per airline on one route |
| `/api/routes` | Routes flown by Starlink aircraft in the current schedule window |
| `/api/data`, `/api/fleet-summary` | The equipped fleet and its totals |

Each site describes its main endpoints in OpenAPI 3.1 at `/static/openapi.json` ([United's](https://unitedstarlinktracker.com/static/openapi.json), [the hub's](https://airlinestarlinktracker.com/static/openapi.json)), for custom GPT actions, agent frameworks and API clients; `tests/openapi.test.ts` holds it to the handlers.

`/api/check-flight` and `/api/check-any-flight` accept optional `origin` and `destination` to answer one leg of a multi-leg flight number. Each site's [`/llms.txt`](https://unitedstarlinktracker.com/llms.txt) carries current examples. The answers of `check-flight`, `check-any-flight` and the MCP tool `check_flight` are pinned byte-for-byte by tests (`tests/golden/`), as are the tool definitions of United's server, and they only ever gain fields.

### Chrome extension

[`chrome-extension/`](chrome-extension) adds Starlink badges to Google Flights results. Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/google-flights-starlink-i/jjfljoifenkfdbldliakmmjhdkbhehoi); it needs no account and runs only on Google Flights.

The code in this repository answers for United, Alaska (including Hawaiian-operated flights) and Qatar Airways, and for Aer Lingus, Virgin Atlantic and SAS where the airline says the route or the aircraft type has Starlink. It separates a verified aircraft, an equipped one, a prediction and the airline's own word; its [README](chrome-extension/README.md) explains each badge. The published build can be older than this code: the [extension page](https://unitedstarlinktracker.com/chrome) says what the store version covers.

## Where the data comes from

The full account, per airline, is the [methodology page](https://unitedstarlinktracker.com/methodology) ([Alaska's](https://alaskastarlinktracker.com/methodology)). In short:

- **United** — when United.com answers, the tracker checks an aircraft against the Wi-Fi it lists for the aircraft's upcoming flight, with at most 364 scheduled checks in any 24 hours across the fleet, and 1 once the site has stopped answering. An aircraft on the Starlink list comes due for a fresh check two to four days after its last one, and waits longer when the day's checks are used up. Only that check marks an aircraft verified, and one Starlink read is not enough: it takes at least two, and more where earlier checks read another Wi-Fi system. A community-kept fleet spreadsheet is read hourly, and its Starlink entries are reports until the tracker's own check confirms or contradicts them. A reported aircraft is in the count, as "probably", when the sheet has listed it for at least a day and nothing named next speaks against it, or when the tracker's own flight data shows it leaving a Starlink installation line on a ferry flight, from a line where nearly every such departure checked by December 25, 2026 turned out to have Starlink (737 MAX 9s from Melbourne, FL: 20 of 21; 737 MAX 8s from Wichita, KS: 5 of 6), within three days of the listing, or while the sheet's own note has it being fitted at that line (only on these: Melbourne, FL for the 737 MAX 9, and Wichita, KS for the 737 MAX 8), for five days from that flight, not counting the time when neither the sheet nor united.com can be read. It is not in the count when the sheet has listed it for less than a day, or when a check of the tracker's own, made after the listing, read another Wi-Fi system or none, or when the sheet's own note says the aircraft is still being fitted, or when the community's progress sheet has it in the shop or waiting to be verified, or when the sheet listed unusually many aircraft within a day. It leaves the count when its row in the sheet no longer says Starlink, or has been missing for a day, unless the tracker's last checks read Starlink on it. An aircraft the sheet does not list yet is in the count too, as "probably", when the sheet's own note has it being fitted at one of the lines that note counts on (Melbourne's 737 MAX 9s, Wichita's 737 MAX 8s) and the tracker's own flight data shows it leaving that same line on a ferry flight: for five days from that flight at most, not counting the time when neither the sheet nor united.com can be read, until the sheet lists it or the tracker's checks settle on Starlink for it, and out at once if the sheet drops its note or a check reads another Wi-Fi system on it. The tracker's checks also cover aircraft the sheet does not list, so an aircraft can be verified and counted before the sheet lists it.
- **Alaska and Horizon** — alaskaair.com shows which aircraft flies a flight; Alaska's own newsroom tracker gives counts per aircraft type.
- **Hawaiian and Qatar Airways** — Starlink follows the aircraft type, so the answer comes from the type scheduled on the flight. Qatar publishes that about 6 days before departure.
- **Schedules and fleet lists** — [Flightradar24](https://www.flightradar24.com/), for every airline.
- **Which aircraft flew which flight** — the ADS-B feed of [adsb.fi](https://adsb.fi/), read every 5 minutes for United's fleet, with [adsb.lol](https://adsb.lol/) as a backup for the aircraft in or near the air when adsb.fi doesn't answer. The tracker uses the flight number each aircraft broadcasts to check schedule assignments, to build the flight history behind predictions, and to see whether a flight number usually changes aircraft on the way. When an aircraft without Starlink flies again after a long time on the ground, the tracker may check it for a new install sooner. It never shows the positions. adsb.lol's data is made available under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

"Equipped" has one definition in the code, `src/database/sql/equipped.ts`, which the pages, the API and the MCP server share.

## Run it

```bash
bun install
cp plane-data.sqlite.example plane-data.sqlite
bun run dev
```

The example database is a small sample, enough to boot and render. Set `DISABLE_JOBS=1` to serve without the background jobs; a flight check can still ask Flightradar24. Tests run against a snapshot:

```bash
bun run test:setup && bun run test
```

[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) covers scripts, architecture and deployment, and [CLAUDE.md](CLAUDE.md) lists the conventions a change is expected to follow. Issues and pull requests are welcome.

## Who runs it

Built and run by [@martinamps](https://x.com/martinamps), as one process on one server. Corrections are welcome as issues: a tail that is wrong on the site is a bug.

## License

MIT
