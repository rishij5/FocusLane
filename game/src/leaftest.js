import * as THREE from 'three';
import { Tree } from '@dgreenheck/ez-tree';
const t = new Tree(); t.loadPreset('Oak Small'); t.generate();
const lm = t.leavesMesh.material, g = t.leavesMesh.geometry;
const n = g.attributes.normal;
let nan = 0, minY = 1e9, maxY = -1e9;
for (let i = 0; i < n.count; i++) { if (!isFinite(n.getX(i))) nan++; }
const info = { hasMap: !!lm.map, mapImg: lm.map && lm.map.image ? (lm.map.image.width||'pending') : 'none', normalCount: n.count, nan, attrs: Object.keys(g.attributes), bmMap: !!t.branchesMesh.material.map, bmType: t.branchesMesh.material.type, lmType: lm.type, lmColor: lm.color.getHexString() };
setTimeout(() => { info.mapImgLater = lm.map && lm.map.image ? lm.map.image.width : 'none'; window.__out = JSON.stringify(info); }, 1500);
