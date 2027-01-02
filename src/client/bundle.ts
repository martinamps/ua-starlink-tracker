/**
 * Browser scripts, bundled from src/client/entries at boot and served under
 * content-hashed /static URLs — the stylesheet's contract (see
 * registerStylesheet in app.ts): markup and script are versioned together, so
 * an immutable max-age can never serve a previous deploy's code to new markup.
 *
 * Bundling from source at boot rather than committing output means the shared
 * modules (flight-input.ts, flight-answer.ts) cannot drift from what the
 * server renders with. A build failure is fatal in production for the same
 * reason a missing stylesheet is: pages would silently lose their behavior.
 */
import path from "node:path";
import { assetArchive } from "../server/asset-archive";
import { browserAirportCodes, codesOnRecordBeyondNames } from "../utils/airport-on-record";
import { BASE_RESPONSE_HEADERS } from "../utils/constants";

const ENTRIES = [
  "flight-search",
  "check-flight",
  // The paste-a-booking page's: it reads the text here, never on the server.
  "check-trip",
  "hub",
  "home",
  // Only on a homepage with the route search, so the others' markup is untouched.
  "home-route-search",
  "flight-day",
  "route-planner",
  // Not a page's own script: the planner fetches it when a box is first touched.
  "airport-picker",
  "route-board",
  "routes-map",
  "mcp",
  "fleet",
  "newly-equipped",
  "year",
  // The onboard banner's, loaded only by its markup: a visitor not on a
  // Starlink address never fetches it.
  "onboard",
  // The flight-change notice's service worker: also served at a stable path
  // (server/flight-notice.ts), since a worker's address is its identity.
  "notice-sw",
] as const;
export type ClientScript = (typeof ENTRIES)[number];

const srcByName = new Map<ClientScript, string>();
const codeByName = new Map<ClientScript, string>();
const responses = new Map<string, Response>();

async function buildAll(): Promise<void> {
  // The picker's typed-code rule, as codes alone (entries/airport-picker.ts),
  // and the airports the hub's flight box knows (entries/hub.ts).
  const define = {
    AIRPORT_CODES_ON_RECORD: JSON.stringify(codesOnRecordBeyondNames().join(" ")),
    HUB_AIRPORT_CODES: JSON.stringify(browserAirportCodes()),
  };
  for (const name of ENTRIES) {
    const result = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "entries", `${name}.ts`)],
      target: "browser",
      format: "iife",
      minify: true,
      define,
    });
    const out = result.success ? result.outputs[0] : undefined;
    if (!out) {
      const msg = `Client bundle ${name} failed: ${result.logs.map(String).join("; ")}`;
      if (process.env.NODE_ENV === "production") throw new Error(msg);
      console.error(msg);
      continue;
    }
    const code = await out.text();
    const href = `/static/${name}.${Bun.hash(code).toString(36)}.js`;
    srcByName.set(name, href);
    codeByName.set(name, code);
    assetArchive?.keep(href, code);
    responses.set(
      href,
      new Response(code, {
        headers: {
          ...BASE_RESPONSE_HEADERS,
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      })
    );
  }
}

await buildAll();

/** Fingerprinted URL for a bundle; null when its build failed (dev only). */
export function clientScriptSrc(name: ClientScript): string | null {
  return srcByName.get(name) ?? null;
}

/** The bundle served at `pathname`, or null. Tenant-agnostic like other static assets. */
export function clientScriptResponse(pathname: string): Response | null {
  return responses.get(pathname)?.clone() ?? null;
}

/** A bundle's code, for the one script served at a stable path (the notice worker). */
export function clientScriptCode(name: ClientScript): string | null {
  return codeByName.get(name) ?? null;
}
