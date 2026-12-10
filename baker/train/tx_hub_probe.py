# Probe TxGIO Data Hub: download one Austin 6-inch quarter-quad zip, list it, read a window.
import zipfile, time, os, subprocess, glob
import numpy as np, rasterio
from rasterio.windows import Window
from PIL import Image
Z = 'https://data.geographic.texas.gov/3e1530dc-d5be-4683-811b-9d4b162f0aa9/resources/stratmap21-caparea-brazos-kerr_3097432_nccir-doqq.zip'
print(subprocess.run(['curl', '-sSI', Z], capture_output=True, text=True).stdout)
t0 = time.time(); subprocess.run(['curl', '-sS', '-o', '/tmp/q.zip', Z], check=True); print('download', os.path.getsize('/tmp/q.zip') >> 20, 'MB', f'{time.time()-t0:.0f}s')
zf = zipfile.ZipFile('/tmp/q.zip'); [print(' ', i.filename, i.file_size >> 20, 'MB', i.compress_type) for i in zf.infolist()]
t0 = time.time(); zf.extractall('/tmp/q'); print('unzip', f'{time.time()-t0:.0f}s')
os.makedirs('out', exist_ok=True)
for p in sorted(glob.glob('/tmp/q/**/*', recursive=True)):
    if not p.lower().endswith(('.jp2', '.tif', '.tiff')): continue
    t0 = time.time()
    with rasterio.open(p) as ds:
        print(p, ds.crs, ds.res, ds.width, ds.height, ds.count, ds.dtypes[0], ds.bounds)
        a = ds.read([1, 2, 3], window=Window(ds.width // 2, ds.height // 2, 768, 768)); print('  window', a.shape, a.mean(), f'{time.time()-t0:.1f}s')
        Image.fromarray(np.moveaxis(a, 0, -1)).save('out/' + os.path.basename(p) + '.jpg')
