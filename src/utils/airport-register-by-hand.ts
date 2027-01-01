/**
 * Rows for the register (airport-register.ts) written by hand: airports its
 * source leaves out or gets wrong. They are read before the built file, so a
 * rebuild (scripts/build-airport-register.ts) changes nothing here.
 *
 * This is the place for an airport that needs its name, its clock and its
 * day, while its pages stay out of search as any register airport's do. The
 * three hand tables (airport-names.ts and its neighbours) give the same and
 * also open the airport's pages to search (isHandPlacedAirport in
 * airport-tz.ts), so an airport moves there only when that is wanted.
 *
 * The first seventeen are fields our flights or pages name and OurAirports
 * marks "no scheduled service", which is why the built file lacks them. Point
 * and country are OurAirports' (31 Dec 2026). Zones agree in airportsdata and
 * the timezone boundary map, except Guantanamo's.
 */
import type { RegisterRow } from "./airport-register-data";

// biome-ignore format: one airport per line keeps the table diffable
export const REGISTER_BY_HAND: Record<string, RegisterRow> = {
  AFW: ["Fort Worth", "Alliance", 32.9904, -97.3195, "US", "America/Chicago"],
  BIF: ["El Paso", "Biggs Army Airfield", 31.8495, -106.3800, "US", "America/Denver"],
  BKL: ["Cleveland", "Burke Lakefront", 41.5175, -81.6833, "US", "America/New_York"],
  BMG: ["Bloomington, Indiana", "", 39.1460, -86.6167, "US", "America/Indiana/Indianapolis"],
  CWF: ["Lake Charles", "Chennault", 30.2106, -93.1432, "US", "America/Chicago"],
  EFD: ["Houston", "Ellington", 29.6073, -95.1588, "US", "America/Chicago"],
  FFO: ["Dayton", "Wright-Patterson", 39.8261, -84.0483, "US", "America/New_York"],
  FOE: ["Topeka", "", 38.9509, -95.6636, "US", "America/Chicago"],
  HEZ: ["Natchez", "", 31.6148, -91.2973, "US", "America/Chicago"],
  LDJ: ["Linden, New Jersey", "", 40.6174, -74.2446, "US", "America/New_York"],
  MZJ: ["Marana", "Pinal Airpark", 32.5106, -111.3280, "US", "America/Phoenix"],
  // The base keeps US Eastern time: timeanddate.com says so ("in
  // synchronization with its Florida headquarters", 2011) and
  // zeitverschiebung.net files it under New York. The boundary map has Cuba's
  // zone, which reads the same but for an hour or two on the two nights a year
  // that the clocks change.
  NBW: ["Guantanamo Bay", "", 19.9065, -75.2071, "CU", "America/New_York"],
  NIP: ["Jacksonville", "Naval Air Station", 30.2358, -81.6806, "US", "America/New_York"],
  PAM: ["Tyndall Air Force Base", "", 30.0696, -85.5754, "US", "America/Chicago"],
  RDB: ["Red Dog, Alaska", "", 68.0321, -162.8990, "US", "America/Anchorage"],
  TCM: ["Tacoma", "McChord", 47.1377, -122.4760, "US", "America/Los_Angeles"],
  YIP: ["Detroit", "Willow Run", 42.2379, -83.5304, "US", "America/Detroit"],

  // The built file has these on a neighbour's clock: Abbotsford on Los
  // Angeles time, which parts from British Columbia's in winter, and Guerrero
  // Negro on that of Baja California Sur, whose border it lies north of.
  GUB: ["Guerrero Negro", "", 28.0261, -114.0240, "MX", "America/Tijuana"],
  YXX: ["Abbotsford", "", 49.0253, -122.3610, "CA", "America/Vancouver"],

  // The built file names these by the village, or by a name nobody uses:
  // Marigot, Maiquetía, "Medellín Jose Maria Córdova".
  CCS: ["Caracas", "", 10.6022, -66.9912, "VE", "America/Caracas"],
  DOM: ["Dominica", "", 15.5467, -61.3011, "DM", "America/Dominica"],
  MDE: ["Medellín", "", 6.1645, -75.4231, "CO", "America/Bogota"],
};
