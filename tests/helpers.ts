/**
 * Shared test fixtures. The snapshot schema DDL is read once on first use;
 * makeSyntheticDb() returns a fresh in-memory clone per call so write-path
 * tests never touch the shared readonly snapshot.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AIRPORT_INDEX_MIN_DEPARTURES } from "../src/api/airport-board";
import { handleMcpRequest } from "../src/api/mcp-server";
import { logFlightAssignments } from "../src/database/assignment-log";
import { migrate, openDatabase, setupTables } from "../src/database/database";
import type { Scope, ScopedReader } from "../src/database/reader";
import { instrumentDatabase } from "../src/observability/db-timing";
import type { predictFlight } from "../src/scripts/starlink-predictor";
import { sleep } from "../src/utils/sleep";

// Snapshot lives inside the checkout (gitignored) so parallel worktrees never
// truncate each other's open readonly connection via test:setup's `cp`.
// scripts/test-setup.sh derives the same path from its own location.
export const TEST_DB = join(import.meta.dir, "..", ".test-snapshot.sqlite");

/** Readonly handle on the shared snapshot; fails loud when test:setup hasn't run. */
export function openSnapshot(): Database {
  if (!existsSync(TEST_DB)) {
    throw new Error(`missing test snapshot at ${TEST_DB} — run \`bun run test:setup\``);
  }
  return new Database(TEST_DB, { readonly: true });
}

/**
 * A writable in-memory copy of the snapshot. The copy's header is set to the
 * rollback journal first: bytes 18 and 19 record WAL when the file was ever
 * left in WAL (openDatabase switches whatever it opens), and an in-memory
 * database with that header fails every statement with "unable to open
 * database file".
 */
export function snapshotInMemory(file = TEST_DB): Database {
  const src = file === TEST_DB ? openSnapshot() : new Database(file, { readonly: true });
  const bytes = src.serialize();
  src.close();
  bytes[18] = 1;
  bytes[19] = 1;
  return Database.deserialize(bytes);
}

/**
 * Closes a Playwright browser, then makes Bun collect at once. Bun 1.3.13, on
 * which GitHub's check ran until Dec 2026, closes a spawned child's pipe
 * descriptors when the child exits and a second time when the collector
 * reaches its handle, seconds later. By then the kernel may have given the same
 * numbers to a later test file's snapshot handle: every lock on it then fails
 * EBADF, SQLite reports "disk I/O error" and the pages that read it answer 500,
 * at random. Collecting here lands the second close while the numbers are still
 * nobody's. The pause between the two passes lets the finalizers queued by the
 * first one run.
 */
export async function closeBrowser(browser: { close(): Promise<void> } | undefined): Promise<void> {
  await browser?.close();
  Bun.gc(true);
  await sleep(100);
  Bun.gc(true);
}

let snapshotDdl: string[] | undefined;

function loadSnapshotDdl(): string[] {
  const src = openSnapshot();
  const rows = src
    .query(
      // NOT LIKE 'sqlite_%', not just sqlite_sequence: setupTables now runs
      // ANALYZE, which creates sqlite_stat1 — replaying any internal table's
      // DDL into :memory: throws "reserved for internal use".
      "SELECT sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"
    )
    .all() as { sql: string }[];
  src.close();
  return rows.map((r) => r.sql);
}

/** The database `build` makes, built once in a test run: each call hands out a
 * copy of its bytes, in a fiftieth of the time the schema takes to run. */
function copiesOf(build: () => Database): () => Database {
  let bytes: Uint8Array | undefined;
  return () => {
    if (!bytes) {
      const built = build();
      bytes = built.serialize();
      built.close();
    }
    return Database.deserialize(bytes);
  };
}

export const makeSyntheticDb = copiesOf(() => {
  snapshotDdl ??= loadSnapshotDdl();
  const db = new Database(":memory:");
  for (const sql of snapshotDdl) db.exec(sql);
  // Tables added since the snapshot was generated (setupTables is idempotent),
  // so a stale .test-snapshot.sqlite doesn't fail write-path tests.
  setupTables(db);
  return db;
});

const freshCopy = copiesOf(() => {
  const db = openDatabase(":memory:");
  migrate(db);
  return db;
});

/** An empty database built by the real migration alone: no snapshot, no
 * test:setup, so a test that seeds everything itself stays hermetic. Opened
 * as the server opens its own: on a bare handle Bun 1.3 keeps only the first
 * 20 statements prepared, migrate() uses those up, and every query after it is
 * prepared again on each call. The migration's own marks in `meta` carry the
 * time of the first build; only that they are there is ever read. */
