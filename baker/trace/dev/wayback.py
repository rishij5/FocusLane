"""Fetch the distinct past Esri World Imagery captures (Wayback archive) of one area, for development.

  python baker/trace/dev/wayback.py lat lon radius_m out_dir [--zoom 20] [--max 6]

Walks the Wayback releases newest to oldest, fetches the tiles covering the area, and keeps a release only when its
tiles differ from every capture already kept. Writes out_dir/<release>/<z>/<x>/<y>.jpg and out_dir/manifest.json.
"""
import argparse, hashlib, json, math, os, urllib.request
from concurrent.futures import ThreadPoolExecutor
CONFIGS = ['https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json',
           'https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/dev/waybackconfig.json']
TILE = 'https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/{r}/{z}/{y}/{x}'
UA = {'User-Agent': 'FocusLane-baker (github.com/rishij5/FocusLane)'}


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as f: return f.read()


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('lat', type=float); ap.add_argument('lon', type=float); ap.add_argument('r', type=float)
    ap.add_argument('out'); ap.add_argument('--zoom', type=int, default=20); ap.add_argument('--max', type=int, default=6); ap.add_argument('--releases', type=int, default=60)
    a = ap.parse_args(); z = a.zoom
    cfg = None
    for u in CONFIGS:
        try: cfg = json.loads(get(u)); break
        except Exception as e: print('config', u, e)
    rel = sorted(((int(k), v.get('itemTitle', '')) for k, v in cfg.items()), key=lambda kv: kv[1], reverse=True)
    print(len(rel), 'releases; newest', rel[0][1])
    n = 2 ** z; mpp = 156543.03 * math.cos(math.radians(a.lat)) / n * 256 / 256
    fx = (a.lon + 180) / 360 * n * 256; fy = (1 - math.log(math.tan(math.radians(a.lat)) + 1 / math.cos(math.radians(a.lat))) / math.pi) / 2 * n * 256
    rp = a.r / (156543.03 * math.cos(math.radians(a.lat)) / n)
    tiles = [(x, y) for x in range(int((fx - rp) // 256), int((fx + rp) // 256) + 1) for y in range(int((fy - rp) // 256), int((fy + rp) // 256) + 1)]
    print(len(tiles), 'tiles per capture')
    kept, seen = [], set()
    for r, title in rel[:a.releases]:
        def one(xy):
            try: return xy, get(TILE.format(r=r, z=z, y=xy[1], x=xy[0]))
            except Exception: return xy, None
        with ThreadPoolExecutor(8) as ex: got = list(ex.map(one, tiles))
        if any(b is None for _, b in got): print(r, title, 'missing tiles'); continue
        h = hashlib.md5(b''.join(b for _, b in got)).hexdigest()
        if h in seen: continue
        seen.add(h); kept.append(dict(release=r, title=title))
        for (x, y), b in got:
            p = f'{a.out}/{r}/{z}/{x}'; os.makedirs(p, exist_ok=True); open(f'{p}/{y}.jpg', 'wb').write(b)
        print('kept', r, title)
        if len(kept) >= a.max: break
    json.dump(dict(lat=a.lat, lon=a.lon, r=a.r, zoom=z, captures=kept), open(f'{a.out}/manifest.json', 'w'), indent=1)


if __name__ == '__main__':
    main()
