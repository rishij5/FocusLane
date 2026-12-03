"""Score a trace.json against hand-checked ground-truth road edges.

  python baker/trace/dev/score.py routes/prosper-teel/trace.json baker/trace/dev/gt_prosper.json

Ground truth: edges of the driving pavement (curb line or pavement/grass boundary), as world-coordinate polylines
sampled every 0.5 m. For each ground-truth point we take the distance to the nearest traced edge.
"""
import json, math, sys
import numpy as np
from scipy.spatial import cKDTree


def edges(trace):
    pts = []
    for r in json.load(open(trace))['ways'].values():
        st = np.array(r['st'], float)
        if len(st) < 2: continue
        D = np.gradient(st[:, :2], axis=0); D /= np.maximum(1e-9, np.hypot(*D.T))[:, None]; Nn = np.stack([-D[:, 1], D[:, 0]], 1)
        for sd in (-1, 1):
            E = st[:, :2] + Nn * st[:, 2:3] * sd
            for a, b in zip(E, E[1:]):           # densify to 0.25 m
                n = max(1, int(math.hypot(*(b - a)) / 0.25))
                pts.extend(a + (b - a) * k / n for k in range(n))
    return np.array(pts)


def score(trace, gtf, verbose=True):
    T = cKDTree(edges(trace)); gt = json.load(open(gtf)); allv = []; rows = []
    for name, lines in gt.items():
        v = np.concatenate([T.query(np.array(l['pts']))[0] for l in lines]); allv.append(v)
        rows.append((name, np.median(v), np.percentile(v, 90), np.mean(v < 0.5)))
    v = np.concatenate(allv)
    if verbose:
        for r in rows: print(f'  {r[0]:12s} median {r[1]:.2f} m  p90 {r[2]:.2f} m  within 0.5 m {r[3] * 100:3.0f}%')
        print(f'  ALL          median {np.median(v):.2f} m  p90 {np.percentile(v, 90):.2f} m  within 0.5 m {np.mean(v < 0.5) * 100:3.0f}%  within 1 m {np.mean(v < 1) * 100:3.0f}%')
    return dict(median=float(np.median(v)), p90=float(np.percentile(v, 90)), w05=float(np.mean(v < 0.5)), w1=float(np.mean(v < 1)))


if __name__ == '__main__':
    score(sys.argv[1], sys.argv[2])
