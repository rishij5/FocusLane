"""Does Esri serve real detail past zoom 20 here? Fetch the same 64 m patch at z20, z21, z22 and compare fine detail
with an upsampled copy of the zoom below (real detail >> 1.0; upsampled only ~1.0). Saves the patches to out/."""
import io, math, sys, os, urllib.request, numpy as np
from PIL import Image
lat, lon = float(sys.argv[1]), float(sys.argv[2]); os.makedirs('out', exist_ok=True)
URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
def tile(z, x, y):
    req = urllib.request.Request(URL.format(z=z, x=x, y=y), headers={'User-Agent': 'FocusLane-dev'})
    with urllib.request.urlopen(req, timeout=60) as f: return Image.open(io.BytesIO(f.read())).convert('RGB')
def patch(z, half_m=32):
    n = 2 ** z; xf = (lon + 180) / 360 * n; yf = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n
    mpp = 40075016.686 * math.cos(math.radians(lat)) / n / 256; hp = int(half_m / mpp)
    px, py = int(xf * 256), int(yf * 256); x0, y0, x1, y1 = px - hp, py - hp, px + hp, py + hp
    out = Image.new('RGB', (x1 - x0, y1 - y0))
    for ty in range(y0 // 256, y1 // 256 + 1):
        for tx in range(x0 // 256, x1 // 256 + 1):
            try: out.paste(tile(z, tx, ty), (tx * 256 - x0, ty * 256 - y0))
            except Exception as e: print('z', z, 'tile missing', e)
    return out, mpp
def hf(a):
    a = np.asarray(a.convert('L'), np.float32); return float(np.abs(np.diff(a, axis=0)).mean() + np.abs(np.diff(a, axis=1)).mean())
prev = None; base = None
for z in (19, 20, 21, 22, 23):
    im, mpp = patch(z); im.save(f'out/z{z}.png')
    a = np.asarray(im.convert('L'), np.float32)
    if z == 20: base = a
    if base is not None and z > 20:
        dn = np.asarray(im.convert('L').resize(base.shape[::-1], Image.BOX), np.float32)
        c = float(np.corrcoef(dn.ravel(), base.ravel())[0, 1])
        print(f'   z{z}: mean {a.mean():.0f} std {a.std():.0f}; downsampled to z20 matches z20: r={c:.2f}')
    if prev is not None:
        up = prev.resize(im.size, Image.BICUBIC); r = hf(im) / max(hf(up), 1e-6)
        print(f'z{z}: {mpp*100:.1f} cm/px, detail vs upsampled z{z-1}: {r:.2f}', flush=True)
    else: print(f'z{z}: {mpp*100:.1f} cm/px')
    prev = im
