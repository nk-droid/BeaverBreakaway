import * as Phaser from 'phaser';
import { describe, fetchWhoAmI } from './whoami.ts';

/** M0 expanded view: trusted identity, server time skew and a Phaser render check. */
export const mountPlatformCheck = async (root: HTMLElement): Promise<void> => {
  root.innerHTML = `
    <style>
      html, body { margin: 0; height: 100%; background: #12302a; color: #f3ead2; font: 15px/1.45 system-ui, sans-serif; }
      #app { height: 100%; display: grid; grid-template-rows: auto 1fr; }
      header { padding: 12px 16px; }
      pre { margin: 6px 0 0; white-space: pre-wrap; font: 12px/1.4 ui-monospace, monospace; }
      #stage { min-height: 0; }
    </style>
    <header><b>Beaver Breakaway: platform check</b><pre id="who">Asking the server…</pre></header>
    <div id="stage"></div>`;
  const started = Date.now();
  const who = await fetchWhoAmI();
  const pre = root.querySelector('#who');
  if (pre) {
    const skew = typeof who === 'string' ? '' : `\nClock skew vs server: ${Date.now() - Date.parse(who.serverNow) - (Date.now() - started) / 2 | 0} ms`;
    pre.textContent = describe(who) + skew;
  }
  const stage = root.querySelector<HTMLElement>('#stage');
  if (!stage) return;
  new Phaser.Game({
    type: Phaser.AUTO,
    parent: stage,
    backgroundColor: '#1f6f5c',
    scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH, width: 480, height: 480 },
    banner: false,
    scene: {
      create(this: Phaser.Scene) {
        this.add.rectangle(240, 240, 120, 480, 0x2f8fd0);
        this.add.text(16, 16, `Phaser ${Phaser.VERSION} · ${this.game.renderer.type === Phaser.WEBGL ? 'WebGL' : 'Canvas'}`, {
          fontFamily: 'system-ui',
          fontSize: '18px',
          color: '#ffffff',
        });
        const beaver = this.add.circle(80, 240, 18, 0x8a5a2b);
        this.tweens.add({ targets: beaver, x: 400, duration: 2000, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
      },
    },
  });
};
