/**
 * The day each read fact's words entered rollout-facts.ts: entry slug → the
 * fact's hash (`factHash`, its words without `accessed`) → YYYY-MM-DD.
 *
 * A fact read from an undated page has no date of its own, and `accessed`
 * moves every time the page is read again. This record is what dates such a
 * fact for the entry's stamp, sitemap lastmod, dateModified, llms.txt line and
 * the MCP list, so a re-read that finds the same words can move none of them:
 * the hash is unchanged, and so is its line here.
 *
 * - Re-read, same words: change `accessed` in rollout-facts.ts. Nothing here.
 * - New read fact: add its line, dated the day it is added.
 * - Reworded read fact: its hash changed. Replace its line; date the new one
 *   the day of the reword if the page now says something else, or keep the old
 *   date if only our wording changed.
 * - Never change the date on a line whose fact did not change.
 *
 * tests/rollout-facts.test.ts fails for a read fact with no line (it prints
 * the line to add), a line no fact has, and a date after the fact's last read.
 */
export const READ_FACT_ENTERED: Record<string, Record<string, string>> = {
  westjet: {
    c31792a94ba85ddf: "2026-12-29",
    f03ad4bc98f07130: "2026-11-27",
    a30dee323b31224e: "2026-11-25",
  },
  "virgin-atlantic": {
    "44263dab46cb9cde": "2026-12-23",
  },
  "virgin-australia": {
    "172679331734a85a": "2026-11-30",
    af6e5c32fd11096f: "2026-11-30",
  },
  airbaltic: {
    "8b6d7f18abb6a179": "2026-08-29",
  },
  "korean-air": {
    d31bd202af1095a8: "2026-11-17",
  },
  "air-canada": {
    "86ad637ed0c0e8ff": "2026-12-01",
  },
  ana: {
    "9216ee74d37f8fbc": "2026-12-04",
  },
  qantas: {
    "99333b608a2c7abc": "2026-11-30",
  },
  jetstar: {
    c0f1b818bd24b007: "2026-11-30",
  },
  "china-airlines": {
    "2660f386603ea427": "2026-11-30",
  },
  "malaysia-airlines": {
    "7cd5b021c81b7099": "2026-11-30",
  },
  finnair: {
    "886ac07ea3378fd1": "2026-11-30",
  },
  "tap-air-portugal": {
    "8384a3fe88ed9e7f": "2026-11-30",
  },
  "lot-polish-airlines": {
    "540c84335caeb5ac": "2026-12-04",
  },
  "ethiopian-airlines": {
    aa22a97e2fa2b66f: "2026-11-30",
  },
  "vietnam-airlines": {
    b624122fa6f490b3: "2026-11-30",
  },
  "air-new-zealand": {
    "78c077464df26450": "2026-12-20",
  },
  "royal-air-maroc": {
    a792ef079c493549: "2026-12-29",
  },
};
