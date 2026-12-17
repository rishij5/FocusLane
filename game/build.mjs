import { build } from 'esbuild';
import fs from 'fs';
const r = await build({ entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'iife', write: false, target: 'es2020', loader: { '.jpg': 'dataurl', '.png': 'dataurl' } });
const js = r.outputFiles[0].text.replace(/<\/script/g, '<\\/script');
const html = fs.readFileSync('template.html', 'utf8').replace('/*BUNDLE*/', () => js);
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/index.html', html);
console.log('built', (html.length / 1024).toFixed(0) + ' KB');
// baked real-map routes from the FocusLane repo -> dist/routes/<id>.js
const RD = process.env.FOCUSLANE || '/home/claude/focuslane/routes';
if (fs.existsSync(RD)) {
  fs.mkdirSync('dist/routes', { recursive: true });
  for (const id of fs.readdirSync(RD)) {
    const j = `${RD}/${id}/route.json`; if (!fs.existsSync(j)) continue;
    const t = `${RD}/${id}/terrain.bin`;
    // traced road geometry (aerial imagery) rides inside the route data
    let dataJ = fs.readFileSync(j, 'utf8'); const tr = `${RD}/${id}/trace.json`;
    const pv = `${RD}/${id}/pave.json`;
    if (fs.existsSync(pv)) { const D = JSON.parse(dataJ); D.pave = JSON.parse(fs.readFileSync(pv, 'utf8')); dataJ = JSON.stringify(D); }
    if (fs.existsSync(tr)) { const D = JSON.parse(dataJ); D.trace = JSON.parse(fs.readFileSync(tr, 'utf8')); D.credits = [...(D.credits || []), 'Road geometry traced from Esri World Imagery (Esri, Maxar, Earthstar Geographics, and the GIS User Community)']; dataJ = JSON.stringify(D); }
    const out = `window.__ROUTES=window.__ROUTES||{};window.__ROUTES[${JSON.stringify(id)}]={data:${dataJ},terrain:${fs.existsSync(t) ? JSON.stringify(fs.readFileSync(t).toString('base64')) : 'null'}};`;
    fs.writeFileSync(`dist/routes/${id}.js`, out);
    console.log('route', id, (out.length / 1024).toFixed(0) + ' KB');
  }
}

// static assets next to the page: ground/road textures and the car / animal models
for (const sub of ['tex', 'cars']) {
  fs.mkdirSync(`dist/${sub}`, { recursive: true });
  for (const f of fs.readdirSync(`assets/${sub}`)) fs.copyFileSync(`assets/${sub}/${f}`, `dist/${sub}/${f}`);
}
