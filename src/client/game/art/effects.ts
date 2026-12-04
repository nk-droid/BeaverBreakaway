import { canvas, ellipse, P, rng, TILE_PX } from './core.ts';

/** Restrained effects: twinkles, wood chips, puffs, water ripples, splashes and caustics. */

/** A four-point twinkle with a soft glow (deposit, bridge open). */
export const paintSpark = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(32, 32);
  ctx.translate(16, 16);
  const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 14);
  glow.addColorStop(0, 'rgba(255, 240, 190, 0.85)');
  glow.addColorStop(1, 'rgba(255, 220, 140, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(-16, -16, 32, 32);
  ctx.fillStyle = '#fffbe8';
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const r = i % 2 === 0 ? 13 : 2.4;
    const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
    ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  ctx.closePath();
  ctx.fill();
  return c;
};

/** A wood chip: pale face, darker edge (spins as it flies). */
export const paintChip = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(14, 10);
  ctx.beginPath();
  ctx.moveTo(1.5, 5);
  ctx.lineTo(5, 1.5);
  ctx.lineTo(12.5, 3);
  ctx.lineTo(10, 8.5);
  ctx.lineTo(3, 8);
  ctx.closePath();
  ctx.fillStyle = '#7a4a24';
  ctx.fill();
  ctx.strokeStyle = P.woodDeep;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(3, 5);
  ctx.lineTo(5.5, 2.6);
  ctx.lineTo(11, 3.8);
  ctx.lineTo(9.2, 6.6);
  ctx.closePath();
  ctx.fillStyle = '#e8bd84';
  ctx.fill();
  return c;
};

export const paintPuff = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(32, 32);
  const g = ctx.createRadialGradient(13, 13, 1, 16, 16, 15);
  g.addColorStop(0, 'rgba(255, 248, 232, 0.95)');
  g.addColorStop(0.6, 'rgba(236, 226, 210, 0.55)');
  g.addColorStop(1, 'rgba(220, 210, 196, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 32, 32);
  return c;
};

/** A ripple: a sunlit crest over a darker trough. */
export const paintRipple = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(40, 16);
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(14, 60, 90, 0.35)';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(6, 12.5);
  ctx.quadraticCurveTo(20, 5.5, 34, 12.5);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(236, 250, 252, 0.95)';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(5, 10);
  ctx.quadraticCurveTo(20, 2.5, 35, 10);
  ctx.stroke();
  return c;
};

/** A water droplet for the bridge-opening splash. */
export const paintDrop = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(12, 12);
  ellipse(ctx, 6, 6, 4.4, 4.4, 'rgba(120, 196, 220, 0.95)');
  ellipse(ctx, 6, 6, 3.4, 3.4, 'rgba(214, 242, 248, 0.95)');
  ellipse(ctx, 4.8, 4.6, 1.3, 1.1, '#ffffff');
  return c;
};

/** An expanding ring on the water (seen at the tilt, so wider than tall). */
export const paintRing = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(48, 26);
  ctx.strokeStyle = 'rgba(236, 250, 252, 0.95)';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.ellipse(24, 13, 21, 10, 0, 0, Math.PI * 2);
  ctx.stroke();
  return c;
};

/**
 * A tile of caustic light: wavy threads whose waves repeat exactly once or
 * twice per tile, so adjacent water tiles join up seamlessly. Two variants
 * cross-fade to shimmer.
 */
export const paintCaustics = (variant: number): HTMLCanvasElement => {
  const T = TILE_PX;
  const [c, ctx] = canvas(T, T);
  const rand = rng(0xca057 + variant * 101);
  ctx.lineCap = 'round';
  const threads: { vertical: boolean; at: number; amp: number; waves: number; phase: number }[] = [];
  for (let i = 0; i < 3; i += 1) {
    threads.push({ vertical: false, at: (i + 0.3 + rand() * 0.4) * (T / 3), amp: 4 + rand() * 5, waves: 1 + Math.floor(rand() * 2), phase: rand() * Math.PI * 2 });
    threads.push({ vertical: true, at: (i + 0.3 + rand() * 0.4) * (T / 3), amp: 4 + rand() * 5, waves: 1 + Math.floor(rand() * 2), phase: rand() * Math.PI * 2 });
  }
  for (const [width, alpha] of [
    [3.4, 0.16],
    [1.2, 0.75],
  ] as const) {
    ctx.strokeStyle = `rgba(232, 252, 255, ${alpha})`;
    ctx.lineWidth = width;
    for (const t of threads) {
      for (const shift of [-T, 0, T]) {
        ctx.beginPath();
        for (let k = 0; k <= 32; k += 1) {
          const u = (k / 32) * T;
          const v = t.at + shift + Math.sin((u / T) * Math.PI * 2 * t.waves + t.phase) * t.amp;
          if (t.vertical) {
            if (k === 0) ctx.moveTo(v, u);
            else ctx.lineTo(v, u);
          } else if (k === 0) ctx.moveTo(u, v);
          else ctx.lineTo(u, v);
        }
        ctx.stroke();
      }
    }
  }
  return c;
};

/** A chevron pointing east, used to point home in the final seconds. */
export const paintArrow = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(44, 44);
  ctx.translate(20, 20);
  const shape = (): void => {
    ctx.beginPath();
    ctx.moveTo(14, 0);
    ctx.lineTo(-8, -12);
    ctx.lineTo(-3, 0);
    ctx.lineTo(-8, 12);
    ctx.closePath();
  };
  ctx.save();
  ctx.translate(2.5, 3);
  shape();
  ctx.fillStyle = 'rgba(24, 34, 40, 0.35)';
  ctx.fill();
  ctx.restore();
  shape();
  ctx.fillStyle = P.gold;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = P.woodDeep;
  ctx.stroke();
  return c;
};
