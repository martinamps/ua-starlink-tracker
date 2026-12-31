/** Made-up rollouts for the tests of the chart's labels: United's real targets
 * over a list of any count, and Alaska's four markers. Every clock is given. */
import { rolloutTargets } from "../src/airlines/targets";
import {
  type DailyInstalls,
  type InstallRateStats,
  computeInstallRate,
} from "../src/utils/install-rate";

const DAY = 86_400_000;
export const CLOCK_DAYS = ["2026-12-26", "2027-01-01", "2027-01-15", "2027-06-01"];
export const COUNTS = [803, 830, 879, 885, 1010];

/** United's list since March 2025, `count` aircraft long at noon on `day`. */
export function unitedStats(count: number, day: string): InstallRateStats {
  const nowMs = Date.parse(`${day}T12:00:00Z`);
  const days: string[] = [];
  for (let ms = Date.parse("2025-03-07T00:00:00Z"); ms <= nowMs; ms += DAY) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  const listedBy = (i: number) => Math.round((count * (i + 1)) / days.length);
  const daily: DailyInstalls[] = days.map((d, i) => ({
    day: d,
    installs: listedBy(i) - (i === 0 ? 0 : listedBy(i - 1)),
  }));
  return computeInstallRate({
    daily,
    equipped: count,
    total: 1652,
    targets: rolloutTargets("UA"),
    nowMs,
  });
}

/** Alaska: our count, its own chart's, and two targets measured on that chart. */
export function alaskaStats(
  day: string,
  daily: DailyInstalls[] = [
    { day: "2026-09-01", installs: 1 },
    { day: "2026-09-18", installs: 5 },
  ]
): InstallRateStats {
  return computeInstallRate({
    daily,
    equipped: 147,
    total: 390,
    targets: rolloutTargets("AS"),
    ownChart: {
      per: "Alaska",
      connected: 171,
      total: 379,
      asOf: "2026-12-01",
      pace: { monthly: 10.9, from: "2026-09-25", to: "2026-12-01" },
    },
    nowMs: Date.parse(`${day}T12:00:00Z`),
  });
}
