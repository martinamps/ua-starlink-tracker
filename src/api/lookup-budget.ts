/**
 * Each caller's own share of the live FR24 lookups.
 *
 * The request-path guards in flight-verdict.ts are shared by everyone: three
 * queue places two seconds apart, fifteen lookups a minute. One caller sending
 * a batch took every place, and the next person read "Live assignment lookup
 * is busy" for a flight that could have been verified. Here a caller is the
 * limiter's bucket and the address, an IPv6 caller by its /64
 * (lookupShareKey), and a caller past its share is answered with the
 * estimate at once, without asking for a queue place.
 *
 * The address lives only as a key of the map below: never in a log, a metric
 * tag or the database.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { LookupCaller } from "../observability";
import { capBucket } from "../server/client-ip";

export interface LookupAsker {
  caller: LookupCaller;
  /** lookupShareKey; null = no share kept (local calls). */
  key: string | null;
}

/**
 * Whose share a lookup comes from: the limiter's bucket and the caller, an
 * IPv4 address or an IPv6 /64 (capBucket). One home or host is handed a whole
 * /64, so a caller that took a new address for every lookup started each with
 * a full share and no hold. People behind one /64, a household, share a share
 * as they do behind one IPv4 address; a phone is handed a /64 of its own.
 */
export function lookupShareKey(meterClass: string, callerIp: string): string {
  return `${meterClass}:${capBucket(callerIp)}`;
}

const askers = new AsyncLocalStorage<LookupAsker>();

/** Runs a request's handler as its caller, so a lookup deep inside knows whose it is. */
export function asLookupAsker<T>(asker: LookupAsker, run: () => T): T {
  return askers.run(asker, run);
}

export function currentLookupAsker(): LookupAsker | undefined {
  return askers.getStore();
}

export interface LookupAllowance {
  /** Lookups in hand at once: waiting for a place or being fetched. */
  atOnce: number;
  /** Lookups a caller that has been quiet may take in a row. */
  burst: number;
  /** Lookups a minute once the burst is spent. */
  perMin: number;
  /** Set for a caller whose lookups first wait their turn, holding no queue
   * place (EXTENSION_ALLOWANCE): how long. */
  turnMs?: number;
}

// An assistant's users share its few addresses, so it fans out. Three at once
// is the whole queue: with fewer, the third of three flights asked together
// would be shed (flight-verdict.ts, FR24_REQUEST_MAX_QUEUE_MS). An address
// refused a queue place lately holds one place fewer (REFUSED_HOLD_SEC).
// Thirty-four in a row was sized for a forty-card pass of our extension, which
// had this share too until it got its own (EXTENSION_ALLOWANCE).
export const FAN_OUT_ALLOWANCE: LookupAllowance = { atOnce: 3, burst: 34, perMin: 6 };
// A caller of no kind we know asks one flight at a time: a bare script, a
// named tool. Six a minute is under half of the fifteen everyone shares. Two
// at once does not by itself leave the third queue place free: a place is a
// time on the slot clock, not a lookup in hand, so a caller that asks again
// each time one of its two finishes always holds the two furthest places.
// queueReachMs is what leaves the place.
export const SINGLE_ALLOWANCE: LookupAllowance = { atOnce: 2, burst: 6, perMin: 6 };
// A browser, on our page or not, holds no more at once and gets no more a
// minute, but takes sixteen in a row. The store's extension (1.2.0) is one: it
// names itself in no way, and asks the thirty or so cards of a results page
// one after another, up to 28 of them needing a lookup. At six in a row, the
// share refused 232 of the 483 lookups that callers in its dress wanted in
// their busy sittings from 20 to 22 Dec 2026, and a refused card shows no
// badge.
//
// Sixteen, not the pass's whole need, because 1.2.0 starts no new pass while
// one is running: a search made meanwhile gets no badge at all. Places are 2s
// apart, so sixteen lookups are half a minute. Those sittings replayed, 6 / 16
// / 20 / 34 in a row: live answers in before the next search 148 / 204 / 211 /
// 223, stored ones 746 / 742 / 721 / 721 (tests/extension-pace-replay.test.ts).
// The gain is all in the sittings that asked one card at a time. In the rest,
// traces show two or more checks open at once: there the queue refuses first,
// and a longer share gives nothing.
//
// 1 Dec's burst came in the same dress. With the updater at nine points of its
// round, 2,070 seconds in all, it shed a person at 27 against 25 with six in a
// row; split over two, three and ten addresses at 27, 30 and 23 against 23
// each. The later ones are single seconds where the updater's slot lands
// behind the burst's.
//
// Our page has the same numbers because it has the same share: `page` and
// `api` from one address are one key (lookupShareKey), and two sizes of burst
// under one key would cut the larger to the smaller at each page opened.
export const BROWSER_ALLOWANCE: LookupAllowance = { atOnce: 2, burst: 16, perMin: 6 };

