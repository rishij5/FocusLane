"""Road-model tracer (v2).

For each chain of OSM ways between junctions:
  1. straighten the photo into a strip along the (smoothed) OSM line: rows every 1 m along, columns every 0.15 m across
  2. per-pixel "pavement" probability from a classifier trained on this route's own photo, labelled automatically from OSM
     (near a centreline = pavement, far from every road = not pavement)
  3. edge evidence: where pavement starts/stops across the road, plus brightness edges that run parallel to the road for
     metres (curbs, gutters), so things that cross the road (driveways, crosswalks, shadows of poles) wash out
  4. one global fit over the whole chain (Viterbi over centre offset and width per metre) that rewards edges at both sides
     and pavement inside, and charges for every sideways step and width change, so the road cannot wobble and short
     occlusions (cars, trees) are bridged
"""
import math
import numpy as np
from scipy.ndimage import gaussian_filter1d, uniform_filter, median_filter

DT = 0.15            # m per column across the road
DS = 1.0             # m per row along the road
C_STEP, W_STEP = 0.3, 0.3
C_MAX = 6.0          # how far the real road may sit from the OSM line (m)
# tuned against baker/trace/dev ground truth (score.py)
PAR = dict(region=0.12, c_cost=0.25, w_cost=0.9, prior=0.04, dv=0.35, along=3.0, pk=3, smooth=6.0)


def resample(P, ds):
    seg = np.hypot(*np.diff(P, axis=0).T); s = np.concatenate([[0], np.cumsum(seg)]); L = s[-1]
    n = max(2, int(L / ds) + 1); u = np.linspace(0, L, n)
    return np.stack([np.interp(u, s, P[:, 0]), np.interp(u, s, P[:, 1])], 1), L


def axis(P, smooth_m=4.0):
    """Resampled, lightly smoothed axis with unit normals (normal points to the right of travel in x/z screen terms)."""
    A, L = resample(P, DS)
    if len(A) > 5:
        k = smooth_m / DS
        B = np.stack([gaussian_filter1d(A[:, 0], k, mode='nearest'), gaussian_filter1d(A[:, 1], k, mode='nearest')], 1)
        B[0], B[-1] = A[0], A[-1]; A = B
    T = np.gradient(A, axis=0); T /= np.maximum(1e-9, np.hypot(*T.T))[:, None]
    N = np.stack([-T[:, 1], T[:, 0]], 1)
    return A, T, N


def strip(A, N, half, sample):
    t = np.arange(-half, half + 1e-6, DT)
    X = A[:, None, 0] + N[:, None, 0] * t[None]; Z = A[:, None, 1] + N[:, None, 1] * t[None]
    rgb, ins = sample(X, Z)
    return rgb, ins, t


def features(rgb):
    r, g, b = rgb[..., 0] / 255, rgb[..., 1] / 255, rgb[..., 2] / 255
    mx = np.maximum(np.maximum(r, g), b); mn = np.minimum(np.minimum(r, g), b)
    v = mx; s = (mx - mn) / np.maximum(mx, 1e-3); exg = 2 * g - r - b
    vm = uniform_filter(v, (3, 9)); tex = np.sqrt(np.maximum(0, uniform_filter(v * v, (3, 9)) - vm * vm))
    sm = uniform_filter(s, (3, 9)); em = uniform_filter(exg, (3, 9))
    return np.stack([r, g, b, v, s, exg, tex, vm, sm, em], -1).astype(np.float32)


class Classifier:
    def __init__(self):
        self.m = None

    def fit(self, Xpos, Xneg, seed=0):
        from sklearn.ensemble import HistGradientBoostingClassifier
        rng = np.random.default_rng(seed); n = min(len(Xpos), len(Xneg), 150000)
        Xp = Xpos[rng.choice(len(Xpos), n, replace=False)]; Xn = Xneg[rng.choice(len(Xneg), n, replace=False)]
        X = np.concatenate([Xp, Xn]); y = np.concatenate([np.ones(n), np.zeros(n)])
        self.m = HistGradientBoostingClassifier(max_iter=120, max_leaf_nodes=31, learning_rate=0.1).fit(X, y)
        return self

    def predict(self, F):
        sh = F.shape[:-1]; return self.m.predict_proba(F.reshape(-1, F.shape[-1]))[:, 1].reshape(sh).astype(np.float32)


