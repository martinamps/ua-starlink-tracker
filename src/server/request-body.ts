/**
 * How much a request may post, set once where the server starts.
 *
 * Bun holds a declared Content-Length to `maxRequestBodySize` and answers 413
 * before any handler runs. A body sent with no declared length is counted
 * here as well, whatever the runtime does with the option: `sizedBodies`
 * stands before the app and reads such a body itself, up to the same limit.
 * Within it the app gets the same request with a length; past it the caller
 * is answered at once and nothing more of the body is kept. The same goes for
 * a body cut into more pieces than its size allows. The answer asks
 * for the connection to close: Bun 1.4 closes it, and Bun 1.3 does so only if
 * the caller asked too, and otherwise reads what still arrives and drops it.
 *
 * The limit is far above anything our own callers send: a tap is a few bytes,
 * a passenger report about 70, a notice sign-up at most 2,048, and an MCP
 * `initialize` or tool call a few hundred to a couple of thousand
 * (tests/request-body.test.ts builds the fullest MCP calls).
 */

import {
  type BodyOutcome,
  COUNTERS,
  type Tags,
  metrics,
  normalizeArrivalPath,
  normalizeBodyOutcome,
  normalizeHttpMethod,
  requestClientTags,
} from "../observability";
import { BASE_RESPONSE_HEADERS } from "../utils/constants";
import { createLogThrottle } from "../utils/log-throttle";
import { warn } from "../utils/logger";
import { type ArrivalPath, type SocketPeer, arrivalPath } from "./client-ip";
import { CACHE, text } from "./respond";

export const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/**
 * How long a connection may pass no byte before Bun closes it, a request whose
 * answer is still being worked out included. Bun looks every four seconds, so
 * its default of 10 closed between 8 and 12: some flight answers that waited
 * for a live lookup (FR24_REQUEST_DEADLINE_MS) were never sent. 20 closes
 * between 16 and 20. What it costs is that a caller who goes quiet after an
 * answer, or halfway through a body, keeps the connection those seconds
 * longer. One who never finishes a request's head is still closed at 12.
 */
const IDLE_TIMEOUT_SEC = 20;

/**
 * Spread into every Bun.serve of this app. `development: false` keeps Bun's
 * error page, which prints source, off whatever NODE_ENV says.
 */
export const SERVE_OPTIONS = {
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  idleTimeout: IDLE_TIMEOUT_SEC,
  development: false,
} as const;

type Fetch = (req: Request, server: SocketPeer) => Response | Promise<Response>;

/**
 * The site and route a request is for, in the words http.request tags them
 * with. The guard stands before the app, so the app hands it this.
 */
export interface BodyScope {
  route: string;
  tenant: string;
  airline: string;
}

const NO_SCOPE: BodyScope = { route: "unmatched", tenant: "unknown", airline: "unknown" };

/** Who sent a no-length request and where to, read once as it arrives. */
interface Caller {
  scope: BodyScope;
  group: ArrivalPath | "other";
  /** The same client tags http.request carries (requestClientTags). */
  client: Tags;
}

const UNREAD_CALLER: Caller = {
  scope: NO_SCOPE,
  group: "other",
  client: { client_class: "unknown" },
};

/**
 * Read before the body: once a runtime cuts a body off, the socket and its
 * address are gone. Only the arrival path is kept, never the address. A
 * fault here must not change the answer, so it leaves the caller unknown
 * (group `other`).
 */
function readCaller(
  req: Request,
  server: SocketPeer,
  scopeOf: (req: Request) => BodyScope
): Caller {
  try {
    return {
      scope: scopeOf(req),
      group: normalizeArrivalPath(arrivalPath(req, server)),
      client: requestClientTags(req, new URL(req.url)),
    };
  } catch {
    return UNREAD_CALLER;
  }
}

/** What was counted of one no-length request: enough for its log line. */
interface Settled {
  outcome: BodyOutcome;
  route: string;
  group: ArrivalPath | "other";
}

/**
 * Counts one request that states no length, once, as the guard settled it.
 * Nothing else records a refusal: it never reaches the app or http.request.
 */
function settle(req: Request, caller: Caller, outcome: BodyOutcome): Settled {
  try {
    metrics.increment(COUNTERS.HTTP_BODY_UNSIZED, {
      outcome: normalizeBodyOutcome(outcome),
      route: caller.scope.route,
      method: normalizeHttpMethod(req.method),
      tenant: caller.scope.tenant,
      airline: caller.scope.airline,
      ...caller.client,
      address_group: caller.group,
    });
  } catch {
    // Counting is best effort; the answer is not.
  }
  return { outcome, route: caller.scope.route, group: caller.group };
}

const REFUSAL_LOG_INTERVAL_MS = 60_000;
const refusalLog = createLogThrottle(REFUSAL_LOG_INTERVAL_MS);

/**
 * The answer to a refused body. `sent` is the status the caller gets when
 * that is not this answer's: a runtime that cut the body off itself has
 * already answered, and the log says what the caller saw.
 */
