import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Road surface from the trained road model (U-Net, trained on Washington DC open data, CC BY 4.0) in place of MobileSAM
# prompts. Runs on CPU with onnxruntime. Writes the same sam_mask.npy the later steps read, plus the class map.
#   classes: 0 other ground, 1 roadway, 2 median or island, 3 other paved, 4 curb line, 5 sidewalk (v2)
import json, math, time, numpy as np
from PIL import Image
import onnxruntime as ort
MODEL = os.environ.get('ROAD_MODEL', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'weights', 'road_model.onnx'))
img = np.asarray(Image.open(WD + '/m_sat.png').convert('RGB'), np.float32) / 255
x = (img - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
sess = ort.InferenceSession(MODEL, providers=['CPUExecutionProvider'])
H_, W_ = x.shape[:2]; T = 768; M = 96                 # windows of 768 px (115 m) overlapping by 96 px each side
acc = None; wt = np.zeros((H_, W_), np.float32)
ramp = np.minimum(1, np.minimum(np.arange(T) + 1, T - np.arange(T)) / M); win = np.outer(ramp, ramp).astype(np.float32)   # blend the seams
starts = lambda n: sorted(set(list(range(0, max(1, n - T), T - 2 * M)) + [max(0, n - T)]))
t0 = time.time()
for i0 in starts(H_):
    for j0 in starts(W_):
        tile = x[i0:i0 + T, j0:j0 + T]; h, w = tile.shape[:2]
        pad = np.zeros((T, T, 3), np.float32); pad[:h, :w] = tile
        lg = sess.run(None, {'image': pad.transpose(2, 0, 1)[None]})[0][0]
        if acc is None: acc = np.zeros((lg.shape[0], H_, W_), np.float32)
        p = np.exp(lg - lg.max(0)); p /= p.sum(0)
        acc[:, i0:i0 + h, j0:j0 + w] += p[:, :h, :w] * win[:h, :w]; wt[i0:i0 + h, j0:j0 + w] += win[:h, :w]
P = acc / np.maximum(wt, 1e-6); cls = P.argmax(0).astype(np.uint8)
np.save(WD + '/model_prob.npy', P.astype(np.float16)); np.save(WD + '/model_cls.npy', cls)
# the road surface for the curb steps: roadway, plus curb-line pixels that sit between roadway pixels
from scipy import ndimage as ndi
road = cls == 1
road |= (cls == 4) & ndi.binary_dilation(road, iterations=3)
# Fill: the model can miss bright new concrete with bare fields around it (Teel). Pale, grey pixels that are joined to
# the model's road are road too, minus sidewalks; this only extends road the model found, never starts new road.
mx = img.max(-1); mn = img.min(-1)
Vs = ndi.uniform_filter(mx, 7); Ss = ndi.uniform_filter((mx - mn) / np.maximum(mx, 1e-3), 7)
pale = ndi.binary_opening((Vs > float(os.environ.get('PALE_V', 0.60))) & (Ss < float(os.environ.get('PALE_S', 0.20))), iterations=2)
side = ndi.binary_dilation(cls == 5, iterations=3)
lab, _ = ndi.label((pale | road | (cls == 3)) & ~side); keep = np.unique(lab[road]); keep = keep[keep > 0]
filled = ndi.binary_closing(np.isin(lab, keep), iterations=3) & (cls != 5)
print(f'  pale-concrete fill: road {road.mean():.3f} -> {filled.mean():.3f} of the area')
road = filled
np.save(WD + '/sam_mask.npy', road)
pal = np.array([[0, 0, 0], [60, 120, 255], [40, 220, 80], [200, 160, 60], [255, 40, 40], [230, 230, 230]], np.uint8)
o = (np.asarray(Image.open(WD + '/m_sat.png').convert('RGB')) * 0.5 + pal[cls] * 0.5).astype(np.uint8)
Image.fromarray(o).resize((1000, 1000)).save(WD + '/model_classes.jpg', quality=88)
print(f'road model: {len(starts(H_)) * len(starts(W_))} windows, road {road.mean():.2f} of the area, medians {(cls == 2).mean():.3f} ({time.time() - t0:.0f} s)')
