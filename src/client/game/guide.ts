/**
 * Off-screen guidance for the follow camera (D-039): a round badge with a
 * house, pinned to the edge of the view and paired with the gold arrow, so
 * the way home reads by shape as well as colour when the lodge is out of
 * view. Painted once with the 2D canvas, like the rest of the art.
 */

/** Badge texture edge in px; it is drawn at `HOME_PIN_CSS` CSS px whatever the zoom. */
export const HOME_PIN_PX = 96;
export const HOME_PIN_CSS = 34;

export const paintHomePin = (): HTMLCanvasElement => {
  const c = document.createElement('canvas');
  c.width = HOME_PIN_PX;
  c.height = HOME_PIN_PX;
  const ctx = c.getContext('2d');
  if (!ctx) return c;
  const r = HOME_PIN_PX / 2;
  ctx.translate(r, r);
  // Soft drop shadow, then a cream disc with a dark wood rim.
  ctx.fillStyle = 'rgba(24, 34, 40, 0.3)';
  ctx.beginPath();
  ctx.arc(3, 5, r - 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff6e3';
  ctx.strokeStyle = '#3a2313';
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.arc(0, 0, r - 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  // The house: roof, walls and a glowing door.
  const s = r * 0.42;
  ctx.beginPath();
  ctx.moveTo(-s * 1.25, -s * 0.1);
  ctx.lineTo(0, -s * 1.2);
  ctx.lineTo(s * 1.25, -s * 0.1);
  ctx.lineTo(s * 0.88, -s * 0.1);
  ctx.lineTo(s * 0.88, s * 1.0);
  ctx.lineTo(-s * 0.88, s * 1.0);
  ctx.lineTo(-s * 0.88, -s * 0.1);
  ctx.closePath();
  ctx.fillStyle = '#5e3a1f';
  ctx.fill();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#3a2313';
  ctx.stroke();
  ctx.fillStyle = '#f6b94f';
  ctx.fillRect(-s * 0.3, s * 0.28, s * 0.6, s * 0.72);
  return c;
};