export function makeFreshDb(): Database {
  const db = freshCopy();
  instrumentDatabase(db);
  return db;
}

/**
 * Makes `db` answer a read it has just answered from memory, for a test that
 * runs a job through days of ticks on a clock of its own: nearly every tick
 * finds the database as the last one left it and reads the same tables again.
 *
 * A read is given again only when nothing it can see has moved: the same SQL
 * and arguments, no row written since on this handle (SQLite's own count), and
 * the same second on SQLite's clock for a `'now'` in it. What is read after a
 * write in an open transaction is not kept, since the count would not show its
 * rollback. Anything else goes to SQLite. Rows are handed out as copies, as
 * SQLite hands them out. Only for a database that one handle holds, and not
 * across a schema change, which the count leaves out.
 */
export function rememberReads(db: Database): Database {
  const state = db.query("SELECT total_changes() AS written, unixepoch() AS second");
  const look = () => state.get() as { written: number; second: number };
  const query = db.query.bind(db) as (sql: string) => object;
  const wrapped = new WeakSet<object>();
  const copy = (rows: unknown) => (rows as object[]).map((row) => ({ ...row }));
  /** The count when last seen with no transaction open. */
  let settled = look().written;
  (db as { query: unknown }).query = (sql: string) => {
    if (!db.inTransaction) settled = look().written;
    const stmt = query(sql) as { all(...args: unknown[]): unknown };
    if (wrapped.has(stmt) || !repeatable(sql)) return stmt;
    wrapped.add(stmt);
    const read = stmt.all.bind(stmt);
    /** Answers by argument, all from one moment: cleared once it has passed. */
    const kept = new Map<string, unknown>();
    let moment = "";
    stmt.all = (...args) => {
      const { written, second } = look();
      if (!db.inTransaction) settled = written;
      if (moment !== `${written} ${second}`) {
        kept.clear();
        moment = `${written} ${second}`;
      }
      const asked = JSON.stringify(args);
      if (kept.has(asked)) return copy(kept.get(asked));
      const rows = read(...args);
      if (written === settled) kept.set(asked, copy(rows));
      return rows;
    };
    return stmt;
  };
  return db;
}

/** A plain read whose answer hangs on the rows, its arguments and the second. */
const repeatable = (sql: string) =>
  /^\s*(SELECT|WITH)\b/i.test(sql) &&
  !/\b(INSERT|UPDATE|DELETE|RANDOM|CHANGES|JULIANDAY|SUBSEC\w*)\b|%[fJ]/i.test(sql);

/**
 * A migrated database in a file, for a test that closes and reopens it.
 * Building the schema on a new file commits each of its ~390 statements by
 * itself, and every commit is an fsync: on a CI runner's disk they averaged
 * ~13 ms in one run, so a first migrate alone could pass a test's 5 s.
 * A reopen in the same process reads the OS page cache, not the platter, so
 * syncing proves nothing here.
 */
export function openFileDb(path: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA synchronous = OFF");
  migrate(db);
  return db;
}

/** The HTML from `heading` up to the next <h2>. Throws when the heading is
 * absent, so an assertion on the section can never pass on a missing one. */
export function sectionOf(html: string, heading: string): string {
  const start = html.indexOf(heading);
  if (start < 0) throw new Error(`no section headed "${heading}"`);
  const next = html.indexOf("<h2", start + heading.length);
  return html.slice(start, next < 0 ? undefined : next);
}

/**
 * A rendered page as its reader sees the text: entities decoded and the
 * no-break spaces that tie a code to its city made plain, and the breaks a
 * heading offers inside a slashed name taken out. Compare a heading
 * against this, never against the raw body: React escapes an apostrophe, so
 * "N'Djamena" or "O'Hare" in a heading would fail a raw comparison.
 */
export function readableText(html: string): string {
  return html
    .replace(/<span class="inline-block max-w-full">((?:[^<]|<wbr\/?>)*)<\/span>/g, "$1")
    .replace(/<wbr\/?>/g, "")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\u00a0/g, " ");
}

/** The attributes of the first element carrying `id`, entity-decoded. */
export function elementAttrs(html: string, id: string): Record<string, string> {
  const tag = html.match(new RegExp(`<[a-z][^>]*\\sid="${id}"[^>]*>`))?.[0];
  if (!tag) throw new Error(`no element with id="${id}"`);
  const decode = (v: string) =>
    v
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  return Object.fromEntries(
    [...tag.matchAll(/\s([\w-]+)="([^"]*)"/g)].map((m) => [m[1], decode(m[2])])
  );
}

