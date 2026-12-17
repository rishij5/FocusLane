import { Tree, TreePreset } from '@dgreenheck/ez-tree';
const out = {};
for (const p of Object.keys(TreePreset)) {
  const t = new Tree(); t.loadPreset(p);
  const bb = new (t.branchesMesh.geometry.boundingBox ? Object : Object)();
  t.branchesMesh.geometry.computeBoundingBox(); t.leavesMesh.geometry.computeBoundingBox();
  const b = t.leavesMesh.geometry.boundingBox;
  out[p] = { tris: t.triangleCount ?? (t.branchesMesh.geometry.index.count + t.leavesMesh.geometry.index.count) / 3, leafTris: t.leavesMesh.geometry.index.count/3, h: b.max.y.toFixed(1), w: (b.max.x-b.min.x).toFixed(1), leafType: t.options.leaves.type, bark: t.options.bark.type, tint: t.options.leaves.tint.toString(16) };
}
window.__out = JSON.stringify(out, null, 1);