// Our extension, from the build that names itself (2.x). It runs three cards at
// a time (CARD_CONCURRENCY, chrome-extension/content.js) and asks a lane's next
// card the moment one answers. In the queue as it was, its own three filled
// every place, the fourth was refused at once, and so was each card after it:
// of a search that needed ten lookups it got three, where 1.2.0, asking one
// card at a time, got seven. A person asking meanwhile found the queue full.
//
// So its lookups wait their turn (claimFr24SlotInTurn). For `turnMs` a card
// takes a slot only when one is free now, so the later places are a person's
// to take however many cards wait. Then, rather than be refused, it takes the
// next place if that is free (queueReachMs): with none to fall back on, a
// search beside a 1.2.0 user's got five of ten. The 6s and the 2s to that
// place are inside the lookup's 9s deadline and the extension's own 10s. Six,
// because the updater's slot can fall in between: at five, a ten-card search
// lost a card at most points of the updater's round.
//
// Six at once, because a connection's two flights are asked together. With
// fewer, a card whose two flights were both refused at once passed the refusal
// on to the next card, and a search for ten connections got as few as four
// answers. The sixth can still wait in vain, but it waits, and the cards after
// it get their turn.
//
// In a row and a minute its limits are 1.2.0's. It still asks FR24 for more
// than 1.2.0 does, since it gets nearer to them: in the busy sittings of 20 to
// 22 Dec 2026 (BROWSER_ALLOWANCE), 1.2.0 asks 148 times at six in a row and 209
// at sixteen, and this build, at sixteen, 252 to 308. The fifteen a minute that
// everyone shares holds for all of it. Thirty-four in a row, its share when
// most of them were refused, would now really be asked for.
// tests/extension-pace-replay.test.ts replays both builds, alone and beside a
// person on our page.
export const EXTENSION_ALLOWANCE: LookupAllowance = {
  ...BROWSER_ALLOWANCE,
  atOnce: 6,
  turnMs: 6000,
};

export function lookupAllowance(caller: LookupCaller): LookupAllowance {
  if (caller === "extension") return EXTENSION_ALLOWANCE;
  if (caller === "mcp") return FAN_OUT_ALLOWANCE;
  return caller === "page" || caller === "api" ? BROWSER_ALLOWANCE : SINGLE_ALLOWANCE;
}

/** What a caller holds as its next lookup arrives, before that lookup is claimed. */
export interface LookupStanding {
  /** Lookups claimed and not yet settled. */
  inHand: number;
  /** Lookups taken from its burst and not yet refilled; fractional as the share refills. */
  taken: number;
  /** Held for a refusal of its own address (REFUSED_HOLD_SEC, LookupBudget.held). */
  held?: boolean;
}

export const NO_STANDING: LookupStanding = { inHand: 0, taken: 0 };

// The queue is three places (now, +2s, +4s), so three lookups in a row is the
// most one quiet address can be given at once whatever the rule: both legs of
// a connection and the return, three tabs, three people behind one address.
// Those three reach the whole queue, as they always have. Only the fourth and
// later of a run are held back, and the share refills one every ten seconds,
// so a caller that keeps asking stays held back until it has been quiet.
export const FULL_REACH_LOOKUPS = 3;

