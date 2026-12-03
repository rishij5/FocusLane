"""Trace real road geometry from sharp aerial imagery (Esri World Imagery, ~12-25 cm).

For each drivable OSM way:
  1. straighten a strip of the photo along the mapped line;
  2. find both pavement edges in 8 m windows (pavement is grey: low colour saturation; grass and dirt are not);
  3. reject windows at junctions, driveways and cars; smooth what remains into continuous edges;
  4. re-straighten the photo along the measured centre and read the lane lines in it:
     each line's offset, solid or dashed, white or yellow;
  5. output stations every 2 m: centre point, left/right edge offsets, lane lines.
"""
import math
import numpy as np
from scipy.ndimage import gaussian_filter1d, median_filter

DS = 0.25   # m between strip rows

def _otsu(x, lo, hi):
    h, e = np.histogram(x, bins=64, range=(0, 0.8)); c = (e[:-1] + e[1:]) / 2; best, bt = -1, 0.3
    for k in range(1, 63):
        w0 = h[:k].sum(); w1 = h[k:].sum()
        if w0 == 0 or w1 == 0: continue
        m0 = (h[:k] * c[:k]).sum() / w0; m1 = (h[k:] * c[k:]).sum() / w1; v = w0 * w1 * (m0 - m1) ** 2
        if v > best: best, bt = v, e[k]
    return float(np.clip(bt, lo, hi))

def resample(P, ds=DS):
    seg = np.diff(P, axis=0); L = np.hypot(*seg.T); cum = np.r_[0, np.cumsum(L)]
    s = np.arange(0, cum[-1], ds)
    x = np.interp(s, cum, P[:, 0]); z = np.interp(s, cum, P[:, 1])
    tx = np.gradient(x); tz = np.gradient(z)
    tx = gaussian_filter1d(tx, 4); tz = gaussian_filter1d(tz, 4)
    n = np.hypot(tx, tz) + 1e-9; tx /= n; tz /= n
    return s, x, z, tx, tz

def strip(sample, x, z, tx, tz, W, do):
    o = np.arange(-W, W + 1e-6, do)
    X = x[:, None] + (-tz)[:, None] * o[None, :]; Z = z[:, None] + tx[:, None] * o[None, :]
    v, ins = sample(X, Z)
    return v, ins, o

def _features(v):
    R, G, B = v[..., 0], v[..., 1], v[..., 2]
    L = (R + G + B) / 3
    mx = np.maximum(np.maximum(R, G), B); mn = np.minimum(np.minimum(R, G), B)
    return L, (mx - mn) / (mx + 1), (R + G) / 2 - B

