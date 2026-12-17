import * as THREE from 'three';

export const GROUND_LAYERS = ['grass', 'rubble', 'bedrock', 'gravel', 'cliff', 'cliff2'];
const SIZE = 1024;

function loadImg(url) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('texture ' + url)); im.src = url; });
}

function arrayTex(imgs, srgb) {
  const c = document.createElement('canvas'); c.width = c.height = SIZE;
  const g = c.getContext('2d', { willReadFrequently: true });
  const data = new Uint8Array(SIZE * SIZE * 4 * imgs.length);
  imgs.forEach((im, i) => { g.drawImage(im, 0, 0, SIZE, SIZE); data.set(g.getImageData(0, 0, SIZE, SIZE).data, i * SIZE * SIZE * 4); });
  const t = new THREE.DataArrayTexture(data, SIZE, SIZE, imgs.length);
  t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = 8;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}
function tex2d(im, srgb, rep = true) {
  const t = new THREE.Texture(im);
  t.wrapS = t.wrapT = rep ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.anisotropy = 8; if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true; return t;
}

export async function loadTextures(base, onProgress) {
  const names = [...GROUND_LAYERS, 'asphalt', 'oakbark', 'cedarbark'];
  const kinds = ['alb', 'nrm', 'arm'];
  const jobs = [];
  for (const n of names) for (const k of kinds) jobs.push([n, k]);
  let done = 0;
  const imgs = {};
  await Promise.all(jobs.map(async ([n, k]) => {
    imgs[n + '_' + k] = await loadImg(`${base}${n}_${k}.jpg`);
    onProgress && onProgress(++done, jobs.length);
  }));
  const T = {
    alb: arrayTex(GROUND_LAYERS.map((n) => imgs[n + '_alb']), true),
    nrm: arrayTex(GROUND_LAYERS.map((n) => imgs[n + '_nrm']), false),
    arm: arrayTex(GROUND_LAYERS.map((n) => imgs[n + '_arm']), false),
  };
  for (const n of ['asphalt', 'oakbark', 'cedarbark']) T[n] = { alb: tex2d(imgs[n + '_alb'], true), nrm: tex2d(imgs[n + '_nrm'], false), arm: tex2d(imgs[n + '_arm'], false) };
  return T;
}
