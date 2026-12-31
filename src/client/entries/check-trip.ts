/** /check-trip: the pasted booking, read in this browser (../check-trip.ts). */
import { airportReaderFrom } from "../../utils/typed-route";
import { wireCheckTrip } from "../check-trip";
import { onReady } from "../ready";

// The hand-placed airports, so only a real airport's code reads as one
// (bundle.ts, browserAirportCodes).
declare const HUB_AIRPORT_CODES: string;

onReady(() => wireCheckTrip(airportReaderFrom(HUB_AIRPORT_CODES)));
