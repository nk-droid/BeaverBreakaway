import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { HOARD_ROUTE, SHORTCUT_ROUTE, createAutopilot } from '../../src/client/game/autopilot.ts';
import { DURATION_TICKS, INPUT_SAMPLES, RoundDriver, STALL_MS, TICK_MS, ticksDueAt, type ControlSource } from '../../src/client/game/driver.ts';
import { IDLE_DIRECTION } from '../../src/shared/contracts/api.ts';
import type { DailyManifest } from '../../src/shared/contracts/manifest.ts';
import { replayRun } from '../../src/shared/game/index.ts';

const manifest = JSON.parse(
  readFileSync(new URL('../../content/fixtures/m0-fixture.json', import.meta.url), 'utf8')
) as DailyManifest;

const START = 1_000_000;
const FINISH = START + 60_000;

/** A driver steered by the m0 autopilot (or any source built from the driver). */
const piloted = (mode: 'ranked' | 'practice' = 'ranked', wrap?: (pilot: ControlSource, sample: () => number) => ControlSource): RoundDriver => {
  let driver: RoundDriver | null = null;
  const pilot = createAutopilot(SHORTCUT_ROUTE, () => (driver as RoundDriver).game);
  const source = wrap ? wrap(pilot, () => (driver as RoundDriver).frames.length) : pilot;
  driver = new RoundDriver({ manifest, mode, startAtMs: START, input: source });
  return driver;
};

/** Calls advance at a steady frame rate from before the start until after the finish. */
const runAt = (driver: RoundDriver, fps: number, from = START - 500, to = FINISH + 200): void => {
  const step = 1000 / fps;
  for (let t = from; t <= to; t += step) driver.advance(t);
  driver.advance(to);
};

describe('round driver timing', () => {
  it('maps elapsed time to ticks with exactly 1800 at the finish', () => {
    assert.equal(ticksDueAt(-5), 0);
    assert.equal(ticksDueAt(0), 0);
    assert.equal(ticksDueAt(TICK_MS - 0.01), 0);
    assert.equal(ticksDueAt(TICK_MS), 1);
    assert.equal(ticksDueAt(59_999), 1799);
    assert.equal(ticksDueAt(60_000), 1800);
    assert.equal(ticksDueAt(600_000), 1800);
  });

  it('runs nothing before startAt and finishes exactly at finishAt, never later', () => {
    const driver = new RoundDriver({ manifest, mode: 'ranked', startAtMs: START, input: () => ({ direction: 0, build: false }) });
    assert.equal(driver.advance(START - 1).ticks, 0);
    assert.equal(driver.advance(START).ticks, 0);
    assert.equal(driver.game.state.tick, 0);
    driver.advance(START + 30_000);
    assert.equal(driver.game.state.tick, 900);
    assert.equal(driver.timeLeftMs(START + 30_000), 30_000);
    assert.equal(driver.advance(FINISH - 0.5).finished, false);
    const last = driver.advance(FINISH);
    assert.equal(last.finished, true);
    assert.equal(driver.game.state.tick, DURATION_TICKS);
    assert.ok(last.events.some((e) => e.type === 'finished'));
    assert.equal(driver.advance(FINISH + 10_000).ticks, 0);
    assert.equal(driver.finishAtMs, FINISH);
    assert.equal(driver.timeLeftMs(FINISH + 5), 0);
  });
});

describe('round driver sampling', () => {
  it('calls the input source exactly once per sample and records 600 ordered frames', () => {
    let calls = 0;
    const driver = new RoundDriver({
      manifest,
      mode: 'ranked',
      startAtMs: START,
      input: () => {
        calls += 1;
        return { direction: calls % 257, build: calls % 50 === 0 };
      },
    });
    runAt(driver, 60);
    assert.equal(calls, INPUT_SAMPLES);
    assert.equal(driver.frames.length, INPUT_SAMPLES);
    driver.frames.forEach((frame, i) => {
      assert.deepEqual(Object.keys(frame).sort(), ['build', 'direction', 'sample']);
      assert.equal(frame.sample, i);
      assert.equal(frame.direction, (i + 1) % 257);
    });
  });

  it('produces a transcript that replays to the identical summary and hash', () => {
    const driver = piloted();
    runAt(driver, 60);
    const replay = replayRun(manifest, driver.frames);
    assert.ok(replay.ok);
    assert.deepEqual(replay.summary, driver.summary());
    assert.equal(driver.summary().bridgesBuilt, 1, 'the scripted route builds the bridge');
    assert.ok(driver.summary().score >= 20, `scripted route banks most logs (${driver.summary().score})`);
  });

  it('gives identical results at 30, 60 and 120 FPS and with frame jitter (G13)', () => {
    const results = [30, 60, 120].map((fps) => {
      const driver = piloted();
      runAt(driver, fps);
      return driver;
    });
    let seed = 42;
    const jitter = piloted();
    for (let t = START - 300; t <= FINISH + 100; ) {
      jitter.advance(t);
      seed = (seed * 16807) % 2147483647;
      t += 4 + (seed % 240);
    }
    jitter.advance(FINISH + 100);
    const [first] = results;
    for (const driver of [...results, jitter]) {
      assert.deepEqual(driver.frames, first?.frames);
      assert.equal(driver.summary().finalStateHash, first?.summary().finalStateHash);
    }
  });
});

