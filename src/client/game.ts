import { mountPlatformCheck } from './spike/check.ts';

/** Coordinator-owned entry: the expanded view. A20/A21 provide the real shell and game. */
const root = document.getElementById('app');
if (root) void mountPlatformCheck(root);
