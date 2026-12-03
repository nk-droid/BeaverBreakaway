import { mountSplash } from './spike/splash.ts';

/** Coordinator-owned entry: the inline feed view. A20 provides the real launch card. */
const root = document.getElementById('app');
if (root) mountSplash(root);
