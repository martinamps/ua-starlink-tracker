/**
 * HTTP request context. Wraps the database-layer ScopedReader with the
 * resolved tenant + site so route handlers receive only what they need.
 */

import type { AirlineConfig, SiteConfig, Tenant } from "../airlines/registry";
import type { Database, Scope, ScopedReader } from "../database/reader";
import { createReaderFactory } from "../database/reader";

export type { Database, Scope, ScopedReader };
export { createReaderFactory };

export interface RequestContext {
  req: Request;
  url: URL;
  /** Server-observed client IP (cf-connecting-ip). */
  ip: string;
  /** The caller's address as no header of theirs can set it (client-ip.ts
   * unforgeableIp), for caps a forger must not dodge. Set only on the
   * addresses that cap by it: the notice, flown-report and passenger-report
   * posts. */
  peerIp?: string;
  site: SiteConfig;
  tenant: Tenant;
  reader: ScopedReader;
  /** Mint a reader for a specific airline (hub endpoints that detect airline from flight-number prefix). */
  getReader: (scope: Scope) => ScopedReader;
  /** Server-observed: `ip` is in the Starlink geofeed. */
  onStarlinkIp: boolean;
  /** The flight-change notice's public key while its switch is on, else
   * null (database/flight-notice.ts). Absent where no app built the context. */
  noticeKey?: () => string | null;
  /** Travellers' answers on one flown flight, by departure airport
   * (database/flown-reports.ts). Absent where no app built the context. */
  flownReportCounts?: (
    airline: string,
    flightNumber: string,
    date: string
  ) => Map<string, { had: number; didnt: number }>;
}

export function tenantScope(tenant: Tenant): Scope {
  return tenant === "ALL" ? "ALL" : tenant.code;
}

export function tenantConfig(tenant: Tenant): AirlineConfig | null {
  return tenant === "ALL" ? null : tenant;
}
