import { canvas, rng, SHADOW_RGB } from './core.ts';

/**
 * Light and air over the valley: a warm glow (the lodge door, its light on
 * the yard), the soft shadow of a passing cloud and a mote of pollen in
 * the low sun. All are small and scaled up in the scene.
 */

/** A warm radial glow, brightest at its centre (drawn additively). */
export const paintGlow = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(64, 64);
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255, 214, 140, 0.95)');
  g.addColorStop(0.35, 'rgba(255, 178, 92, 0.5)');
  g.addColorStop(1, 'rgba(255, 150, 70, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return c;
};

/** A cloud's shadow: a few overlapping soft blobs in the ground-shadow colour. */
export const paintCloudShadow = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(160, 112);
  const rand = rng(0xc10d);
  for (let i = 0; i < 7; i += 1) {
    const x = 34 + rand() * 92;
    const y = 34 + rand() * 44;
    const r = 22 + rand() * 18;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${SHADOW_RGB}, 0.6)`);
    g.addColorStop(0.7, `rgba(${SHADOW_RGB}, 0.45)`);
    g.addColorStop(1, `rgba(${SHADOW_RGB}, 0)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 160, 112);
  }
  return c;
};

/** A drifting fleck of seed fluff catching the light: a bright core in a faint halo. */
export const paintMote = (): HTMLCanvasElement => {
  const [c, ctx] = canvas(16, 16);
  const g = ctx.createRadialGradient(8, 8, 0, 8, 8, 8);
  g.addColorStop(0, 'rgba(255, 252, 236, 1)');
  g.addColorStop(0.28, 'rgba(255, 246, 214, 0.95)');
  g.addColorStop(0.45, 'rgba(255, 236, 180, 0.3)');
  g.addColorStop(1, 'rgba(255, 230, 170, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 16, 16);
  return c;
};
