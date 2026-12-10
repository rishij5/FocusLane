// node gen.mjs design.json out.json  -> the game's pave format (plus a debug block the preview draws)
import fs from 'fs';
import { createRequire } from 'module';
import { generate } from './roadgen.mjs';
const ClipperLib = createRequire(import.meta.url)('clipper-lib');
const D = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const t0 = Date.now(), out = generate(D, ClipperLib);
fs.writeFileSync(process.argv[3], JSON.stringify(out));
console.log(`rings ${out.rings.length}  paint ${out.paint.length}  symbols ${out.symbols.length}  lanes ${out.lane_centres.length}  ${Date.now() - t0} ms`);
console.log(JSON.stringify(out.debug.junctions));