/**
 * How long a caller's next lookup may wait for a queue place.
 *
 * A quiet caller's first FULL_REACH_LOOKUPS lookups, and any lookup of a
 * caller with nothing in hand, may take any place. Past those, with a lookup
 * already in hand, a caller reaches only as far as the places it may hold at
 * once, counted from now: for a single caller one place of wait, which leaves
 * the furthest place to somebody else however fast its lookups finish. A
 * fan-out caller's three are the whole queue, as before.
 *
 * On 1 Dec 2026 one address sent some 600 flight checks in three minutes, and
 * a lookup from our own page found no place. The caller was inside its share
 * throughout: each time one of its two lookups finished it took the place at
 * the far end again. Holding back every lookup made with one in hand stopped
 * that, and also took the second answer from an address asking two flights
 * together whenever anyone had just taken a slot; hence the first three.
 * tests/flight-check-burst-replay.test.ts replays both.
 *
 * A held caller leaves one place more, whatever it holds: a single caller
 * takes only a slot free now, a fan-out caller two places. See
 * REFUSED_HOLD_SEC.
 *
 * A caller that waits its turn reaches one place of wait when its turn is over,
 * held or not: two places at most are ever its own.
 */
export function queueReachMs(
  allowance: LookupAllowance,
  standing: LookupStanding,
  queueMs: number,
  placeMs: number
): number {
  if (allowance.turnMs) return Math.min(queueMs, placeMs);
  if (standing.held) return Math.min(queueMs, Math.max(0, (allowance.atOnce - 2) * placeMs));
  if (standing.inHand <= 0 || standing.taken <= FULL_REACH_LOOKUPS - 1) return queueMs;
  return Math.min(queueMs, (allowance.atOnce - 1) * placeMs);
}

