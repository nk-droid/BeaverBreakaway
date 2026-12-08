/** Phaser queues a full display-list sort even when setDepth gets the same value. */
export const setDepthIfChanged = <T extends { depth: number; setDepth(depth: number): unknown }>(object: T, depth: number): T => {
  if (object.depth !== depth) object.setDepth(depth);
  return object;
};
