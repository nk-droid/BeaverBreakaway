import type { DailyManifest } from '../contracts/manifest.ts';

/**
 * Reviewer-friendly JSON for committed manifests: short objects and arrays
 * on one line, the tile grid one map row per line. Purely cosmetic; the
 * content hash is computed over canonical JSON, never over these bytes.
 */
const WIDTH = 100;

const inline = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${inline(v)}`).join(', ')} }`;
  }
  return JSON.stringify(value);
};

const pretty = (value: unknown, indent: string, key: string | null, rowLength: number): string => {
  const flat = inline(value);
  if (indent.length + (key === null ? 0 : key.length + 4) + flat.length <= WIDTH) return flat;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (key === 'tiles') {
      const rows: string[] = [];
      for (let i = 0; i < value.length; i += rowLength) rows.push(`${inner}${value.slice(i, i + rowLength).join(', ')}`);
      return `[\n${rows.join(',\n')}\n${indent}]`;
    }
    return `[\n${value.map((item) => `${inner}${pretty(item, inner, null, rowLength)}`).join(',\n')}\n${indent}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${pretty(v, inner, k, rowLength)}`).join(',\n')}\n${indent}}`;
  }
  return flat;
};

export const formatManifest = (manifest: DailyManifest): string =>
  `${pretty(manifest, '', null, manifest.world.widthTiles)}\n`;