def edges(v, o, do, hw_exp):
    """pavement edges per 8 m window (2 m step); offsets relative to the strip centre, NaN where unreliable"""
    L, sat, _ = _features(v)
    thr = _otsu(sat.ravel(), 0.22, 0.36)
    c0 = len(o) // 2
    win = int(8 / DS); step = int(2 / DS); rows, el, er = [], [], []
    for a in range(0, max(1, len(v) - win + 1), step):
        S = gaussian_filter1d(sat[a:a + win].mean(0), 1.0)
        ok = S < thr
        runs = []; st = None
        for j in range(len(o)):
            if ok[j] and st is None: st = j
            if (not ok[j] or j == len(o) - 1) and st is not None: runs.append((st, j if ok[j] else j - 1)); st = None
        runs = [r for r in runs if (r[1] - r[0]) * do > 2.4]
        rows.append(a + win // 2)
        if not runs: el.append(np.nan); er.append(np.nan); continue
        lft, rgt = min(runs, key=lambda r: 0 if r[0] <= c0 <= r[1] else min(abs(r[0] - c0), abs(r[1] - c0)))
        if lft == 0 or rgt == len(o) - 1: el.append(np.nan); er.append(np.nan); continue   # runs off the window: open pavement
        def cross(j0, j1):
            a0, a1 = S[j0] - thr, S[j1] - thr
            return o[j0] + (o[j1] - o[j0]) * (a0 / (a0 - a1)) if a0 != a1 else o[j0]
        l, r = cross(lft - 1, lft), cross(rgt, rgt + 1)
        if r - l < 0.55 * 2 * hw_exp or r - l > 2.0 * 2 * hw_exp + 4: el.append(np.nan); er.append(np.nan); continue
        el.append(l); er.append(r)
    return np.array(rows), np.array(el), np.array(er), thr

def robust_smooth(y, keep_gap=10):
    """running-median outlier rejection, then gentle smoothing; gaps up to keep_gap samples are bridged"""
    y = y.copy(); n = len(y); ok = ~np.isnan(y)
    if ok.sum() < 4: return np.full(n, np.nan)
    idx = np.arange(n)
    f = np.interp(idx, idx[ok], y[ok])
    med = median_filter(f, size=9, mode='nearest')
    bad = ok & (np.abs(y - med) > 0.5)
    y[bad] = np.nan; ok = ~np.isnan(y)
    if ok.sum() < 4: return np.full(n, np.nan)
    f = np.interp(idx, idx[ok], y[ok])
    f = gaussian_filter1d(median_filter(f, size=5, mode='nearest'), 2.0)
    # blank long gaps (no evidence there)
    gap = np.zeros(n, int); run = 0
    for i in range(n): run = 0 if ok[i] else run + 1; gap[i] = run
    run = 0
    for i in range(n - 1, -1, -1): run = 0 if ok[i] else run + 1; gap[i] = min(gap[i], run) if not ok[i] else 0
    f[gap > keep_gap] = np.nan
    return f

def lane_lines(v, o, do, el, er):
    """lane lines in a strip straightened on the measured centre: windows of 16 m every 4 m"""
    L, _, yel = _features(v)
    base = median_filter(L, size=(1, max(7, int(1.6 / do) | 1)), mode='nearest')
    rdg = L - base
    ybase = median_filter(yel, size=(1, max(7, int(1.6 / do) | 1)), mode='nearest')
    yr = yel - ybase
    win = int(16 / DS); step = int(4 / DS); out = []
    for a in range(0, max(1, len(v) - win + 1), step):
        c = a + win // 2
        l, r = el[min(c, len(el) - 1)], er[min(c, len(er) - 1)]
        if np.isnan(l) or np.isnan(r): out.append((c, [])); continue
        R = rdg[a:a + win]; prof = gaussian_filter1d(R.mean(0), 0.7)
        hit = (R > 9).mean(0)
        found = []
        for j in range(1, len(o) - 1):
            if not (l + 0.9 < o[j] < r - 0.9): continue   # keep clear of gutter joints and curb shadows
            if prof[j] >= prof[j - 1] and prof[j] > prof[j + 1] and prof[j] > 2.2:
                jj = slice(max(0, j - 1), j + 2)
                frac = float(hit[jj].max()); col = float(yr[a:a + win, jj].mean())
                if frac < 0.12: continue
                found.append(dict(o=float(o[j]), kind='solid' if frac > 0.72 else 'dashed', color='yellow' if col > 6 else 'white', strength=float(prof[j])))
        out.append((c, found))
    return out

def trace_way(P, sample, do, hw_exp, near_junction):
    """P: (n,2) mapped polyline in metres. sample(X, Z) -> (rgb, inside). near_junction(x, z) -> bool"""
    s, x, z, tx, tz = resample(P)
    if len(s) < 40: return None
    W = max(12, hw_exp + 9)
    v, ins, o = strip(sample, x, z, tx, tz, W, do)
    if ins.mean() < 0.8: return None
    rows, el, er, thr = edges(v, o, do, hw_exp)
    nj = np.array([near_junction(x[r], z[r]) for r in rows])
    el[nj] = np.nan; er[nj] = np.nan
    els, ers = robust_smooth(el), robust_smooth(er)
    good = ~np.isnan(els) & ~np.isnan(ers)
    if good.sum() < 5: return None
    # centre offset along the whole way (held constant past the ends of the evidence)
    cen = (els + ers) / 2; wid = ers - els
    idx = np.arange(len(rows))
    cen_f = np.interp(idx, idx[good], cen[good]); wid_f = np.interp(idx, idx[good], wid[good])
    # roads are built straight or on smooth curves: the centre drifts slowly (sigma 16 m), the width a little faster
    cen_f = gaussian_filter1d(cen_f, 8, mode='nearest')
    wid_f = gaussian_filter1d(median_filter(wid_f, size=9, mode='nearest'), 3, mode='nearest')
    cen_r = np.interp(np.arange(len(s)), rows, cen_f); wid_r = np.interp(np.arange(len(s)), rows, wid_f)
    x2 = x + (-tz) * cen_r; z2 = z + tx * cen_r
    s2, x2, z2, tx2, tz2 = resample(np.c_[x2, z2])
    v2, ins2, o2 = strip(sample, x2, z2, tx2, tz2, W, do)
    m = min(len(s2), len(wid_r))
    hw_r = np.interp(np.linspace(0, 1, len(s2)), np.linspace(0, 1, len(wid_r)), wid_r) / 2
    lines = lane_lines(v2, o2, do, -hw_r, hw_r)
    gd = np.interp(np.arange(len(s2)), rows * (len(s2) / len(s)), good.astype(float)) > 0.5
    st = []
    for k in range(0, len(s2), int(2 / DS)):
        st.append(dict(x=float(x2[k]), z=float(z2[k]), tx=float(tx2[k]), tz=float(tz2[k]), hw=float(hw_r[k]), ok=bool(gd[k])))
    # a lane line is real only if it continues: seen at the same offset (+-0.3 m) in most neighbouring windows
    ln = []
    for k, (c, found) in enumerate(lines):
        if c >= len(s2): continue
        keep = []
        for L in found:
            nb = lines[max(0, k - 3):k + 4]
            hits = sum(1 for (_, f2) in nb if any(abs(q['o'] - L['o']) < 0.3 for q in f2))
            if hits >= min(len(nb), 5): keep.append(L)
        ln.append(dict(i=int(c * DS / 2), lines=keep))
    return dict(stations=st, lines=ln, conf=float(good.mean()), sat_thr=thr)
