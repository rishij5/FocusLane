# Probe TxGIO Data Hub: list Austin quarter-quads of StratMap21 and read a window straight out of one zip over HTTP.
import json, urllib.request, time, sys
import rasterio
from rasterio.windows import Window
C = '3e1530dc-d5be-4683-811b-9d4b162f0aa9'
res = []; url = f'https://api.tnris.org/api/v1/resources/?collection_id={C}&limit=1000'
while url:
    d = json.loads(urllib.request.urlopen(url, timeout=120).read()); res += d['results']; url = d.get('next')
print('resources', len(res))
print('keys', list(res[0].keys()))
big = sorted(res, key=lambda r: -int(r.get('filesize') or 0))[:25]
for r in big: print(int(r['filesize'] or 0) // 2**20, 'MB', r.get('area_type_name'), r['resource'].split('/')[-1])
r = [r for r in res if 'Montopolis' in str(r.get('area_type_name'))][0]
z = r['resource']; print('zip', z)
import subprocess
from osgeo import gdal
t0 = time.time(); lst = gdal.ReadDir('/vsizip//vsicurl/' + z); print('contents', lst, f'{time.time()-t0:.1f}s')
img = [f for f in lst if f.lower().endswith(('.jp2', '.tif', '.tiff'))][0]
p = f'/vsizip//vsicurl/{z}/{img}'
t0 = time.time()
with rasterio.open(p) as ds:
    print(ds.crs, ds.res, ds.width, ds.height, ds.count, ds.bounds, f'{time.time()-t0:.1f}s')
    t0 = time.time(); a = ds.read([1, 2, 3], window=Window(ds.width // 2, ds.height // 2, 768, 768)); print('window', a.shape, a.mean(), f'{time.time()-t0:.1f}s')
    from PIL import Image; import numpy as np, os; os.makedirs('out', exist_ok=True); Image.fromarray(np.moveaxis(a, 0, -1)).save('out/hub_window.jpg')
