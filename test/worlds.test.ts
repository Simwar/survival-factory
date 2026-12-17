import { expect, test } from "bun:test";
import { tallyWorlds, type EpisodeResult } from "../src/bot";

const ep = (episode: number, seed: string, outcome: EpisodeResult["outcome"], survivedTicks: number): EpisodeResult => ({
  episode, bot: "survivor", build: `b${episode}`, model: null, seed, outcome, survivedTicks, survivedDays: survivedTicks / 24000,
  cause: null, atNight: null, aiStoppedTicks: null, aiStoppedReason: null, startedAt: "", endedAt: `t${episode}`,
});

test("each world counts survivals out of the episodes that finished", () => {
  const w = tallyWorlds([
    ep(1, "31415926", "died", 9000),
    ep(2, "snowy", "survived", 48000),
    ep(3, "snowy", "died", 12000),
    ep(4, "snowy", "stalled", 7000), // doesn't count
    ep(5, "snowy", "aborted", 300), // doesn't count
    ep(6, "snowy", "survived", 48000),
  ]);
  expect(w["snowy"]).toEqual({ seed: "snowy", attempts: 3, survived: 2, bestTicks: 48000, lastSurvived: { episode: 6, build: "b6", endedAt: "t6" } });
  expect(w["31415926"]).toMatchObject({ attempts: 1, survived: 0, bestTicks: 9000 });
});
