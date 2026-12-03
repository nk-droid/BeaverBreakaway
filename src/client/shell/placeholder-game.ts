import { IDLE_DIRECTION, type InputFrame } from '../../shared/contracts/api.ts';
import { h, icon } from './dom.ts';
import { drawMapPreview } from './map-preview.ts';
import type { GameHandle, GameModule } from './session.ts';

/**
 * Stand-in for the Phaser game until A21 lands: it shows the map, records
 * the real 600-sample transcript from the InputController on the server
 * clock (neutral input for samples missed while hidden, no extra time) and
 * finishes at the session's finish instant. It shows the live direction so
 * the input path can be checked by eye and by browser tests.
 */

const SAMPLE_MS = 100;
const SAMPLES = 600;

export const placeholderGame: GameModule = {
  prepare: async () => undefined,
  mountGame: (container, session, hooks): GameHandle => {
    const canvas = h('canvas', { class: 'placeholder-map' });
    const arrow = h('div', { class: 'placeholder-arrow', hidden: true }, icon('back'));
    const readout = h('p', { class: 'placeholder-readout', role: 'status', data: { direction: String(IDLE_DIRECTION), samples: '0', builds: '0' } });
    readout.textContent = 'Preview build · direction idle';
    container.replaceChildren(canvas, arrow, readout);

    const draw = (size: number): void => {
      if (size > 0) drawMapPreview(canvas, session.manifest, size, { showStart: true });
    };
    draw(Math.floor(container.getBoundingClientRect().width));

    const frames: InputFrame[] = [];
    let builds = 0;
    let timer = 0;
    let finished = false;

    const finish = (endedEarly: boolean): void => {
      if (finished) return;
      finished = true;
      window.clearInterval(timer);
      session.input.setEnabled(false);
      hooks.onFinish({ session, frames: frames.slice(), summary: null, endedEarly });
    };

    const pump = (): void => {
      const now = session.clock.now();
      const due = Math.min(SAMPLES, Math.floor((now - session.startAtMs) / SAMPLE_MS) + 1);
      while (frames.length < due) {
        const sample = frames.length;
        // Only the current sample reads live input; samples missed while the
        // page was hidden or the tab stalled are neutral (GAMEPLAY "Controls and time").
        const live = sample === due - 1 && !document.hidden ? session.input.sample() : { direction: IDLE_DIRECTION, build: false };
        frames.push({ sample, direction: live.direction, build: live.build });
        if (live.build) builds += 1;
        if (sample === due - 1) {
          arrow.hidden = live.direction === IDLE_DIRECTION;
          arrow.style.setProperty('--turn', `${(live.direction / 256) * 360 + 180}deg`);
          readout.dataset.direction = String(live.direction);
          readout.dataset.samples = String(frames.length);
          readout.dataset.builds = String(builds);
          readout.textContent = `Preview build · direction ${live.direction === IDLE_DIRECTION ? 'idle' : live.direction}${live.build ? ' · build!' : ''}`;
        }
      }
      hooks.hud.update({ timeLeftMs: session.finishAtMs - now });
      if (frames.length >= SAMPLES) finish(false);
    };

    return {
      start: () => {
        session.input.setEnabled(true);
        pump();
        timer = window.setInterval(pump, 25);
      },
      end: () => finish(true),
      resize: draw,
      destroy: () => {
        window.clearInterval(timer);
        finished = true;
      },
    };
  },
};
