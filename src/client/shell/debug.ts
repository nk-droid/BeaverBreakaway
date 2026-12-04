/**
 * Harness-only URL switches, honoured only when the preview harness set
 * `__bbDebug` (never on Reddit). Kept tiny so the shell chunk stays light;
 * the game chunk has its own `debugParam` with the same rule.
 */
export const harnessParam = (name: string): string | null => {
  if (!(globalThis as { __bbDebug?: boolean }).__bbDebug) return null;
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get(name);
  } catch {
    return null;
  }
};
