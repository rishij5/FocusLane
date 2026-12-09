# Training-data probe (Washington DC open data, CC BY 4.0): for a few sample spots, fetch the 2023 3-inch orthophoto
# and DDOT's lane-line maps, draw the lines over the photo, and measure how well they line up.
#   Imagery: DC OCTO "Aerial Photography (Orthophoto) - 2023", CC BY 4.0
#   Lines:   DDOT "Markings Condition Assessment - White Lines / Yellow Lines", "Pavement Marking", CC BY 4.0
# Output (in out/): one overlay per spot, the raw photo + label mask, and summary.json with the measured offsets.
import json, math, os, sys, time, urllib.parse, urllib.request
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates

IMG = 'https://imagery.dcgis.dc.gov/dcgis/rest/services/Ortho/Ortho_2023/ImageServer/exportImage'
LAYERS = {
    'white': 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Transportation_Plans_Projects_Study_WebMercator/MapServer/1/query',
    'yellow': 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Transportation_Plans_Projects_Study_WebMercator/MapServer/2/query',
    'marking': 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Transportation_Traffic_Calming_WebMercator/MapServer/96/query',
    # planimetrics (CC BY 4.0): curb lines and road / median polygons; 2023 matches the 2023 photo, 2021 as fallback
    'curb': ['https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2023/MapServer/3/query',
             'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2021/MapServer/3/query'],
    'road': ['https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2023/MapServer/10/query',
             'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/Planimetrics_2021/MapServer/10/query'],
}
# arterials with lane lines, turn bays and medians (lat, lon)
SPOTS = {
    'georgia_ave': (38.95230, -77.02750),
    'mass_ave_nw': (38.94420, -77.09380),
    'rhode_island_ne': (38.92160, -76.99220),
    'benning_rd': (38.89620, -76.95270),
    'penn_ave_se': (38.87380, -76.97100),
    'south_dakota_ave': (38.93250, -76.98650),
}
SIZE_M = 150.0; PX = 0.1          # 150 m squares at 10 cm per pixel
R = 6378137.0


def merc(lat, lon):
    return R * math.radians(lon), R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def get(url, params, binary=False, tries=3):
    q = url + '?' + urllib.parse.urlencode(params)
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(q, headers={'User-Agent': 'FocusLane-baker'}), timeout=120) as r:
                b = r.read()
            return b if binary else json.loads(b)
        except Exception as e:
            print('   retry', k + 1, e, flush=True); time.sleep(3 * (k + 1))
    raise RuntimeError('failed: ' + q[:200])


