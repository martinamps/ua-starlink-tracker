import { expect } from "bun:test";

/**
 * An undated flight page's search description, which a search engine may show
 * for weeks: whole, inside the limit, and with nothing of one day's flight in
 * it (its verdict, its plane, its date, that it is cancelled).
 */
export function expectLastingDescription(said: string) {
  expect(said).toEndWith(".");
  expect(said.length).toBeLessThanOrEqual(158);
  expect(said).not.toMatch(
    /^(Yes|No|Not yet|Not so far|Planned|Likely yes|Probably|Not known yet|Not answered here|Not confirmed)\b(?! (Starlink )?history)/
  );
  expect(said).not.toMatch(
    /\bassigned [NA]\w*\d|\bN\d+[A-Z]{0,2}\b|\bcancelled\b|\d{2}:\d{2}|\b(today|tomorrow)\b/
  );
}
