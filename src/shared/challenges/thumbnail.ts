import type { DailyManifest } from '../contracts/manifest.ts';
import type { RouteMark } from './autopilot.ts';

/**
 * A small SVG thumbnail of one route over its map, for review reports (and
 * usable for the results screen's route thumbnail). Pure string building
 * with fixed number formatting, so the same route always gives the same
 * bytes. Bridges the route opened are drawn solid, others dashed.
 */

export type ThumbnailRoute = {
  path: readonly { x: number; y: number }[];
  marks: readonly RouteMark[];
  openBridges: readonly string[];
};

const TILE_COLOURS = ['#7eb85c', '#d6bc84', '#468cd2', '#2f6b3f', '#8a8a8a'];

const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const routeThumbnailSvg = (manifest: DailyManifest, route: ThumbnailRoute, label: string, tilePx = 10): string => {
  const side = manifest.world.widthTiles;
  const unit = manifest.world.tileSizeUnits;
  const px = (units: number): string => ((units / unit) * tilePx).toFixed(1);
  const size = side * tilePx;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-labelledby="t">`,
    `<title id="t">${escape(label)}</title>`,
  ];
  // Terrain, one rect per run of equal tiles in a row.
  for (let y = 0; y < side; y += 1) {
    let x = 0;
    while (x < side) {
      const tile = manifest.world.tiles[y * side + x]!;
      let end = x + 1;
      while (end < side && manifest.world.tiles[y * side + end] === tile) end += 1;
      out.push(`<rect x="${x * tilePx}" y="${y * tilePx}" width="${(end - x) * tilePx}" height="${tilePx}" fill="${TILE_COLOURS[tile] ?? '#000'}"/>`);
      x = end;
    }
  }
  for (const bridge of manifest.bridges) {
    const open = route.openBridges.includes(bridge.id);
    for (const cell of bridge.cells) {
      const cx = (cell % side) * tilePx;
      const cy = Math.floor(cell / side) * tilePx;
      out.push(
        open
          ? `<rect x="${cx}" y="${cy + tilePx * 0.2}" width="${tilePx}" height="${tilePx * 0.6}" fill="#9a6a3c"/>`
          : `<rect x="${cx + 0.5}" y="${cy + tilePx * 0.2}" width="${tilePx - 1}" height="${tilePx * 0.6}" fill="none" stroke="#5a3a1c" stroke-dasharray="2 1.5"/>`
      );
    }
  }
  for (const log of manifest.logs) {
    out.push(`<circle cx="${px(log.positionX)}" cy="${px(log.positionY)}" r="${(tilePx * 0.16).toFixed(1)}" fill="#6b3d14"/>`);
  }
  const lodge = manifest.lodge;
  const half = tilePx * 0.45;
  out.push(
    `<circle cx="${px(lodge.positionX)}" cy="${px(lodge.positionY)}" r="${px(lodge.bankRadius)}" fill="none" stroke="#c0392b" stroke-width="0.8"/>`,
    `<rect x="${(Number(px(lodge.positionX)) - half).toFixed(1)}" y="${(Number(px(lodge.positionY)) - half).toFixed(1)}" width="${(half * 2).toFixed(1)}" height="${(half * 2).toFixed(1)}" fill="#c0392b"/>`
  );
  // The route: drop repeated points (idle samples) to keep the file small.
  const points: string[] = [];
  let last = '';
  for (const point of route.path) {
    const text = `${px(point.x)},${px(point.y)}`;
    if (text !== last) points.push(text);
    last = text;
  }
  out.push(
    `<polyline points="${points.join(' ')}" fill="none" stroke="#1b1b1b" stroke-width="2.4" stroke-linejoin="round" opacity="0.55"/>`,
    `<polyline points="${points.join(' ')}" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round"/>`
  );
  const start = route.path[0];
  if (start) out.push(`<circle cx="${px(start.x)}" cy="${px(start.y)}" r="${(tilePx * 0.3).toFixed(1)}" fill="#ffffff" stroke="#1b1b1b" stroke-width="0.8"/>`);
  for (const mark of route.marks) {
    out.push(
      mark.type === 'deposit'
        ? `<circle cx="${px(mark.x)}" cy="${px(mark.y)}" r="${(tilePx * 0.28).toFixed(1)}" fill="#f4c430" stroke="#1b1b1b" stroke-width="0.6"/>`
        : `<rect x="${(Number(px(mark.x)) - tilePx * 0.3).toFixed(1)}" y="${(Number(px(mark.y)) - tilePx * 0.3).toFixed(1)}" width="${(tilePx * 0.6).toFixed(1)}" height="${(tilePx * 0.6).toFixed(1)}" fill="#e67e22" stroke="#1b1b1b" stroke-width="0.6" transform="rotate(45 ${px(mark.x)} ${px(mark.y)})"/>`
    );
  }
  out.push('</svg>');
  return `${out.join('\n')}\n`;
};
