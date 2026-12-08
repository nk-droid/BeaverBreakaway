/**
 * Synthesized sound effects (Web Audio), so there is nothing to download.
 * Browsers allow audio only after a user gesture: the shell calls
 * `unlockAudio()` inside the Play click, and the game unlocks again on its
 * first key or pointer press. Muting is independent and follows the sound
 * setting; nothing in the game depends on hearing a sound.
 */

type Wave = OscillatorType;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled = true;
let noiseBuffer: AudioBuffer | null = null;

const context = (): AudioContext | null => {
  if (ctx) return ctx;
  const Ctor = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = enabled ? 0.9 : 0;
    master.connect(ctx.destination);
  } catch {
    ctx = null;
  }
  return ctx;
};

/** Call from a user gesture (click, key, pointer). Safe to call repeatedly. */
export const unlockAudio = (): void => {
  if (!enabled) return;
  const a = context();
  if (a?.state === 'suspended') void a.resume().catch(() => undefined);
};

export const setSoundEnabled = (on: boolean): void => {
  enabled = on;
  if (master && ctx) master.gain.setTargetAtTime(on ? 0.9 : 0, ctx.currentTime, 0.02);
  if (on) unlockAudio();
};

export const isAudioRunning = (): boolean => ctx?.state === 'running';

const ready = (): AudioContext | null => (enabled && ctx?.state === 'running' && master ? ctx : null);

const tone = (from: number, to: number, seconds: number, wave: Wave, volume: number, delay = 0): void => {
  const a = ready();
  if (!a || !master) return;
  const at = a.currentTime + delay;
  const osc = a.createOscillator();
  const gain = a.createGain();
  osc.type = wave;
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), at + seconds);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.linearRampToValueAtTime(volume, at + Math.min(0.02, seconds / 4));
  gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  osc.connect(gain).connect(master);
  osc.start(at);
  osc.stop(at + seconds + 0.05);
};

const noise = (cutoff: number, seconds: number, volume: number, delay = 0): void => {
  const a = ready();
  if (!a || !master) return;
  if (!noiseBuffer) {
    noiseBuffer = a.createBuffer(1, Math.floor(a.sampleRate * 0.5), a.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    // A fixed pseudo-random sequence: presentation only, never gameplay.
    let seed = 7;
    for (let i = 0; i < data.length; i += 1) {
      seed = (seed * 16807) % 2147483647;
      data[i] = (seed / 2147483647) * 2 - 1;
    }
  }
  const at = a.currentTime + delay;
  const source = a.createBufferSource();
  source.buffer = noiseBuffer;
  const filter = a.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(cutoff, at);
  const gain = a.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  source.connect(filter).connect(gain).connect(master);
  source.start(at);
  source.stop(at + seconds + 0.05);
};

export const sfx = {
  /** A soft wooden pluck that climbs with the train length. */
  pickup: (carried: number) => {
    const f = 460 + Math.min(12, carried) * 28;
    tone(f, f * 1.08, 0.08, 'triangle', 0.07);
    noise(2600, 0.03, 0.02);
  },
  full: () => {
    tone(660, 660, 0.09, 'triangle', 0.06);
    tone(523, 523, 0.14, 'triangle', 0.06, 0.09);
  },
  /** A warm rising arpeggio; longer hauls ring one note higher. */
  deposit: (count: number) => {
    const notes = [523, 659, 784, 1047, 1319];
    const n = Math.min(notes.length, 2 + Math.ceil(count / 4));
    notes.slice(0, n).forEach((f, i) => tone(f, f, 0.2, 'triangle', 0.075, i * 0.07));
    noise(900, 0.25, 0.03);
  },
  /** Three wood knocks for the start of construction. */
  build: () => {
    [0, 0.13, 0.26].forEach((t) => {
      tone(190, 120, 0.07, 'square', 0.045, t);
      noise(2200, 0.05, 0.05, t);
    });
  },
  buildFail: () => tone(240, 170, 0.14, 'sine', 0.07),
  /** Tactile bump thud with descending wood clatter for any scattered logs. */
  bump: (logsDropped: number) => {
    tone(185, 68, 0.14, 'triangle', 0.11);
    noise(1500, 0.06, 0.065);
    const clatter = Math.min(3, logsDropped);
    for (let i = 0; i < clatter; i += 1) {
      tone(520 - i * 75, 290 - i * 40, 0.07, 'triangle', 0.055, 0.045 + i * 0.055);
    }
  },
  /** Soft terrain collision feedback (water splash vs wood/stone thud). */
  wallBump: (water: boolean) => {
    if (water) {
      tone(300, 460, 0.09, 'sine', 0.04);
      noise(1800, 0.055, 0.03);
    } else {
      tone(135, 76, 0.08, 'triangle', 0.045);
      noise(750, 0.04, 0.03);
    }
  },
  bridgeOpen: () => {
    tone(392, 784, 0.32, 'sine', 0.07);
    tone(588, 1176, 0.32, 'triangle', 0.035, 0.05);
    noise(500, 0.2, 0.05);
  },
  countdown: (n: number) => (n > 0 ? tone(440, 440, 0.09, 'sine', 0.07) : tone(880, 880, 0.18, 'sine', 0.08)),
  finalTick: () => tone(1000, 1000, 0.035, 'square', 0.025),
  finish: () => {
    tone(784, 784, 0.16, 'triangle', 0.07);
    tone(523, 523, 0.3, 'triangle', 0.07, 0.14);
  },
};