function refuse(
  status: 400 | 411 | 413,
  words: string,
  settled: Settled,
  sent: number = status
): Response {
  // One line a minute per reason and address group, with a count of the rest,
  // so a burst from one kind of caller can't hide another's first refusal.
  const { outcome: reason, group: address_group, route } = settled;
  const suppressed = refusalLog(`${reason}:${address_group}`, Date.now());
  if (suppressed !== null) {
    warn("request body refused", { status: sent, reason, address_group, route, suppressed });
  }
  return text(words, "text/plain", {
    status,
    cache: CACHE.noStore,
    headers: { ...BASE_RESPONSE_HEADERS, Connection: "close" },
  });
}

/** The first buffer a no-length body is copied into; it doubles as the body grows. */
const FIRST_BUFFER_BYTES = 1024;

/**
 * How finely a no-length body may be cut: BODY_FREE_PIECES pieces, and one
 * more for every BODY_PIECE_BYTES it has brought. A read costs the server the
 * same whatever it brings, so pieces are counted as well as bytes. Our own
 * callers' bodies come in one or two.
 */
export const BODY_FREE_PIECES = 16;
export const BODY_PIECE_BYTES = 1024;

/**
 * Bun 1.4 holds a no-length body to `maxRequestBodySize` too: past it, the
 * stream fails with this message and Bun answers 413 and closes on its own.
 * Bun 1.3 hands the whole body over, and the guard's own count stops it.
 */
const RUNTIME_CUT = /maxRequestBodySize/;

/**
 * The body's bytes when it ends within `max`. Past `max` it is "over", and cut
 * finer than the rule above "shredded": either way it is read no further.
 * Each piece is copied into one buffer of at most `max` bytes and let go at
 * once. A runtime may hand over a small piece as a view on a far larger
 * block, and a piece that is kept keeps its whole block.
 */
async function readWithin(
  stream: ReadableStream<Uint8Array>,
  max: number
): Promise<Uint8Array<ArrayBuffer> | "over" | "shredded" | "cut" | "broken"> {
  const reader = stream.getReader();
  let bytes = new Uint8Array(Math.min(max, FIRST_BUFFER_BYTES));
  let size = 0;
  let pieces = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = size + value.byteLength;
      pieces++;
      const stop =
        end > max ? "over" : pieces > BODY_FREE_PIECES + end / BODY_PIECE_BYTES ? "shredded" : null;
      if (stop) {
        void reader.cancel().catch(() => {});
        return stop;
      }
      if (end > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(max, Math.max(end, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size = end;
    }
  } catch (err) {
    return err instanceof Error && RUNTIME_CUT.test(err.message) ? "cut" : "broken";
  }
  return bytes.subarray(0, size);
}

export interface SizedBodiesOptions {
  max?: number;
  /** Names the site and route for the guard's count; absent, both are unknown. */
  scope?: (req: Request) => BodyScope;
}

/**
 * Wraps the server's fetch. A request with a declared length, or no body,
 * passes straight through untouched. One whose body has no declared length is
 * read here first and reaches the app only if it ended within the limits.
 * Each such request is counted once in http.body_unsized, passed or refused.
 */
export function sizedBodies(
  next: Fetch,
  { max = MAX_REQUEST_BODY_BYTES, scope = () => NO_SCOPE }: SizedBodiesOptions = {}
): Fetch {
  return (req, server) => {
    if (!req.headers.has("transfer-encoding")) return next(req, server);
    // A Host that is no host leaves a bare path here; the app answers it 400
    // before it waits on anything.
    if (!URL.canParse(req.url)) return next(req, server);
    const caller = readCaller(req, server, scope);
    const settled = (outcome: BodyOutcome) => settle(req, caller, outcome);
    // For some methods (GET, HEAD and TRACE; OPTIONS too on Bun 1.3) Bun
    // hands over no body, so one sent anyway could not be counted here. No
    // caller of ours sends one.
    if (req.body === null) return refuse(411, "Length Required", settled("bodiless"));
    return readWithin(req.body, max).then((body) => {
      if (body === "over") return refuse(413, "Payload Too Large", settled("over"));
      // A caller that states its length is never held to the piece rule.
      if (body === "shredded") return refuse(411, "Length Required", settled("shredded"));
      // Bun has answered 413 already; this answer is never sent, and is the
      // one a failed stream has always got.
      if (body === "cut") return refuse(400, "Bad Request", settled("over"), 413);
      if (body === "broken") return refuse(400, "Bad Request", settled("broken"));
      const headers = new Headers(req.headers);
      headers.delete("transfer-encoding");
      headers.set("content-length", String(body.byteLength));
      let sized: Request;
      try {
        sized = new Request(req.url, { method: req.method, headers, body });
      } catch {
        // A method the Request constructor won't build.
        return refuse(400, "Bad Request", settled("unbuildable"));
      }
      settled("passed");
      // The socket belongs to the request Bun handed over, not to its copy.
      return next(sized, { requestIP: () => server.requestIP(req) });
    });
  };
}
