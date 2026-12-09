# Seattle probe: the city's 2023 orthophoto and SDOT channelization (longitudinal = lane lines, transverse = stop bars,
# crosswalks; legend & symbols = arrows, words), drawn together to see if the paint lines sit on the paint.
# Licence of both still to be confirmed before any use beyond this check.
import json, math, os, sys
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dc_probe import get, merc

IMG = 'https://gis.seattle.gov/image/rest/services/BaseMaps/SP_Aerial_2023/MapServer/export'
CH = 'https://services.arcgis.com/ZOyb2t4B0UYuYNYH/arcgis/rest/services/SDOT_Channelization_view/FeatureServer/'
LAYERS = {'longitudinal': 4, 'transverse': 5, 'symbols': 6}
SPOTS = {'rainier_genesee': (47.56440, -122.28770), 'aurora_85th': (47.69040, -122.34460),
         'nw_market_15th': (47.66870, -122.37620), 'lake_city_125th': (47.71960, -122.29630)}
SIZE_M = 120.0; PX = 0.1


def main():
    os.makedirs('out_sea', exist_ok=True); summary = {}
    for name, (lat, lon) in SPOTS.items():
        print('==', name, flush=True)
        cx, cy = merc(lat, lon); half = SIZE_M / 2 / math.cos(math.radians(lat)); n = int(SIZE_M / PX)
        bbox = (cx - half, cy - half, cx + half, cy + half); bb = ','.join(f'{v:.3f}' for v in bbox)
        try:
            jpg = get(IMG, dict(bbox=bb, bboxSR=3857, imageSR=3857, size=f'{n},{n}', format='jpg', f='image'), binary=True)
        except Exception as e:
            print('   image failed', e); summary[name] = dict(error=str(e)); continue
        open(f'out_sea/{name}_photo.jpg', 'wb').write(jpg); img = Image.open(f'out_sea/{name}_photo.jpg').convert('RGB'); n = img.size[0]
        to_px = lambda q: ((q[0] - bbox[0]) / (bbox[2] - bbox[0]) * n, (bbox[3] - q[1]) / (bbox[3] - bbox[1]) * n)
        segs = {}; kinds = {}
        for lay, idx in LAYERS.items():
            try:
                gj = get(CH + f'{idx}/query', dict(geometry=bb, geometryType='esriGeometryEnvelope', inSR=3857, outSR=3857, spatialRel='esriSpatialRelIntersects',
                                                    outFields='*', returnGeometry='true', f='geojson'))
            except Exception as e:
                print('   layer', lay, 'failed', e); gj = {'features': []}
            out = []
            for f in gj.get('features', []):
                g = f.get('geometry') or {}; t = g.get('type'); c = g.get('coordinates', [])
                parts = [c] if t == 'LineString' else c if t == 'MultiLineString' else [r for p in c for r in p] if t == 'MultiPolygon' else c if t == 'Polygon' else [[c]] if t == 'Point' else []
                for p in parts: out.append([to_px(q) for q in p])
                pr = f.get('properties') or {}
                for k_ in pr:
                    if any(w in k_.upper() for w in ('TYPE', 'DESC', 'STYLE', 'LAYER', 'MARK')):
                        v = str(pr[k_]); kinds.setdefault(lay, {}); kinds[lay][f'{k_}={v}'] = kinds[lay].get(f'{k_}={v}', 0) + 1
            segs[lay] = out; print(f'   {lay}: {len(gj.get("features", []))} features', flush=True)
        for lay in kinds: print('   ', lay, 'attributes', dict(sorted(kinds[lay].items(), key=lambda x: -x[1])[:10]))
        lum = np.asarray(img.convert('L'), float); th = ndi.gaussian_filter(lum - ndi.grey_opening(lum, size=(9, 9)), 1.0)
        mask = Image.new('L', (n, n), 0); md = ImageDraw.Draw(mask)
        for s in segs.get('longitudinal', []) + segs.get('transverse', []):
            if len(s) >= 2: md.line(s, fill=255, width=2)
        yy, xx = np.nonzero(np.asarray(mask) > 0); best = None; grid = np.arange(-15, 16)
        if len(yy) > 50:
            sc = np.array([[map_coordinates(th, [yy + dy, xx + dx], order=1, mode='nearest').mean() for dx in grid] for dy in grid])
            a, b = np.unravel_index(sc.argmax(), sc.shape); base = max(1e-3, np.median(th))
            best = dict(shift_east_m=round(float(grid[b] * PX), 2), shift_south_m=round(float(grid[a] * PX), 2), paint_at_zero=round(float(sc[15, 15] / base), 2), paint_best=round(float(sc[a, b] / base), 2))
        summary[name] = dict(features={k: len(v) for k, v in segs.items()}, alignment=best); print('  ', summary[name], flush=True)
        ov = img.copy(); d = ImageDraw.Draw(ov); col = dict(longitudinal=(255, 40, 40), transverse=(255, 160, 0), symbols=(255, 0, 255))
        for lay, ss in segs.items():
            for s in ss:
                if len(s) >= 2: d.line(s, fill=col[lay], width=2)
                elif len(s) == 1: x, y = s[0]; d.ellipse([x - 6, y - 6, x + 6, y + 6], outline=col[lay], width=3)
        d.text((10, 10), f'{name}  red=lane lines  orange=stop bars/crosswalks  magenta=symbols', fill=(255, 255, 0))
        ov.resize((n * 2 // 3, n * 2 // 3)).save(f'out_sea/{name}_overlay.jpg', quality=88)
    json.dump(summary, open('out_sea/summary.json', 'w'), indent=1)


if __name__ == '__main__':
    main()