// A burst spread over several addresses keeps each of them light. Each is
// mostly refused, so it has nothing in hand and its share never comes into
// play, and each of its lookups may take any place: between them they keep
// all three taken. 1 Dec's burst, replayed with the flight updater running and
// split over two, three and ten addresses, shed a lookup from our page at 67,
// 117 and 121 of its 230 seconds, against 7 from one address.
//
// What gives each of those addresses away is its own past: it was refused a
// queue place. Such an address is held: it leaves one place more than its
// allowance would (queueReachMs) until this long has passed with no further
// refusal. A single caller then takes only a slot free now, a fan-out caller
// two places. The later places go to callers that were not refused, a person
// arriving above all. The rule reads one address's past and nothing else. (A
// rule by kind of caller was tried first: any two addresses refused once each
// held back every returning caller of their kind.) FR24 is asked no more
// often: only who may take a place changes.
//
// Not every refusal counts. A caller holding two lookups already
// (SELF_FILLED_PLACES) brought it on itself, as an extension pass does when
// its fourth card finds the queue full of its first three. A refusal by its
// own share holds that caller back already, and the shared bucket running dry
// says nothing about the caller. Counting those held a lone extension user's
// next pass, and a store build user whose share had refilled.
//
// What is said of our extension from here on was measured while it had the
// assistants' share and was refused as they are. It now waits its turn
// (EXTENSION_ALLOWANCE): held or not it reaches as far, and a hold only keeps
// it from the shared bucket's reserve (SHARED_RESERVE).
//
// Nor does a held caller wait on itself. One with nothing in hand, whose own
// lookup took the last slot, and that was not refused in the last
// OWN_TURN_QUIET_SEC, queues as if not held: the next slot is spaced from its
// own, as a store extension pass asks card after card. Without this, a user
// refused once was refused again by its own pace, and held for as long as it
// kept asking: a store build user refused once, then a pass every 15 s, got
// 6 lookups of 61 against 13 with no hold. A burst address is refused again
// within a second or two, so it stays held.
//
// And a held caller is not held again for a refusal the hold alone brought
// on (refusedWhileHeldCounts): one behind a job's slot (the flight updater's,
// the verifier's), which no caller took; one behind its own while it holds
// fewer than its allowance less one; and one behind its own with that many
// in hand, unless it was refused within BURST_PACE_SEC before. Each such
// refusal used to renew the hold. A user whose passes began behind the
// updater's slot was refused card after card for as long as it kept asking:
// refused once, a store build user got 0 lookups of 51, an extension user 5
// of 31 and an assistant 5 of 16, against 15, 10 and 10 with no hold; now
// 11, 8 and 8. A person asking two flights together every half minute lost
// every second one: 10 lookups of 21, against 20 with no hold; now 19.
// None of this spares a fan-out caller in a long run of refusals (below).
//
// A burst address is refused behind other callers' places, and asks its
// next while its last is in hand within seconds of being refused, so it is
// held again. A fan-out caller asks three at once, so one in hand behind its
// own slot is its ordinary pace, and two in hand fill the queue with its own:
// neither says anything about the caller. A burst in our extension's dress
// from one address fills the queue with its own lookups, so it went unheld
// between the refusals the flight updater's slot brought on, and shed a
// person at 34 of 230 seconds (95 with no hold).
//
// What no pass does is keep at it. A pass asks forty flights at most, three
// at a time, each refused card answered at once and not asked again
// (chrome-extension/content.js). So a fan-out caller refused a queue place
// again and again, never quiet for more than REFUSED_RUN_GAP_SEC, for
// REFUSED_RUN_SEC (whole seconds, so fourteen to sixteen) and more times than
// one pass can be (REFUSED_RUN_COUNT), is held whatever it holds and whoever's
// slot it was behind (inLongRun). Both are needed. Each card waits on the
// round trip to us, so on a slow connection one pass is refused for longer:
// forty cards at half a second a card ran 18 seconds, and length alone held
// such a user for the minute after, its next pass included (32 lookups of
// 160 against 48, a pass a minute). On a near connection five extension users
// behind one address ran 9 seconds and 44 refusals. The extension-dressed
// burst from one address now sheds a person at 5 of 230 seconds (1 Dec's
// own, 4); without the updater, which nothing else then refuses, at 16
// against 85 (tests/extension-pace-replay.test.ts replays the extension).
//
// A caller asking one flight at a time keeps every exemption above through
// any run. Held, it takes only a slot free now, so between its own slots it
// is refused by its own pace; counted, those refusals would renew a hold the
// own-turn exception could then never lift, and it would stay refused for as
// long as it kept asking. Its own burst rules hold 1 Dec's own already.
//
// The cost falls on a caller refused that asks again within the minute while
// others are in the queue: it waits for fewer places, and a refusal behind
// another caller's place holds it again, so while others keep the queue busy
// it stays held for as long as it keeps asking. Two heavy extension users
// overlapping pay it, and an extension or assistant refused once loses a
// card a pass for that minute; a person beside either pays less than before,
// since the one filling the queue is held too. A fan-out caller can pay it
// alone, by passes back to back that run long: with the updater, a pass that
// Google extended five times lost one lookup of 44, and at half a second a
// card one extended once lost one of 40. An IPv4 address new to every lookup
// still looks like as many people arriving: the replay test names that limit.
// An IPv6 caller walking its /64 is one caller, with one share and one hold
// (lookupShareKey).
export const REFUSED_HOLD_SEC = 60;
export const SELF_FILLED_PLACES = 2;
// Whole seconds, so one to two.
export const OWN_TURN_QUIET_SEC = 2;
// 1 Dec's burst split over three addresses kept its hold with 10 or 20 and
// lost it now and then with 5, shedding a person at 5 of 230 seconds against
// 4. A person asking two flights together more often than this stays
// held.
export const BURST_PACE_SEC = 20;
// Whole seconds: a pause of more than three seconds always ends a run of
// refusals, and one of two or less never does.
export const REFUSED_RUN_GAP_SEC = 2;
// 1 Dec's burst in our extension's dress kept its hold from one address with
// 10 to 19 and lost it with 20 (30 of 230 seconds shed): its opening run
// lasts 20 seconds, and the hold that run starts has to reach its next lump.
export const REFUSED_RUN_SEC = 15;
// One pass of our extension asks forty flights at most
// (MAX_NEW_LOOKUPS_PER_PASS, chrome-extension/content.js), and a refused card
// is answered and not asked again, so a run with more refusals than this is
// more than one pass. 1 Dec's burst in our extension's dress kept its hold
// from one address with up to 50; with 80 it shed a person at 14 of 230
// seconds.
export const REFUSED_RUN_COUNT = 40;

