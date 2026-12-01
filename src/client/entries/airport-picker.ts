import { type AirportBoxParts, attachAirportBox } from "../airport-picker";

// The codes on record that the names table lacks, set at bundle time from
// codesOnRecordBeyondNames (src/client/bundle.ts): codes only, never the
// register's names.
declare const AIRPORT_CODES_ON_RECORD: string;
const onRecord = new Set(AIRPORT_CODES_ON_RECORD.split(" "));

// Fetched by the route planner when a visitor first touches a box; the planner
// reads this back once the script has run.
(window as unknown as { attachAirportBox?: typeof attachAirportBox }).attachAirportBox = (
  parts: AirportBoxParts
) => attachAirportBox({ ...parts, onRecord: (code) => onRecord.has(code) });
