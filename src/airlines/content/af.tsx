import { RolloutPanel } from "../../components/home/rollout";
import type { AirlineContent, HeroProps } from "./index";

// Air France has no tenant site: this content backs only the registry's
// exhaustiveness guarantee and any future homepage. The hub's
// /airlines/air-france page is the real surface, and it renders by aircraft
// type, never one blended percentage.
const AFHero = ({ stats }: HeroProps) => (
  <RolloutPanel
    stats={stats}
    noun="Air France aircraft"
    segments={[{ label: "Starlink", n: stats.starlinkCount, total: stats.totalCount }]}
  />
);

export const content: AirlineContent = {
  headerStats: [],

  intro: () => (
    <>
      Air France is installing free Starlink Wi-Fi fleet by fleet. Whether your flight has it
      depends on the aircraft type, and on a 777 on whether it is the -300ER or the -200ER.
    </>
  ),

  Hero: AFHero,

  rowBadge: () => null,

  subfleetFilters: [],

  faq: [
    {
      title: "Air France's rollout",
      items: [
        {
          q: "Does my Air France flight have Starlink?",
          a: () => (
            <p>
              It depends on the aircraft. As of June 2026 most 777-300ERs, A350s, A220s and E190s
              had it, and Air France said in November 2026 that it aimed for the whole fleet in
              2027. Per-aircraft status comes from a dated copy of the FlyerTalk Air France fleet
              guide, a community-curated list.
            </p>
          ),
        },
      ],
    },
  ],
};