// The queue is not the only thing every caller shares: FR24 is asked fifteen
// times a minute at most, by everyone together (flight-verdict.ts,
// FR24_REQUEST_BUCKET_PER_MIN), and each caller's own share is well inside
// that. A few together are not: three addresses at six a minute each, or one
// in our extension's dress with its burst of 34, ask more than fifteen. A
// burst that keeps asking for longer than that bucket holds empties it, and
// from then on a person arriving is refused by the bucket, not the queue,
// however well the burst is held there. Held, a burst still takes a slot free
// now, and every slot it takes is one of the fifteen.
//
// A call every 150 ms for 12 s, then 3.5 s quiet, over 230 s, with the
// updater: split over three addresses it shed a person at 124 of 230 seconds,
// 119 of them by the bucket; 144 split in our extension's dress; 70 from one
// address in that dress. The pauses were not what beat the hold: kept up
// without them it shed 166, 172 and 72. 1 Dec's own lumps left the bucket
// time to refill.
//
// So the last SHARED_RESERVE of those fifteen are kept for a caller arriving:
// one that is not held and is within its first FULL_REACH_LOOKUPS, as the
// queue's later places are (leavesSharedReserve). A held caller refused at
// the reserve is held again from then, as one refused behind another caller's
// queue place is: the burst's holds otherwise lapsed while it was refused by
// the reserve alone, and it took the reserve back. Refused by a bucket that is
// empty, nobody is held again: that says nothing about the caller. Now that
// burst sheds a person at 5, 4 and 4 seconds of 230 (1 Dec's own: 4, 5 and
// 5), kept up without pauses at 4.
//
// The cost falls on callers past their first three while the bucket is all
// but empty, and nobody arrives: between them they ask SHARED_RESERVE fewer
// for as long as that lasts. In 240 s, two or three heavy extension users at
// once got two lookups fewer between them (61 of 63, 62 of 64), three
// assistants asking three flights every 5 s two fewer (64 of 66), one
// assistant address asking three every 2 s for a minute two fewer (27 of
// 29), and a pass Google extended five times one fewer. One pass at a time,
// users behind one address, one or two assistants and users refused once got
// what they got before, at 100 to 1000 ms a card
// (tests/extension-pace-replay.test.ts). Two narrower rules, tried with a
// reserve of three, fell short. Kept from held callers alone, the reserve
// went to a heavy caller that was not held: a store build user beside a
// heavy extension user, at a second a card, got 10 lookups of 140 against 21
// (now 23). Kept from callers past their first three alone, it missed a
// split burst, whose addresses are mostly refused and take few: split over
// three, the pausing burst still shed a person at 67 seconds.
export const SHARED_RESERVE = 2;

/** Whether this lookup leaves the shared bucket's last SHARED_RESERVE to callers arriving. */
export function leavesSharedReserve(standing: LookupStanding): boolean {
  return standing.held === true || standing.taken > FULL_REACH_LOOKUPS - 1;
}

// ~200 bytes a caller. The flight check API sees about a thousand addresses a
// week, so the cap is only ever met by a flood of new ones: new IPv4
// addresses or new /64s, since one /64 is one caller.
export const MAX_LOOKUP_CALLERS = 5000;
const SWEEP_INTERVAL_SEC = 60;
// A lookup ends within its 9s deadline, 14s if the transport's own guard has
// to fire. One still counted in hand after this never reported back, and must
// not lock its caller out for good.
export const LOOKUP_IN_HAND_MAX_SEC = 30;

