import './styles/base.css';
import './styles/splash.css';
import './styles/depth.css';
import { mountLaunchCard } from './shell/launch-card.ts';

/** The inline feed view: the launch card only. No Phaser is loaded here. */
const root = document.getElementById('app');
if (root) mountLaunchCard(root);
