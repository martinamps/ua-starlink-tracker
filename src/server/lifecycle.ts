/**
 * The deploy handover. Every merge starts a new container beside the old one
 * and, about five seconds later, sends the old one SIGTERM. Two gaps dropped
 * requests there (rehearsed behind Traefik, as Coolify runs it, and matched
 * against production's own start/stop log lines):
 *
 * - The proxy routed to the new container before Bun was listening, because
 *   the image declared no health check: 502s in the new server's first second.
 * - The old server exited on SIGTERM at once, while the proxy still routed to
 *   it: requests that hung until the client gave up.
 *
 * So the image's HEALTHCHECK asks HEALTH_PATH (answered here, before the app's
 * dispatch, so it adds no route tag and no request metric), and on SIGTERM the
 * server first fails that check and keeps serving for DRAIN_MS, long enough
 * for Docker to mark it unhealthy and the proxy to stop sending to it; then it
 * stops accepting, finishes what it holds, and exits. The whole stop stays
 * under Docker's default 10 s kill.
 */

export const HEALTH_PATH = "/healthz";

/** Docker marks the container unhealthy after 2 failed checks 2 s apart, and
 * Traefik applies a provider change within its 2 s throttle. */
export const DRAIN_MS = 6000;
/** Requests still running after the drain get this long before they are cut. */
export const STOP_GRACE_MS = 2000;

export interface Lifecycle {
  /** Answers the health path, or null for every other request. */
  health(req: Request): Response | null;
  readonly draining: boolean;
  /** Fail the health check from now on. Idempotent. */
  beginDrain(): void;
}

export function createLifecycle(): Lifecycle {
  let draining = false;
  return {
    health(req) {
      if (new URL(req.url).pathname !== HEALTH_PATH) return null;
      const headers = { "Content-Type": "text/plain", "Cache-Control": "no-store" };
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("method not allowed", { status: 405, headers });
      }
      return draining
        ? new Response("draining", { status: 503, headers })
        : new Response("ok", { status: 200, headers });
    },
    get draining() {
      return draining;
    },
    beginDrain() {
      draining = true;
    },
  };
}

export interface StoppableServer {
  stop(closeActiveConnections?: boolean): Promise<void> | void;
}

export interface ShutdownDeps {
  lifecycle: Lifecycle;
  server: StoppableServer;
  /** Clears job timers and closes child processes; may run during the drain. */
  release: () => Promise<void>;
  drainMs: number;
  graceMs: number;
  sleep: (ms: number) => Promise<void>;
}

/** Fail health, keep serving through the drain, then stop accepting and give
 * in-flight requests graceMs before cutting them. Resolves when it is safe to
 * exit; never waits longer than drainMs + graceMs (plus release, which runs
 * alongside the drain and is the caller's to bound). */
export async function drainAndStop(d: ShutdownDeps): Promise<void> {
  d.lifecycle.beginDrain();
  await Promise.all([d.release(), d.sleep(d.drainMs)]);
  const graceful = Promise.resolve(d.server.stop(false)).then(
    () => true,
    () => true
  );
  const finished = await Promise.race([graceful, d.sleep(d.graceMs).then(() => false)]);
  // Not awaited: on Bun 1.3.13 a forced stop neither cuts a handler that never
  // settles nor resolves, so the caller's exit is what ends such a request.
  if (!finished) Promise.resolve(d.server.stop(true)).catch(() => {});
}