interface Share {
  tokens: number;
  at: number;
  open: number;
  takenAt: number;
  allowance: LookupAllowance;
  refusedAt: number;
  /** A fan-out caller's run of queue refusals (inLongRun): when it began, its latest, how many. */
  runFrom: number;
  runAt: number;
  runCount: number;
}

export class LookupBudget {
  private shares = new Map<string, Share>();
  private sweptAt = 0;

  constructor(private maxCallers = MAX_LOOKUP_CALLERS) {}

  /** Claims one lookup; false = this caller is past its share. */
  take(key: string, allowance: LookupAllowance, nowSec: number): boolean {
    let share = this.shares.get(key);
    if (share) {
      // Re-inserted so the map's order is least-recently-asked first.
      this.shares.delete(key);
      refill(share, nowSec);
      share.allowance = allowance;
    } else {
      this.makeRoom(nowSec);
      share = {
        tokens: allowance.burst,
        at: nowSec,
        open: 0,
        takenAt: nowSec,
        allowance,
        refusedAt: Number.NEGATIVE_INFINITY,
        runFrom: Number.NEGATIVE_INFINITY,
        runAt: Number.NEGATIVE_INFINITY,
        runCount: 0,
      };
    }
    this.shares.set(key, share);
    if (share.open >= allowance.atOnce || share.tokens < 1) return false;
    share.tokens -= 1;
    share.open += 1;
    share.takenAt = nowSec;
    return true;
  }

  /**
   * What this caller holds at `nowSec`, read without claiming anything. It
   * counts as take() would: a lookup that never reported back is dropped, and
   * the share is refilled to now.
   */
  standing(key: string, allowance: LookupAllowance, nowSec: number): LookupStanding {
    const share = this.shares.get(key);
    if (!share) return NO_STANDING;
    return {
      inHand: inHandAt(share, nowSec),
      taken: Math.max(0, allowance.burst - tokensAt(share, allowance, nowSec)),
    };
  }

  /**
   * Ends a claimed lookup. `asked: false` gives the lookup back: it was shed
   * before FR24 was asked, so it took nobody's place.
   */
  settle(key: string, { asked }: { asked: boolean }): void {
    const share = this.shares.get(key);
    if (!share) return;
    share.open = Math.max(0, share.open - 1);
    if (!asked) share.tokens = Math.min(share.allowance.burst, share.tokens + 1);
  }

  /**
   * A lookup of this caller found no queue place. Called once the lookup is
   * given back, so what is still in hand is the caller's other lookups.
   * `heldBehind` is given when the lookup was held as it asked: whose lookup
   * took the last slot claimed (lastFr24SlotOwner), null for a job's own.
   * Once a fan-out caller's refusals have run long (inLongRun), each holds
   * it, whatever it holds and whoever's slot it was behind.
   */
  refused(key: string, nowSec: number, heldBehind?: { lastSlotOwner: string | null }): void {
    const share = this.shares.get(key);
    if (!share) return;
    const longRun = share.allowance.atOnce > SELF_FILLED_PLACES && inLongRun(share, nowSec);
    if (!longRun) {
      const inHand = inHandAt(share, nowSec);
      if (inHand >= SELF_FILLED_PLACES) return;
      if (
        heldBehind &&
        !refusedWhileHeldCounts(key, share, inHand, heldBehind.lastSlotOwner, nowSec)
      )
        return;
    }
    share.refusedAt = Math.max(share.refusedAt, nowSec);
  }

  /**
   * A held caller found the shared bucket down to its reserve (SHARED_RESERVE):
   * held again from now, as by a refusal behind another caller's place. A
   * caller refused no queue place in the last REFUSED_HOLD_SEC is not held
   * for it.
   */
  refusedAtReserve(key: string, nowSec: number): void {
    const share = this.shares.get(key);
    if (share && refusedLately(share, nowSec)) share.refusedAt = Math.max(share.refusedAt, nowSec);
  }

