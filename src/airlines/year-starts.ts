/**
 * What a year page (/timeline/{YYYY}) needs that today's rows can't give: the
 * tails that stood on the list when the year began, from a copy of the database
 * saved that day, and the days a source went unread. A tail relisted since
 * carries its later date in today's rows (three of these do), so the year's
 * first frame is this list and never a read-back. A year with no entry here has
 * no page.
 */
import type { KnownAirlineCode } from "./registry";

export interface YearStart {
  /** When the copy was saved, ISO UTC. */
  savedAt: string;
  /** Tails on the list then, by fleet, space-separated. */
  regional: string;
  mainline: string;
  /** Days a listing source could not be read: what it would have listed in
   * between came in at once on `to`. */
  gaps: ReadonlyArray<{ from: string; to: string }>;
  /** The date of the milestone (rollout-facts.ts) that gives the airline's own
   * day for its first widebody flight: a flight, where our lists have only
   * the day a plane was listed. */
  widebodyMilestone: string;
}

const words = (block: string) => block.trim().replace(/\s+/g, " ");

const YEAR_STARTS: Partial<Record<KnownAirlineCode, Record<number, YearStart>>> = {
  UA: {
    2026: {
      savedAt: "2026-01-01T19:12:00Z",
      regional: words(`
      N103SY N105SY N106SY N107SY N108SY N109SY N110SY N113SY N114SY N116SY N117SY N118SY
      N119SY N120SY N121SY N122SY N124SY N125SY N127SY N128SY N130SY N131SY N134SY N135SY
      N138SY N139SY N140SY N141SY N142SY N143SY N144SY N145SY N146SY N148SY N149SY N150SY
      N151SY N152SY N153SY N154SY N156SY N157SY N160SY N161SY N162SY N163SY N164SY N165SY
      N166SY N167SY N168SY N200SY N202SY N203SY N204SY N205SY N206SY N207SY N208SY N211SY
      N213SY N501GJ N503GJ N504GJ N506GJ N507GJ N511GJ N513GJ N520GJ N521GJ N522GJ N523GJ
      N524GJ N526GJ N530GJ N531GJ N532GJ N533GJ N534GJ N535GJ N536GJ N537GJ N538GJ N539GJ
      N540GJ N541GJ N542GJ N545GJ N547GJ N549GJ N550GJ N551GJ N553GJ N554GJ N557GJ N561GJ
      N562GJ N564GJ N571GJ N572GJ N573GJ N575GJ N577GJ N578GJ N601UX N602UX N603UX N604UX
      N605UX N606UX N607UX N608UX N609UX N610UX N611UX N612UX N613UX N614UX N615UX N616UX
      N617UX N618UX N619UX N620UX N621UX N622UX N623UX N626SY N627SY N628SY N629SY N630SY
      N631SY N632SY N634SY N721YX N722YX N723EV N723YX N724YX N725YX N726YX N727YX N728YX
      N729YX N733YX N736YX N740YX N741YX N742YX N743YX N744YX N745YX N746YX N747YX N748YX
      N749YX N750YX N751EV N751YX N752YX N753YX N757YX N760YX N761YX N762SK N762YX N763YX
      N764YX N765YX N766YX N767SK N767YX N768YX N769YX N770YX N771SK N771YX N772YX N773SK
      N773YX N774YX N775YX N776YX N778YX N779YX N780YX N781YX N782YX N78361 N783SK N783YX
      N784YX N785SK N785YX N786YX N787YX N788YX N789YX N791SK N792SK N793SK N80348 N82314
      N82333 N82338 N82366 N83329 N84307 N84378 N85320 N85323 N85351 N85352 N85354 N85355
      N85358 N85363 N85369 N85370 N85373 N85374 N85376 N85377 N85379 N86311 N86312 N86316
      N86322 N86324 N86334 N86336 N86347 N86350 N86371 N86372 N86375 N87303 N87306 N87318
      N87319 N87337 N87339 N87345 N87360 N87364 N87365 N87367 N87368 N87380 N88301 N88325
      N88326 N88327 N88328 N88330 N88331 N88332 N88335 N88341 N88346 N88359 N89304 N89308
      N89313 N89315 N89317 N89321 N89342 N89357 N89362 N93305`),
      mainline: "N77525",
      gaps: [{ from: "2026-10-27", to: "2026-11-17" }],
      widebodyMilestone: "2026-06-22",
    },
  },
};

export const yearStart = (code: string, year: number): YearStart | null =>
  YEAR_STARTS[code as KnownAirlineCode]?.[year] ?? null;

/** Years an airline has a page for, oldest first. */
export const startedYears = (code: string): number[] =>
  Object.keys(YEAR_STARTS[code as KnownAirlineCode] ?? {}).map(Number);

export const yearStartTails = (start: YearStart): string[] =>
  `${start.regional} ${start.mainline}`.split(" ").filter(Boolean);
