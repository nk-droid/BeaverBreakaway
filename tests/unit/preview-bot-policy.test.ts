/**
 * The preview's computer players' decisions (harness only,
 * scripts/preview-bot-policy.ts), on the bb-live-1 engine alone: they bank
 * logs on real maps with the skills in order, replay exactly for a seed,
 * head home along the path round the river when full, build a bridge that
 * pays (hard) but never on easy, and a hard bot runs down a loaded rival
 * outside the lodge's safe radius.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { InputSample } from '../../src/shared/contracts/engine.ts';
import type { LiveEvent, LiveGame } from '../../src/shared/contracts/live.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { createLiveGame, stepLiveGame } from '../../src/shared/game/live/index.ts';
import { BotBrain, playOffline, type BotSkill } from '../../scripts/preview-bot-policy.ts';

const DAILIES = new URL('../../content/dailies/', import.meta.url);
const load = (name: string): DailyManifest => {
  const file = name === 'm0' ? new URL('../../content/fixtures/m0-fixture.json', import.meta.url) : new URL(readdirSync(DAILIES).find((f) => f.endsWith(`-${name}.json`))!, DAILIES);
  return JSON.parse(readFileSync(file, 'utf8')) as DailyManifest;
};

const centre = (col: number, row: number): { playerX: number; playerY: number } => ({ playerX: col * 1024 + 512, playerY: row * 1024 + 512 });

/** Runs `samples` samples with a brain per slot (null: that slot idles), returning every event. */
const run = (game: LiveGame, brains: (BotBrain | null)[], samples: number, from = 0): LiveEvent[] => {
  const events: LiveEvent[] = [];
  for (let sample = from; sample < from + samples && !game.state.finished; sample += 1) {
    const inputs: InputSample[] = brains.map((brain) => ({ sample, ...(brain ? brain.decide(game, sample) : { direction: 256, build: false }) }));
    for (let i = 0; i < 3; i += 1) events.push(...stepLiveGame(game, i === 0 ? inputs : []));
  }
  return events;
};

describe('preview bot policy', () => {
  it('banks logs on real maps, with hard ahead of normal ahead of easy, and replays exactly for a seed', () => {
    const skills: BotSkill[] = ['easy', 'normal', 'hard'];
    const totals = [0, 0, 0];
    for (const map of ['hearth-meadow', 'split-rock']) {
      const manifest = load(map);
      for (const seed of [1, 2]) {
        const match = playOffline(manifest, skills, seed);
        const scores = match.summaries.map((s) => s.score);
        assert.ok(scores[1]! > 0 && scores[2]! > 0, `${map}/${seed}: normal and hard bank logs (${scores})`);
        assert.ok(scores.reduce((a, b) => a + b, 0) <= manifest.logs.length);
        assert.equal(match.presses[0], 0, 'easy never presses build');
        scores.forEach((score, i) => (totals[i]! += score));
        if (seed === 1) assert.deepEqual(playOffline(manifest, skills, seed).summaries, match.summaries, 'same seed, same match');
      }
    }
    assert.ok(totals[2]! > totals[1]! && totals[1]! > totals[0]!, `skills in order: ${totals}`);
  });

  it('heads home with a full train along the path round the river, without building', () => {
    const manifest = load('m0');
    const game = createLiveGame(manifest, 1);
    const me = game.state.beavers[0]!;
    // Far south-east of the lodge, across the river from it.
    Object.assign(me, centre(20, 21));
    me.carried = game.state.worldLogs.splice(0, 12).map((log) => log.id);
    const brain = new BotBrain({ manifest, slot: 0, skill: 'normal', seed: 3 });
    run(game, [brain], 1);
    assert.equal(brain.intent, 'home');
    const events = run(game, [brain], 250, 1);
    const deposit = events.find((e) => e.type === 'deposit');
    assert.ok(deposit && deposit.type === 'deposit' && deposit.count === 12, 'all twelve banked');
    assert.equal(brain.presses, 0);
    assert.equal(game.state.bridges['bridge-mid'], 'CLOSED');
  });

  it('builds the bridges that pay on hard (Beaver Fork, where the river cuts the lodge off) and never on easy', () => {
    const manifest = load('beaver-fork');
    const hard = playOffline(manifest, ['hard'], 1).summaries[0]!;
    assert.ok(hard.bridgesBuilt >= 1, 'hard opens a bridge');
    assert.ok(hard.score >= 30, `and banks far more than the 14 the map allows without one (${hard.score})`);
    const easy = playOffline(manifest, ['easy'], 1);
    assert.equal(easy.summaries[0]!.bridgesBuilt, 0);
    assert.equal(easy.presses[0], 0);
  });

  it('a hard bot with an empty train runs down a loaded rival outside the safe radius and knocks logs loose', () => {
    const manifest = load('m0');
    const game = createLiveGame(manifest, 2);
    const [hunter, rival] = game.state.beavers as [LiveGame['state']['beavers'][number], LiveGame['state']['beavers'][number]];
    Object.assign(hunter, centre(3, 17));
    Object.assign(rival, centre(6, 17));
    rival.carried = game.state.worldLogs.splice(0, 6).map((log) => log.id);
    const brain = new BotBrain({ manifest, slot: 0, skill: 'hard', seed: 5 });
    run(game, [brain, null], 1);
    assert.equal(brain.intent, 'chase 1');
    const events = run(game, [brain, null], 30, 1);
    assert.ok(events.some((e) => e.type === 'bump' && e.slots.includes(0) && e.slots.includes(1)), 'they bump');
    assert.ok(rival.metrics.logsLost >= 1 && rival.carried.length < 6, 'the rival drops logs');
    assert.equal(brain.chases, 1);
  });

  it('normal never runs anyone down', () => {
    const manifest = load('m0');
    const game = createLiveGame(manifest, 2);
    Object.assign(game.state.beavers[0]!, centre(3, 17));
    Object.assign(game.state.beavers[1]!, centre(6, 17));
    game.state.beavers[1]!.carried = game.state.worldLogs.splice(0, 6).map((log) => log.id);
    const brain = new BotBrain({ manifest, slot: 0, skill: 'normal', seed: 5 });
    run(game, [brain, null], 20);
    assert.equal(brain.chases, 0);
  });
});