  /**
   * Whether this caller's next lookup leaves one place more (REFUSED_HOLD_SEC).
   * `ownsLastSlot`: its own lookup took the last slot claimed, so the next is
   * spaced from its own (OWN_TURN_QUIET_SEC).
   */
  held(key: string, nowSec: number, ownsLastSlot: boolean): boolean {
    const share = this.shares.get(key);
    if (!share || !refusedLately(share, nowSec)) return false;
    const waitsOnItself =
      ownsLastSlot &&
      inHandAt(share, nowSec) === 0 &&
      nowSec - share.refusedAt >= OWN_TURN_QUIET_SEC;
    return !waitsOnItself;
  }

  get size(): number {
    return this.shares.size;
  }

  clear(): void {
    this.shares.clear();
    this.sweptAt = 0;
  }

  private makeRoom(nowSec: number): void {
    if (nowSec - this.sweptAt >= SWEEP_INTERVAL_SEC || this.shares.size >= this.maxCallers) {
      this.sweptAt = nowSec;
      // At the cap, a share kept only to remember a refusal goes like any
      // idle one: a flood of new addresses would otherwise fill the map with
      // them and evict callers mid-budget.
      const full = this.shares.size >= this.maxCallers;
      for (const [key, share] of this.shares) {
        refill(share, nowSec);
        // A full share with nothing in hand is what a new caller starts with,
        // unless a refusal is still held against it.
        const idle = share.open === 0 && share.tokens >= share.allowance.burst;
        if (idle && (full || !refusedLately(share, nowSec))) this.shares.delete(key);
      }
    }
    // Still full: every caller is mid-budget. The one that asked longest ago
    // goes, and starts afresh if it returns. A lookup of its own still in hand
    // settles against nothing.
    while (this.shares.size >= this.maxCallers) {
      const oldest = this.shares.keys().next();
      if (oldest.done) break;
      this.shares.delete(oldest.value);
    }
  }
}

// Counts this queue refusal into the caller's run and says whether the run is
// long: REFUSED_RUN_SEC or more, with more refusals than one pass can ask
// (REFUSED_RUN_COUNT). A pause past REFUSED_RUN_GAP_SEC starts a new run.
function inLongRun(share: Share, nowSec: number): boolean {
  if (nowSec - share.runAt > REFUSED_RUN_GAP_SEC) {
    share.runFrom = nowSec;
    share.runCount = 0;
  }
  share.runAt = Math.max(share.runAt, nowSec);
  share.runCount += 1;
  return nowSec - share.runFrom >= REFUSED_RUN_SEC && share.runCount > REFUSED_RUN_COUNT;
}

// Whether a held caller's queue refusal holds it again (REFUSED_HOLD_SEC):
// behind another caller's slot, or behind its own at a burst's pace.
function refusedWhileHeldCounts(
  key: string,
  share: Share,
  inHand: number,
  lastSlotOwner: string | null,
  nowSec: number
): boolean {
  if (lastSlotOwner === null) return false;
  if (lastSlotOwner !== key) return true;
  return inHand >= share.allowance.atOnce - 1 && nowSec - share.refusedAt < BURST_PACE_SEC;
}

function refusedLately(share: Share, nowSec: number): boolean {
  return nowSec - share.refusedAt < REFUSED_HOLD_SEC;
}

function inHandAt(share: Share, nowSec: number): number {
  return nowSec - share.takenAt > LOOKUP_IN_HAND_MAX_SEC ? 0 : share.open;
}

function tokensAt(share: Share, allowance: LookupAllowance, nowSec: number): number {
  const elapsed = Math.max(0, nowSec - share.at);
  return Math.min(allowance.burst, share.tokens + (elapsed * allowance.perMin) / 60);
}

function refill(share: Share, nowSec: number): void {
  share.open = inHandAt(share, nowSec);
  share.tokens = tokensAt(share, share.allowance, nowSec);
  share.at = Math.max(share.at, nowSec);
}