describe('round driver hidden pages and stalls', () => {
  it('feeds neutral samples while hidden and fast-forwards on return (G14)', () => {
    const hiddenFrom = START + 20_000;
    const hiddenTo = START + 30_000;
    const away = piloted();
    for (let t = START - 100; t < hiddenFrom; t += 1000 / 60) away.advance(t);
    away.markHidden(hiddenFrom);
    away.markVisible(hiddenTo);
    const resumed = away.advance(hiddenTo);
    assert.ok(resumed.ticks >= 290, `fast-forwarded ${resumed.ticks} ticks at once`);
    assert.equal(away.timeLeftMs(hiddenTo), 30_000, 'no time was granted back');
    for (let t = hiddenTo; t <= FINISH + 50; t += 1000 / 60) away.advance(t);
    away.advance(FINISH + 50);

    // The same round played visibly, but with the hidden span's samples neutral.
    const neutralFirst = Math.ceil((hiddenFrom - START) / 100 - 1 / 3);
    const visible = piloted('ranked', (pilot, index) => () => {
      const sample = index();
      const at = START + (sample * 3 + 1) * TICK_MS;
      return at >= hiddenFrom && at < hiddenTo ? { direction: IDLE_DIRECTION, build: false } : pilot();
    });
    runAt(visible, 60);

    assert.equal(away.frames.length, INPUT_SAMPLES);
    assert.deepEqual(away.frames, visible.frames);
    assert.equal(away.summary().finalStateHash, visible.summary().finalStateHash);
    const hiddenFrames = away.frames.filter((f) => {
      const at = START + (f.sample * 3 + 1) * TICK_MS;
      return at >= hiddenFrom && at < hiddenTo;
    });
    assert.ok(hiddenFrames.length >= 99 && hiddenFrames.every((f) => f.direction === IDLE_DIRECTION && !f.build));
    assert.ok(neutralFirst > 0);
    const replay = replayRun(manifest, away.frames);
    assert.ok(replay.ok && replay.summary.finalStateHash === away.summary().finalStateHash);
  });

  it('treats a still-hidden page as neutral up to now and keeps the round on time', () => {
    const driver = piloted();
    for (let t = START; t < START + 5_000; t += 50) driver.advance(t);
    driver.markHidden(START + 5_000);
    driver.advance(FINISH);
    assert.equal(driver.finished, true, 'a background timer can finish the round on time');
    assert.ok(driver.frames.slice(51).every((f) => f.direction === IDLE_DIRECTION));
  });

  it('treats samples processed more than STALL_MS late as missed', () => {
    let calls = 0;
    const driver = new RoundDriver({
      manifest,
      mode: 'ranked',
      startAtMs: START,
      input: () => {
        calls += 1;
        return { direction: 0, build: false };
      },
    });
    driver.advance(START + 1_000);
    const before = calls;
    driver.advance(START + 1_000 + STALL_MS + 1_000);
    const neutral = driver.frames.slice(before).filter((f) => f.direction === IDLE_DIRECTION).length;
    assert.ok(neutral >= 9, `stalled samples became neutral (${neutral})`);
    assert.equal(calls + neutral, driver.frames.length);
  });
});

describe('round driver pause and end', () => {
  it('pauses only in practice and shifts the clock by the paused span', () => {
    const ranked = piloted('ranked');
    ranked.advance(START + 10_000);
    assert.equal(ranked.pause(START + 10_000), false);
    assert.equal(ranked.paused, false);

    const practice = piloted('practice');
    practice.advance(START + 10_000);
    const tick = practice.game.state.tick;
    assert.equal(practice.pause(START + 10_000), true);
    assert.equal(practice.advance(START + 14_000).ticks, 0, 'no ticks while paused');
    assert.equal(practice.timeLeftMs(START + 14_000), 50_000, 'the timer is frozen');
    assert.equal(practice.resume(START + 15_000), true);
    assert.equal(practice.finishAtMs, FINISH + 5_000);
    practice.advance(START + 15_000);
    assert.equal(practice.game.state.tick, tick);
    practice.advance(FINISH + 5_000);
    assert.equal(practice.finished, true);
    assert.equal(practice.frames.length, INPUT_SAMPLES);
  });

  it('lets practice end early but never ranked', () => {
    const practice = piloted('practice');
    practice.advance(START + 2_000);
    practice.end();
    assert.equal(practice.finished, true);
    assert.equal(practice.wasEndedEarly, true);
    assert.equal(practice.advance(START + 3_000).ticks, 0);
    const ranked = piloted('ranked');
    ranked.advance(START + 2_000);
    ranked.end();
    assert.equal(ranked.finished, false);
  });

  it('interpolates the beaver between ticks', () => {
    const driver = new RoundDriver({ manifest, mode: 'ranked', startAtMs: START, input: () => ({ direction: 0, build: false }) });
    driver.advance(START + 100);
    const { alpha } = driver.advance(START + 100 + TICK_MS / 2);
    assert.ok(alpha > 0.4 && alpha < 0.6, `alpha ${alpha}`);
    const pose = driver.pose(alpha);
    const state = driver.game.state;
    assert.ok(pose.x < state.playerX && pose.x > state.playerX - 128);
    assert.equal(pose.y, state.playerY);
  });
});

describe('scripted routes', () => {
  it('fills the train without banking on the hoard route (warning previews)', () => {
    let driver: RoundDriver | null = null;
    const pilot = createAutopilot(HOARD_ROUTE, () => (driver as RoundDriver).game);
    driver = new RoundDriver({ manifest, mode: 'practice', startAtMs: START, input: pilot });
    let full = false;
    for (let t = START; t <= FINISH + 50; t += 1000 / 30) {
      for (const event of driver.advance(t).events) if (event.type === 'capacityReached') full = true;
    }
    driver.advance(FINISH + 50);
    const summary = driver.summary();
    assert.equal(full, true, 'the train fills up');
    assert.equal(summary.score, 0, 'nothing is banked');
    assert.equal(summary.bridgesBuilt, 1);
    assert.equal(driver.game.state.carried.length, 12, 'still carrying at the end, so the return-home warning shows');
  });
});