/** JSON.parse of a <script type="application/json" id="…"> island. */
export function jsonIsland<T = Record<string, unknown>>(html: string, id: string): T {
  const body = html.match(
    new RegExp(`<script type="application/json" id="${id}"[^>]*>([\\s\\S]*?)</script>`)
  )?.[1];
  if (body === undefined) throw new Error(`no JSON island with id="${id}"`);
  return JSON.parse(body) as T;
}

/**
 * A dated answer's own sentence: the card's heading. Where the card opens on
 * each flight of the number instead, the one the page keeps for its preview
 * and for the homepage's "Your flights".
 */
export function cardHeadline(html: string): string {
  const card = html.split('id="flight-answer"')[1] ?? html;
  const heading = card.match(/<h2 class="font-display[^>]*>(.*?)<\/h2>/s)?.[1] ?? "";
  const said = card.match(/<div data-legs/)
    ? jsonIsland<{ seen: { headline: string } }>(html, "check-flight-config").seen.headline
    : heading
        .replace(/<[^>]+>/g, "")
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
  return said.replace(/\u00a0/g, " ");
}

/** The rows a card or the undated page opens with where its number covers
 * several flights: "Denver → Fort Lauderdale DEN → FLL · no plane yet About 2% chance". */
export const legRows = (html: string): string[] =>
  [...(html.match(/<div data-legs[\s\S]*?<\/ul>/)?.[0] ?? "").matchAll(/<li [\s\S]*?<\/li>/g)].map(
    ([li]) =>
      li
        .replace(/<[^>]+>/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/\s+/g, " ")
        .trim()
  );

export const utc = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// ── dispatch helpers (shared by isolation + tenant-matrix) ──────────────────

interface Dispatcher {
  dispatch(req: Request): Promise<Response>;
}

export function req(path: string, host: string, init: RequestInit = {}): Request {
  return new Request(`http://x${path}`, {
    ...init,
    headers: { Host: host, ...(init.headers as Record<string, string>) },
  });
}

export async function bodyOf(app: Dispatcher, path: string, host: string, init?: RequestInit) {
  const r = await app.dispatch(req(path, host, init));
  return { status: r.status, text: await r.text() };
}

/** bodyOf + 200 check + JSON.parse; throws (failing the test) on non-200. */
export async function jsonOf(app: Dispatcher, path: string, host: string, init?: RequestInit) {
  const { status, text } = await bodyOf(app, path, host, init);
  if (status !== 200) throw new Error(`${path} → ${status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export function mcpReq(
  host: string,
  method: string,
  params: unknown,
  opts: { query?: string; headers?: Record<string, string> } = {}
): Request {
  return req(`/mcp${opts.query ?? ""}`, host, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** mcpReq dispatch + 200 check + parsed body (JSON-RPC errors ride in 200s). */
export async function postMcp(app: Dispatcher, host: string, method: string, params?: unknown) {
  const r = await app.dispatch(mcpReq(host, method, params));
  if (r.status !== 200) throw new Error(`mcp ${method} → ${r.status}`);
  return r.json();
}

/** handleMcpRequest directly (no app, no host routing) + 200 check + parsed body. */
export async function mcpDirect(
  scope: Scope,
  getReader: (scope: Scope) => ScopedReader,
  method: string,
  params: unknown = {}
) {
  const r = await handleMcpRequest(
    mcpReq("unitedstarlinktracker.com", method, params),
    scope,
    getReader
  );
  if (r.status !== 200) throw new Error(`mcp ${method} → ${r.status}`);
  return r.json();
}

/** A tools/call body's first text block and error flag. A JSON-RPC error or
 * a result without text throws: an empty string would let every
 * not.toContain assertion pass vacuously. */
export function toolText(json: {
  error?: unknown;
  result?: { content?: { text?: unknown }[]; isError?: boolean };
}): { text: string; isError: boolean } {
  if (json.error !== undefined) {
    throw new Error(`tools/call returned a JSON-RPC error: ${JSON.stringify(json.error)}`);
  }
  const text = json.result?.content?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`tools/call result has no text content: ${JSON.stringify(json).slice(0, 300)}`);
  }
  return { text, isError: json.result?.isError === true };
}

/** An MCP initialize handshake through the app, parsed. */
export async function mcpInitialize(app: Dispatcher, host: string, query = "") {
  const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } };
  return (await app.dispatch(mcpReq(host, "initialize", params, { query }))).json();
}

/** tools/call through the app; resolves to the tool's text and error flag. */
export async function mcpTool(
  app: Dispatcher,
  host: string,
  name: string,
  args: Record<string, unknown> = {}
) {
  return toolText(await postMcp(app, host, "tools/call", { name, arguments: args }));
}

export const stubPredict = (n = 0) =>
  ((_reader: unknown, flightNumber: string) => ({
    flight_number: flightNumber,
    probability: 0.5,
    confidence: "low" as const,
    method: "fleet_prior_unknown",
    n_observations: n,
  })) as unknown as typeof predictFlight;

/**
 * Seed a starlink_planes row. The wifi literal is 'StrLnk' — the raw sheet
 * value, which is what updateDatabase and addDiscoveredStarlinkPlane write
 * (the snapshot also carries 'Starlink' from non-sheet seed rows).
 */
/** When a fixture's reading of another system was made, unless it says. A check
 * as old as its listing leaves the plane "Not confirmed" (getListedNotCounted);
 * a fixture that wants a plain no has one made since. */
const lately = () => Math.floor(Date.now() / 1000) - 3600;
const otherReadAt = (wifi: string | null) => (wifi && wifi !== "Starlink" ? lately() : null);

export function addPlane(
  db: Database,
  tail: string,
  verifiedWifi: string | null = null,
  opts: { airline?: string; aircraft?: string } = {}
): void {
  const { airline = "UA", aircraft = "Boeing 737-900" } = opts;
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES (?, 'StrLnk', '2026-01-01', ?, 'United Airlines', 'mainline', ?, ?, ?)`
  ).run(aircraft, tail, verifiedWifi, otherReadAt(verifiedWifi), airline);
}

export function addFleet(
  db: Database,
  tail: string,
  status: string | null,
  opts: {
    airline?: string;
    aircraftType?: string;
    verifiedWifi?: string | null;
    verifiedAt?: number | null;
  } = {}
): void {
  const {
    airline = "UA",
    aircraftType = "Boeing 737-900",
    verifiedWifi = null,
    verifiedAt = status === "negative" ? lately() : 1,
  } = opts;
  // Seen with the airline's newest planes, as one still in its fleet is: a plane
  // two weeks behind them has left the roster (roster.ts, LEFT_FLEET_AFTER_SEC).
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, starlink_status, verified_wifi, verified_at, airline)
     VALUES (?1, ?2, 'test', 1,
       (SELECT COALESCE(MAX(last_seen_at), 1) FROM united_fleet WHERE airline = ?6), ?3, ?4, ?5, ?6)`
  ).run(tail, aircraftType, status, verifiedWifi, verifiedAt, airline);
}

/** A shop exit as noteShopExit stores it (src/database/shop-exit.ts), on the
 * tail's roster row, with the time the sheet's listing was noted. */
export function stampShopExit(
  db: Database,
  tail: string,
  o: {
    at: number;
    station: string;
    family: string;
    listedAt: number | null;
    seenAt?: number;
    to?: string;
    flight?: string;
    airline?: string;
  }
): void {
  db.query(
    `UPDATE united_fleet SET shop_exit_at = ?, shop_exit_station = ?, shop_exit_family = ?,
       shop_exit_seen_at = ?, shop_exit_to = ?, shop_exit_flight = ?, sheet_listed_at = ?
     WHERE tail_number = ? AND airline = ?`
  ).run(
    o.at,
    o.station,
    o.family,
    o.seenAt ?? o.at - 6 * 3600,
    o.to ?? "IAH",
    o.flight ?? "UA3875",
    o.listedAt,
    tail,
    o.airline ?? "UA"
  );
}

export function addFlight(
  db: Database,
  tail: string,
  flightNumber: string,
  departureAirport: string,
  departureTimeSec: number,
  opts: { arrivalAirport?: string; airline?: string; lastUpdated?: number } = {}
): void {
  const { arrivalAirport = "EWR", airline = "UA", lastUpdated = departureTimeSec } = opts;
  db.query(
    `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    tail,
    flightNumber,
    departureAirport,
    arrivalAirport,
    departureTimeSec,
    departureTimeSec + 3 * 3600,
    lastUpdated,
    airline
  );
}

