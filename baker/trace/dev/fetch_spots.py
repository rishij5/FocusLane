"""Fetch Esri z20 tiles covering each test spot (lat, lon, radius m) into <cache>/<z>/<x>/<y>.jpg."""
import json, math, os, sys
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from run import Tiles
spots, cache = json.load(open(sys.argv[1])), sys.argv[2]
need = set()
for s in spots:
    z = s.get('z', 20); T = Tiles(z, cache); mpp = 156543.03 * math.cos(math.radians(s['lat'])) / 2 ** z
    px, py = T.pix(s['lat'], s['lon']); r = s.get('r', 120) / mpp
    for x in range(int((px - r) // 256), int((px + r) // 256) + 1):
        for y in range(int((py - r) // 256), int((py + r) // 256) + 1): need.add((z, x, y))
print(len(need), 'tiles')
def go(k):
    z, x, y = k; Tiles(z, cache).fetch((x, y))
with ThreadPoolExecutor(8) as ex: list(ex.map(go, sorted(need)))
