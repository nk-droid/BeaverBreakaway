import { getWebViewMode, requestExpandedMode } from '@devvit/web/client';
import { describe, fetchWhoAmI } from './whoami.ts';

/** M0 inline view: proves the inline entry renders and the server is reachable. */
export const mountSplash = (root: HTMLElement): void => {
  root.innerHTML = `
    <style>
      body { margin: 0; font: 15px/1.45 system-ui, sans-serif; background: #12302a; color: #f3ead2; }
      .splash { min-height: 100vh; box-sizing: border-box; padding: 20px; display: grid; gap: 12px; align-content: center; }
      h1 { margin: 0; font-size: 26px; color: #f6c36b; }
      pre { margin: 0; white-space: pre-wrap; font: 12px/1.4 ui-monospace, monospace; background: #0b201c; padding: 10px; border-radius: 10px; }
      button { min-height: 48px; border: 0; border-radius: 999px; font: 700 17px system-ui; background: #f6c36b; color: #2a1a07; }
    </style>
    <h1>Beaver Breakaway</h1>
    <p>Platform check build (M0). Inline view mode: <b id="mode"></b></p>
    <pre id="who">Asking the server…</pre>
    <button id="play" type="button">Open the expanded view</button>`;
  const mode = root.querySelector('#mode');
  if (mode) mode.textContent = (() => { try { return getWebViewMode(); } catch { return 'unknown'; } })();
  void fetchWhoAmI().then((who) => {
    const pre = root.querySelector('#who');
    if (pre) pre.textContent = describe(who);
  });
  root.querySelector('#play')?.addEventListener('click', (event) => {
    try {
      requestExpandedMode(event as MouseEvent, 'game');
    } catch {
      window.location.href = 'game.html';
    }
  });
};