def main():
    os.makedirs('out', exist_ok=True); summary = {}
    for name, (lat, lon) in SPOTS.items():
        print('==', name, flush=True)
        cx, cy = merc(lat, lon); k = 1 / math.cos(math.radians(lat))      # mercator metres per ground metre
        half = SIZE_M / 2 * k; n = int(SIZE_M / PX)
        bbox = (cx - half, cy - half, cx + half, cy + half)
        try:
            jpg = get(IMG, dict(bbox=','.join(f'{v:.3f}' for v in bbox), bboxSR=3857, imageSR=3857, size=f'{n},{n}', format='jpg', f='image'), binary=True)
        except Exception as e:
            print('   image failed:', e); summary[name] = dict(error=str(e)); continue
        open(f'out/{name}_photo.jpg', 'wb').write(jpg)
        img = Image.open(f'out/{name}_photo.jpg').convert('RGB'); n = img.size[0]
        to_px = lambda x, y: ((x - bbox[0]) / (bbox[2] - bbox[0]) * n, (bbox[3] - y) / (bbox[3] - bbox[1]) * n)
        lines = {}
        for lay, urls in LAYERS.items():
            gj = {'features': []}
            for url in (urls if isinstance(urls, list) else [urls]):
              try:
                gj = get(url, dict(geometry=','.join(f'{v:.3f}' for v in bbox), geometryType='esriGeometryEnvelope', inSR=3857, outSR=3857,
                                   spatialRel='esriSpatialRelIntersects', outFields='*', returnGeometry='true', f='geojson'))
                if 'features' in gj: print('   ', lay, 'from', url.split('/rest/services/')[1].split('/query')[0], flush=True); break
              except Exception as e:
                print('   layer', lay, 'failed at', url.split('/rest/services/')[1], e); gj = {'features': []}
            segs = []; kinds = {}
            for ft in gj.get('features', []):
                g = ft.get('geometry') or {}; t = g.get('type')
                parts = g['coordinates'] if t == 'MultiLineString' else [g['coordinates']] if t == 'LineString' else \
                        [r for p in g['coordinates'] for r in p] if t == 'MultiPolygon' else g['coordinates'] if t == 'Polygon' else \
                        [[g['coordinates']]] if t == 'Point' else []
                for p in parts:
                    segs.append([to_px(*q[:2]) for q in p])
                props = ft.get('properties') or {}
                for key in ('DESCRIPTION', 'FEATURECODE', 'FEATURE_TYPE', 'TYPE', 'MARKINGDETAIL', 'MARKING_TYPE', 'MARKINGTYPE', 'DESCRIPTION', 'LINE_TYPE', 'LINETYPE', 'STYLE'):
                    if key in props and props[key] is not None: kinds[str(props[key])] = kinds.get(str(props[key]), 0) + 1
            lines[lay] = segs
            print(f'   {lay}: {len(gj.get("features", []))} features, kinds {dict(list(kinds.items())[:8])}', flush=True)
        # label mask: lines 15 cm wide (a 4-6 inch stripe)
        mask = Image.new('L', (n, n), 0); md = ImageDraw.Draw(mask)
        for lay, segs in lines.items():
            if lay not in ('white', 'yellow', 'marking'): continue
            for s in segs:
                if len(s) >= 2: md.line(s, fill=255, width=max(1, int(round(0.15 / PX))))
        mask.save(f'out/{name}_lines.png')
        # how well do the map lines sit on the paint? brightness under the lines, for shifts of up to +-1.5 m
        lum = np.asarray(img.convert('L'), float); th = ndi.gaussian_filter(lum - ndi.grey_opening(lum, size=(9, 9)), 1.0)
        m = np.asarray(mask) > 0; yy, xx = np.nonzero(m)
        best = None; grid = np.arange(-15, 16, 1)
        score = np.zeros((len(grid), len(grid)))
        if len(yy) > 50:
            sel = np.random.default_rng(0).choice(len(yy), min(20000, len(yy)), replace=False); yy, xx = yy[sel], xx[sel]
            for a, dy in enumerate(grid):
                for b, dx in enumerate(grid):
                    score[a, b] = map_coordinates(th, [yy + dy, xx + dx], order=1, mode='nearest').mean()
            a, b = np.unravel_index(score.argmax(), score.shape); base = np.median(th)
            best = dict(shift_east_m=round(float(grid[b] * PX), 2), shift_south_m=round(float(grid[a] * PX), 2),
                        paint_contrast_at_zero=round(float(score[15, 15] / max(1e-3, base)), 2), paint_contrast_best=round(float(score[a, b] / max(1e-3, base)), 2))
        # curbs: brightness step under the curb lines, for shifts of up to +-1.5 m
        cm = Image.new('L', (n, n), 0); cd = ImageDraw.Draw(cm)
        for s_ in lines.get('curb', []):
            if len(s_) >= 2: cd.line(s_, fill=255, width=1)
        gy, gx = np.gradient(ndi.gaussian_filter(lum, 1.5)); G = np.hypot(gx, gy); cy_, cx_ = np.nonzero(np.asarray(cm) > 0); curb = None
        if len(cy_) > 50:
            sc2 = np.array([[map_coordinates(G, [cy_ + dy, cx_ + dx], order=1, mode='nearest').mean() for dx in grid] for dy in grid])
            a2, b2 = np.unravel_index(sc2.argmax(), sc2.shape)
            curb = dict(shift_east_m=round(float(grid[b2] * PX), 2), shift_south_m=round(float(grid[a2] * PX), 2), edge_at_zero=round(float(sc2[15, 15] / max(1e-3, np.median(G))), 2), edge_best=round(float(sc2[a2, b2] / max(1e-3, np.median(G))), 2))
        summary[name] = dict(lat=lat, lon=lon, features={k: len(v) for k, v in lines.items()}, paint_alignment=best, curb_alignment=curb)
        print('  ', summary[name], flush=True)
        # overlay
        ov = img.copy(); d = ImageDraw.Draw(ov)
        col = dict(white=(255, 40, 40), yellow=(255, 160, 0), marking=(255, 0, 255), curb=(0, 255, 255), road=(60, 120, 255))
        for lay, segs in lines.items():
            for s in segs:
                if len(s) >= 2: d.line(s, fill=col[lay], width=3)
                elif len(s) == 1: x, y = s[0]; d.ellipse([x - 6, y - 6, x + 6, y + 6], outline=col[lay], width=3)
        d.text((10, 10), f'{name}  cyan=curbs  blue=road/median polygons  orange=marking condition segments  magenta=intersection markings   (DC OCTO / DDOT, CC BY 4.0)', fill=(255, 255, 0))
        ov.resize((n // 2, n // 2)).save(f'out/{name}_overlay.jpg', quality=88)
    json.dump(summary, open('out/summary.json', 'w'), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == '__main__':
    main()
