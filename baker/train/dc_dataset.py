# Training tiles from Washington DC open data (all CC BY 4.0, commercial use allowed with credit):
#   photo:  DC OCTO "Aerial Photography (Orthophoto) - 2023" (3-inch), resampled to 0.15 m like our route photos
#   labels: DC OCTO planimetrics 2023 - road / intersection / median & island polygons, curb lines
#   hints:  DDOT "Pavement Marking" points (stop bars, crosswalks, centerlines) kept in each tile's json
# Classes in the mask: 0 other ground, 1 roadway, 2 median or traffic island, 3 other paved (alley, parking, drive),
#                      4 curb line (0.3 m wide), 255 ignore (road or curb hidden under trees / bridges)
# usage: python dc_dataset.py N_TILES [seed]   -> out/tiles/*.jpg, *.png, *.json, out/contact.jpg, out/index.json
import json, math, os, random, sys, time
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dc_probe import IMG, get, merc

ROADS = 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2023/MapServer/10/query'
CURBS = 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2023/MapServer/3/query'
MARKS = 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Transportation_Traffic_Calming_WebMercator/MapServer/96/query'
PX = 0.15; N = 512; SIZE = N * PX                     # 76.8 m tiles
DC = (38.820, -77.100, 38.975, -76.930)               # lat0, lon0, lat1, lon1 (inside the District)
CLS = {'road': 1, 'intersection': 1, 'median': 2, 'island': 2, 'alley': 3, 'parking': 3, 'drive': 3, 'hidden': 255}


def kind(props):
    t = ' '.join(str(props.get(k, '')) for k in ('DESCRIPTION', 'FEATURETYPE', 'TYPE')).lower()
    code = str(props.get('FEATURECODE', ''))
    if 'hidden' in t or code in ('1091', '1041'): return 'hidden'
    if 'median' in t or code in ('1055', '1058'): return 'median'
    if 'island' in t or code in ('1056', '1057'): return 'island'
    if 'intersection' in t or code == '1090': return 'intersection'
    if 'alley' in t or code == '1060': return 'alley'
    if 'parking' in t or code == '1070': return 'parking'
    if 'drive' in t or code == '1080': return 'drive'
    if 'road' in t or code == '1050': return 'road'
    return None


def rings(g):
    t = g.get('type'); c = g.get('coordinates', [])
    if t == 'Polygon': return [c]
    if t == 'MultiPolygon': return c
    return []


def lines(g):
    t = g.get('type'); c = g.get('coordinates', [])
    if t == 'LineString': return [c]
    if t == 'MultiLineString': return c
    return []


def query(url, bbox):
    return get(url, dict(geometry=','.join(f'{v:.3f}' for v in bbox), geometryType='esriGeometryEnvelope', inSR=3857, outSR=3857,
                         spatialRel='esriSpatialRelIntersects', outFields='*', returnGeometry='true', f='geojson'))


