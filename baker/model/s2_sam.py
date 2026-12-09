import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import sys, json, math, time, numpy as np
sys.path.insert(0, SAM)
from mobile_sam import sam_model_registry, SamPredictor
from PIL import Image
img = np.asarray(Image.open(WD+'/m_sat.png').convert('RGB'))
sam = sam_model_registry['vit_t'](checkpoint=os.path.join(SAM,'weights','mobile_sam.pt')); sam.eval()
pr = SamPredictor(sam)
from common import *
d = json.load(open(ROUTE+'/route.json')); lat0, lon0 = d['origin']
kx = 111320 * math.cos(math.radians(lat0)); kz = 110540
cx, cz = (lon - lon0) * kx, (lat0 - lat) * kz; nodes = d['net']['nodes']
masks = []
from scipy import ndimage as ndi
COR = np.zeros(img.shape[:2], bool)
sys.path.insert(0,os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','trace')); import run2
tr = json.load(open(ROUTE+'/trace.json'))['ways']
v = img.astype(float); mx = v.max(-1); mn = v.min(-1); sat = (mx - mn) / np.maximum(mx, 1)
WAYS = [w for w in d['net']['ways'] if w['t'].get('highway') in ('tertiary', 'residential', 'secondary', 'primary')]
for w in WAYS:
    T = tr.get(w['id']); hw0 = T['st'][len(T['st']) // 2][2] if T and T['st'] else run2.expected_width(w['t'])[0] / 2
    pts = [nodes[n][:2] for n in w['nds'] if n in nodes]; L = np.zeros(img.shape[:2], bool)
    for a, b in zip(pts, pts[1:]):
        for t_ in np.linspace(0, 1, int(math.hypot(b[0] - a[0], b[1] - a[1]) / 0.3) + 2):
            j = int((a[0] + (b[0] - a[0]) * t_ - cx + H) / S); i = int((a[1] + (b[1] - a[1]) * t_ - cz + H) / S)
            if 0 <= i < NPX and 0 <= j < NPX: L[i, j] = True
    if L.any(): COR |= ndi.distance_transform_edt(~L) * S < hw0 + 2.5
# junctions: curb returns and the gap between median noses lie outside the road corridors
deg = {}
for w in WAYS:
    for k, nd in enumerate(w['nds']): deg[nd] = deg.get(nd, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
JM = np.zeros(img.shape[:2], bool)
for nd, g in deg.items():
    if g >= 3 and nd in nodes:
        j = int((nodes[nd][0] - cx + H) / S); i = int((nodes[nd][1] - cz + H) / S)
        if 0 <= i < NPX and 0 <= j < NPX: JM[i, j] = True
if JM.any(): COR |= ndi.distance_transform_edt(~JM) * S < 22
# MobileSAM sees 150 m (1000 px) at a time: run it on overlapping tiles of the region and stitch (a pixel is road if
# any tile's accepted prompt covered it; each tile keeps only prompts well inside it, so tile edges do not matter)
T_ = 1000; STEP = 700; VOTE = np.zeros(img.shape[:2], bool); nprompt = 0
starts = lambda n: sorted(set([min(k, max(0, n - T_)) for k in range(0, max(1, n - T_ + STEP), STEP)] + [max(0, n - T_)]))
for i0 in starts(img.shape[0]):
  for j0 in starts(img.shape[1]):
    t = time.time(); pr.set_image(img[i0:i0 + T_, j0:j0 + T_]); CORt = COR[i0:i0 + T_, j0:j0 + T_]; satt = sat[i0:i0 + T_, j0:j0 + T_]
    print('  tile', i0, j0, 'embed', round(time.time() - t, 1), 's', flush=True)
    for w in WAYS:
        pts = [nodes[n][:2] for n in w['nds'] if n in nodes]; P = []
        for a, b in zip(pts, pts[1:]):
            for t_ in np.linspace(0, 1, max(2, int(math.hypot(b[0] - a[0], b[1] - a[1]) / 12))):
                x = a[0] + (b[0] - a[0]) * t_; z = a[1] + (b[1] - a[1]) * t_; j = (x - cx + H) / S; i = (z - cz + H) / S
                if i0 + 20 < i < i0 + T_ - 20 and j0 + 20 < j < j0 + T_ - 20: P.append([j - j0, i - i0])
        if len(P) < 2: continue
        P = np.array(P); hw = run2.expected_width(w['t'])[0] / 2
        T = tr.get(w['id']); hw = T['st'][len(T['st']) // 2][2] if T and T['st'] else hw
        for k in range(0, len(P), 3):
            q = P[k:k + 3]
            # negatives just outside both curbs: "not this" (sidewalk, parkway, median)
            dvec = (P[min(len(P) - 1, k + 1)] - P[max(0, k - 1)]); dvec = dvec / max(1e-6, np.hypot(*dvec)); nv = np.array([-dvec[1], dvec[0]])
            off = (hw + 2.5) / S
            neg = np.concatenate([q + nv * off, q - nv * off]); neg = neg[(neg > 5).all(1) & (neg < T_ - 5).all(1)]
            m, sc, _ = pr.predict(point_coords=q, point_labels=np.ones(len(q)), multimask_output=True)
            outf = [(m[i] & ~CORt).sum() / max(1, m[i].sum()) for i in range(3)]
            best = min(range(3), key=lambda i: (round(outf[i], 2), -sc[i]))
            if outf[best] > 0.15: continue            # this prompt spilled onto sidewalks/yards: skip it
            mk = m[best]
            if satt[mk].mean() > 0.24: continue        # brown dirt, not a paved road
            VOTE[i0:i0 + T_, j0:j0 + T_] |= mk; nprompt += 1
U = VOTE & COR; np.save(WD+'/sam_mask.npy', U)
o = img.copy(); o[U] = (0.55 * o[U] + 0.45 * np.array([255, 0, 255])).astype(np.uint8)
Image.fromarray(o).resize((800, 800)).save(WD+'/sam1.jpg', quality=85); print(nprompt, 'prompts')