def evidence(P, V, ins):
    """Left-edge and right-edge strength per (row, column). Left edge: pavement begins going +t; right edge: it ends."""
    Pm = np.where(ins, P, 0.5)
    Ps = gaussian_filter1d(Pm, 2.0, axis=0)                       # 2 m along the road
    k = PAR['pk']                                                 # baseline across = 2k columns
    dP = np.zeros_like(Ps); dP[:, k:-k] = Ps[:, 2 * k:] - Ps[:, :-2 * k]
    Vs = gaussian_filter1d(np.where(ins, V, np.nan_to_num(np.median(V))), 1.5, axis=0)
    dV = np.zeros_like(Vs); dV[:, 1:-1] = np.abs(Vs[:, 2:] - Vs[:, :-2])
    dV = gaussian_filter1d(dV, PAR['along'], axis=0)                      # only edges that run along the road for metres survive
    dV /= max(1e-3, np.percentile(dV, 95))
    EL = np.clip(dP, 0, None) + PAR['dv'] * np.minimum(dV, 1.5)
    ER = np.clip(-dP, 0, None) + PAR['dv'] * np.minimum(dV, 1.5)
    return EL, ER, Pm


def viterbi(EL, ER, Pm, t, weight, w_exp, w_lo, w_hi):
    """Best (centre, width) per row. Returns centre offsets (m), widths (m), and per-row edge support."""
    region, c_cost, w_cost, prior = PAR['region'], PAR['c_cost'], PAR['w_cost'], PAR['prior']
    nC = int(round(2 * C_MAX / C_STEP)) + 1; cs = -C_MAX + np.arange(nC) * C_STEP
    ws = np.arange(w_lo, w_hi + 1e-6, W_STEP); nW = len(ws)
    t0 = t[0]
    li = np.clip(np.round((cs[:, None] - ws[None] / 2 - t0) / DT).astype(int), 0, len(t) - 1)
    ri = np.clip(np.round((cs[:, None] + ws[None] / 2 - t0) / DT).astype(int), 0, len(t) - 1)
    Q = np.concatenate([np.zeros((len(Pm), 1), np.float32), np.cumsum(Pm - 0.5, axis=1, dtype=np.float32)], 1)
    pri = -prior * (np.maximum(0, np.abs(cs) - 2.0) ** 2)[:, None] - prior * 4 * (np.abs(ws - w_exp) / max(w_exp, 3))[None] ** 2
    n = len(Pm); bp = np.zeros((n, nC, nW), np.int8); D = None
    for i in range(n):
        u = EL[i][li] + ER[i][ri] + region * (Q[i][ri + 1] - Q[i][li]) * DT
        u = weight[i] * u + pri
        if D is None: D = u; continue
        best = np.full_like(D, -1e18); arg = np.zeros(D.shape, np.int8); k = 0
        for dc in (-1, 0, 1):
            for dw in (-1, 0, 1):
                S = np.full_like(D, -1e18)
                cs0 = slice(max(0, dc), nC + min(0, dc)); cs1 = slice(max(0, -dc), nC + min(0, -dc))
                ws0 = slice(max(0, dw), nW + min(0, dw)); ws1 = slice(max(0, -dw), nW + min(0, -dw))
                S[cs1, ws1] = D[cs0, ws0] - c_cost * abs(dc) - w_cost * abs(dw)
                m = S > best; best[m] = S[m]; arg[m] = k; k += 1
        bp[i] = arg; D = best + u
    ci, wi = np.unravel_index(np.argmax(D), D.shape); C = np.zeros(n, int); W = np.zeros(n, int)
    for i in range(n - 1, -1, -1):
        C[i], W[i] = ci, wi
        if i:
            k = bp[i, ci, wi]; dc, dw = k // 3 - 1, k % 3 - 1; ci, wi = ci + dc, wi + dw
    c, w = cs[C], ws[W]
    sL = EL[np.arange(n), li[C, W]]; sR = ER[np.arange(n), ri[C, W]]
    inside = (Q[np.arange(n), ri[C, W] + 1] - Q[np.arange(n), li[C, W]]) / np.maximum(1, ri[C, W] - li[C, W] + 1) + 0.5
    return c, w, sL, sR, inside


def smooth_fit(c, w, weight, sigma=None):
    sigma = sigma or PAR['smooth']
    """Turn the Viterbi staircase into a smooth centre and a piecewise-flat width."""
    wt = np.maximum(weight, 0.05)
    cc = gaussian_filter1d(c * wt, sigma, mode='nearest') / gaussian_filter1d(wt, sigma, mode='nearest')
    ww = median_filter(w, size=9, mode='nearest')
    return cc, ww