def main():
    want = int(sys.argv[1]) if len(sys.argv) > 1 else 300; rng = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 7)
    os.makedirs('out/tiles', exist_ok=True); index = []; tried = 0; t0 = time.time()
    while len(index) < want and tried < want * 6:
        tried += 1
        lat = rng.uniform(DC[0], DC[2]); lon = rng.uniform(DC[1], DC[3])
        cx, cy = merc(lat, lon); k = 1 / math.cos(math.radians(lat)); half = SIZE / 2 * k
        bbox = (cx - half, cy - half, cx + half, cy + half)
        to_px = lambda q: ((q[0] - bbox[0]) / (bbox[2] - bbox[0]) * N, (bbox[3] - q[1]) / (bbox[3] - bbox[1]) * N)
        try: rd = query(ROADS, bbox)
        except Exception as e: print('  roads failed', e); continue
        mask = Image.new('L', (N, N), 0); dm = ImageDraw.Draw(mask)
        # paint in order: other paved, roadway, islands/medians on top, hidden last
        feats = [(kind(f.get('properties') or {}), f.get('geometry') or {}) for f in rd.get('features', [])]
        order = {'alley': 0, 'parking': 0, 'drive': 0, 'road': 1, 'intersection': 1, 'median': 2, 'island': 2, 'hidden': 3}
        for kd, g in sorted([f for f in feats if f[0]], key=lambda f: order[f[0]]):
            for poly in rings(g):
                if not poly: continue
                dm.polygon([to_px(q) for q in poly[0]], fill=CLS[kd])
                for hole in poly[1:]: dm.polygon([to_px(q) for q in hole], fill=0)
        M = np.asarray(mask)
        road_frac = float((M == 1).mean()); has_med = bool((M == 2).any())
        # keep tiles that are mostly about roads; keep every tile with a median or island (rarer, and what we need most)
        if road_frac < 0.12 and not (has_med and road_frac > 0.05): continue
        try:
            cb = query(CURBS, bbox)
            mk = query(MARKS, bbox)
            jpg = get(IMG, dict(bbox=','.join(f'{v:.3f}' for v in bbox), bboxSR=3857, imageSR=3857, size=f'{N},{N}', format='jpg', f='image'), binary=True)
        except Exception as e:
            print('  fetch failed', e); continue
        for f in cb.get('features', []):
            hid = kind(f.get('properties') or {}) == 'hidden'
            for ln in lines(f.get('geometry') or {}):
                if len(ln) >= 2: dm.line([to_px(q) for q in ln], fill=255 if hid else 4, width=2)
        name = f't{len(index):04d}'
        open(f'out/tiles/{name}.jpg', 'wb').write(jpg); mask.save(f'out/tiles/{name}.png')
        marks = []
        for f in mk.get('features', []):
            g = f.get('geometry') or {}
            if g.get('type') == 'Point':
                x, y = to_px(g['coordinates']); marks.append(dict(x=round(x, 1), y=round(y, 1), detail=(f.get('properties') or {}).get('MARKINGDETAIL')))
        M = np.asarray(mask); counts = {int(c): int((M == c).sum()) for c in np.unique(M)}
        meta = dict(name=name, lat=round(lat, 6), lon=round(lon, 6), px=PX, classes=counts, marks=marks)
        json.dump(meta, open(f'out/tiles/{name}.json', 'w')); index.append(meta)
        print(f'  {name} lat {lat:.5f} lon {lon:.5f} road {road_frac:.2f} median {has_med} curbs {len(cb.get("features", []))} marks {len(marks)} ({time.time() - t0:.0f} s)', flush=True)
    json.dump(dict(source='Washington DC: OCTO 2023 orthophoto and planimetrics, DDOT pavement marking points (CC BY 4.0)', px=PX, size=N,
                   classes={'0': 'other ground', '1': 'roadway', '2': 'median or traffic island', '3': 'other paved', '4': 'curb line', '255': 'ignore'},
                   tiles=index), open('out/index.json', 'w'), indent=0)
    # contact sheet: 30 tiles with their labels tinted on top, to check by eye
    pal = {1: (60, 120, 255), 2: (40, 220, 80), 3: (200, 160, 60), 4: (255, 40, 40), 255: (255, 0, 255)}
    pick = index[:30]; th = 256; sheet = Image.new('RGB', (6 * th, ((len(pick) + 5) // 6) * th))
    for i, m in enumerate(pick):
        im = Image.open(f'out/tiles/{m["name"]}.jpg').convert('RGB'); M = np.asarray(Image.open(f'out/tiles/{m["name"]}.png'))
        a = np.asarray(im).astype(float)
        for c, col in pal.items():
            sel = M == c; a[sel] = a[sel] * (0.45 if c != 4 else 0.0) + np.array(col) * (0.55 if c != 4 else 1.0)
        sheet.paste(Image.fromarray(a.astype(np.uint8)).resize((th, th)), ((i % 6) * th, (i // 6) * th))
    sheet.save('out/contact.jpg', quality=88)
    print(f'done: {len(index)} tiles from {tried} tries ({time.time() - t0:.0f} s)')


if __name__ == '__main__':
    main()