/**
 * Enough Starlink departures flown from `origin` in the history span for its
 * airport page to index (and so be linked): `tail` must be a Starlink plane.
 * Spread over two to five days back, so no local "today" count moves.
 */
export function addIndexingHistory(
  db: Database,
  tail: string,
  origin: string,
  destination: string,
  now: number,
  airline = "UA"
): void {
  for (let i = 0; i < AIRPORT_INDEX_MIN_DEPARTURES; i++) {
    const departure_time = now - (2 + (i % 4)) * 86400 + i * 600;
    logFlightAssignments(
      db,
      airline,
      tail,
      [
        {
          flight_number: `${airline}${7000 + i}`,
          departure_airport: origin,
          arrival_airport: destination,
          departure_time,
          arrival_time: departure_time + 2 * 3600,
        },
      ],
      now
    );
    db.query(
      "INSERT INTO departure_log (tail_number, airport, departed_at, airline) VALUES (?, ?, ?, ?)"
    ).run(tail, origin, departure_time, airline);
  }
}

export function addQatarRow(
  db: Database,
  flightNumber: string,
  departureTimeSec: number,
  wifiVerdict: string,
  opts: {
    departureAirport?: string;
    arrivalAirport?: string;
    flightStatus?: string;
    equipmentCode?: string;
  } = {}
): void {
  const {
    departureAirport = "DOH",
    arrivalAirport = "LHR",
    flightStatus = "Scheduled",
    // A fully fitted type: the 777-300ER and 787-8 have held-back aircraft,
    // so their answers are odds, not the plain yes these fixtures stand for.
    equipmentCode = "359",
  } = opts;
  db.query(
    `INSERT INTO qatar_schedule (flight_number, scheduled_date, departure_airport, arrival_airport, departure_time, arrival_time, equipment_code, wifi_verdict, flight_status, last_updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    flightNumber,
    new Date(departureTimeSec * 1000).toISOString().slice(0, 10),
    departureAirport,
    arrivalAirport,
    departureTimeSec,
    departureTimeSec + 7 * 3600,
    equipmentCode,
    wifiVerdict,
    flightStatus,
    departureTimeSec
  );
}

/**
 * The clock for a test that stores a chart dated `day` and reads it where a
 * chart can lead: noon of the day after (for setSystemTime). A chart leaves
 * the headline for its age alone, CHART_MAX_HEADLINE_AGE_DAYS after its date.
 * On the real clock a test of "a chart no newer than the typed fact does not
 * lead" therefore passes for nothing once the typed fact is that old: no
 * chart leads then, whatever the rule under test says.
 */
export function clockForChartDated(day: string): Date {
  return new Date(Date.parse(`${day}T12:00:00Z`) + 86400_000);
}

/**
 * The date a test gives a stored chart that must lead a typed entry, and the
 * clock to run under. The chart has to be newer than every fact typed for the
 * entry, or the typed fact stands, and no later than the clock's day, or the
 * chart's bounds refuse it. Yesterday is both until a fact is typed with
 * yesterday's or today's date: then the chart takes the day after that fact,
 * and where the real clock has not reached that day the test holds its own
 * there (`clock`, for setSystemTime). Worked out once, since a second reading
 * of the clock can fall on the other side of 00:00 UTC. A fact dated only to
 * its month ("2026-10") is led by any day of that month, as the dates compare.
 */
export function storedChartDay(
  typedDays: ReadonlyArray<string | undefined>,
  nowMs = Date.now()
): { day: string; clock: Date | null } {
  const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const newestTyped = typedDays
    .filter((d): d is string => Boolean(d))
    .sort()
    .at(-1);
  const afterTyped = !newestTyped
    ? ""
    : newestTyped.length === 7
      ? `${newestTyped}-01`
      : dayOf(Date.parse(`${newestTyped}T00:00:00Z`) + 86400_000);
  const yesterday = dayOf(nowMs - 86400_000);
  const day = afterTyped > yesterday ? afterTyped : yesterday;
  return { day, clock: day > dayOf(nowMs) ? new Date(`${day}T12:00:00Z`) : null };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A calendar day as a page prints it beside a flight: "Dec 31", and
 * "Jan 1, 2027" when the day is outside the clock's own UTC year. Spelled out
 * here and not taken from the page's formatter, so a page that drops the year
 * across a year turn, or adds one inside the year, fails. A pattern with no
 * year in it failed every test of "tomorrow" on Dec 31, where the page was
 * right. Call it after the page is drawn: it reads the clock then, unless
 * `nowMs` gives the clock the answer was drawn with.
 */
export function printedDay(isoDate: string, nowMs = Date.now()): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  if (!year || !MONTHS[month - 1] || !day) throw new Error(`printedDay: not a date: ${isoDate}`);
  const otherYear = year !== new Date(nowMs).getUTCFullYear();
  return `${MONTHS[month - 1]} ${day}${otherYear ? `, ${year}` : ""}`;
}

/** `pattern` with each `<day>` in it standing for `isoDate` as the page prints it. */
export function withDay(pattern: RegExp, isoDate: string, nowMs?: number): RegExp {
  if (!pattern.source.includes("<day>")) throw new Error("withDay: the pattern names no <day>");
  return new RegExp(pattern.source.replaceAll("<day>", printedDay(isoDate, nowMs)), pattern.flags);
}
