import './styles/base.css';
import './styles/shell.css';
import './styles/depth.css';
import { ShellApp } from './shell/app.ts';

/**
 * The expanded view. `?check=1` keeps the M0 platform check reachable
 * (it loads Phaser itself); everything else is the game shell.
 */
const root = document.getElementById('app');
if (root) {
  if (new URLSearchParams(window.location.search).get('check') === '1') {
    void import('./spike/check.ts').then(({ mountPlatformCheck }) => mountPlatformCheck(root));
  } else {
    new ShellApp(root).start();
  }
}
