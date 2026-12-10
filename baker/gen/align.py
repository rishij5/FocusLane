# Road alignment fitting: an OSM centreline -> straights and circular curves (how roads are actually designed).
# Heading is solved at knots every H metres with an L1 penalty on curvature changes, so curvature comes out
# piecewise constant (straight = 0, curve = 1/R); the pieces are then merged, small curvatures snapped to straight,
# and the piece curvatures refitted to the OSM points.  Output: {"x0","z0","h0","segs":[[length, curvature], ...]}
import numpy as np
from scipy.optimize import least_squares

def resample(P, step=1.0):
    P = np.asarray(P, float); l = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(P, axis=0).T))])
    u = np.arange(0, l[-1] + 1e-9, step)
    if u[-1] < l[-1] - 0.2: u = np.append(u, l[-1])
    return np.c_[np.interp(u, l, P[:, 0]), np.interp(u, l, P[:, 1])], u

def sample(al, step=1.0, fix=True):
    """points (and headings) along an alignment every ~`step` metres; 'fix' pins the ends to their nodes"""
    x, z, h = al['x0'], al['z0'], al['h0']; P = [np.array([[x, z]])]; Hs = [np.array([h])]
    for L, k in al['segs']:
        n = max(1, int(np.ceil(L / step))); t = np.arange(1, n + 1) * (L / n)
        if abs(k) < 1e-9: px = x + t * np.cos(h); pz = z + t * np.sin(h); hh = np.full(n, h)
        else: hh = h + k * t; px = x + (np.sin(hh) - np.sin(h)) / k; pz = z + (np.cos(h) - np.cos(hh)) / k
        P.append(np.c_[px, pz]); Hs.append(hh); x, z, h = px[-1], pz[-1], hh[-1]
    P = np.vstack(P); Hs = np.concatenate(Hs)
    if fix and 'fix' in al:
        u = np.linspace(0, 1, len(P))[:, None]; P = P + np.array(al['fix'][0]) * (1 - u) + np.array(al['fix'][1]) * u
    return P, Hs

def _integrate(th_knots, sk, s, p0):
    th = np.interp(s, sk, th_knots)
    ds = np.diff(s)
    thm = (th[:-1] + th[1:]) / 2
    p = np.zeros((len(s), 2)); p[0] = p0
    p[1:, 0] = p0[0] + np.cumsum(np.cos(thm) * ds); p[1:, 1] = p0[1] + np.cumsum(np.sin(thm) * ds)
    return p, th

def fit(P, H=5.0, **kw):
    """tightest-first: loosen the heading tolerance until the fit drifts, keep the simplest good one"""
    best = None
    for tol in (0.014, 0.009, 0.005, 0.0025):
        al = _fit(P, H=H if tol > 0.004 else 3.0, tol=tol, **kw)
        if best is None or al['max'] < best['max'] - 0.2: best = al
        if al['max'] < 1.0: return al
    return best

_cache = {}
def _fit(P, H=5.0, lam=200.0, snap_R=3000.0, tol=0.012, min_len=12.0):
    Q, s = resample(P, 1.0); L = s[-1]
    key = (id(P), H, len(Q), float(Q[0, 0]))
    if L < 2 * H or len(P) < 3:
        d = Q[-1] - Q[0]; return {'x0': float(Q[0, 0]), 'z0': float(Q[0, 1]), 'h0': float(np.arctan2(d[1], d[0])), 'segs': [[float(L), 0.0]], 'rms': 0.0, 'max': 0.0}
    K = int(np.ceil(L / H)) + 1; sk = np.linspace(0, L, K)
    if key in _cache: th, p0 = _cache[key][0].copy(), _cache[key][1].copy()
    else: th, p0 = _heading(Q, s, sk, K, H, lam); _cache[key] = (th.copy(), p0.copy())
    return _pieces(Q, s, sk, K, th, p0, tol, min_len, snap_R)

def _heading(Q, s, sk, K, H, lam):
    # start from a smoothed heading
    from scipy.ndimage import gaussian_filter1d
    Qs = np.c_[gaussian_filter1d(Q[:, 0], 4, mode='nearest'), gaussian_filter1d(Q[:, 1], 4, mode='nearest')]
    g = np.gradient(Qs, axis=0); th0 = np.unwrap(np.arctan2(g[:, 1], g[:, 0]))
    th = np.interp(sk, s, th0); p0 = Q[0].copy()
    # hat weights: each 1 m step's heading as a mix of its two knots
    sm = (s[:-1] + s[1:]) / 2; ds = np.diff(s)
    W = np.zeros((len(sm), K)); idx = np.clip(np.searchsorted(sk, sm) - 1, 0, K - 2); t = (sm - sk[idx]) / (sk[idx + 1] - sk[idx])
    W[np.arange(len(sm)), idx] = 1 - t; W[np.arange(len(sm)), idx + 1] = t
    D2 = (np.eye(K, k=0)[:-2] - 2 * np.eye(K, k=1)[:-2] + np.eye(K, k=2)[:-2]) / H   # change of curvature between knots
    wl1 = np.ones(K - 2)
    for it in range(12):
        p, _ = _integrate(th, sk, s, p0)
        thm = W @ th
        # d p_i / d th_k = sum over steps before i of n * w * ds
        Jx = np.vstack([np.zeros(K), np.cumsum((-np.sin(thm) * ds)[:, None] * W, axis=0)])
        Jz = np.vstack([np.zeros(K), np.cumsum((np.cos(thm) * ds)[:, None] * W, axis=0)])
        J = np.vstack([np.c_[Jx, np.ones(len(s)), np.zeros(len(s))], np.c_[Jz, np.zeros(len(s)), np.ones(len(s))]])
        r = np.concatenate([Q[:, 0] - p[:, 0], Q[:, 1] - p[:, 1]])
        # IRLS for the L1 penalty on curvature change
        R = np.sqrt(lam * wl1)[:, None] * D2; Rr = -(R @ th)
        A = np.vstack([J, np.c_[R, np.zeros((K - 2, 2))], 1e-3 * np.eye(K + 2)]); b = np.concatenate([r, Rr, np.zeros(K + 2)])
        d = np.linalg.lstsq(A, b, rcond=None)[0]
        th += d[:K]; p0 += d[K:]
        wl1 = 1 / (np.abs(D2 @ th) + 2e-5)
    return th, p0

def _pieces(Q, s, sk, K, th, p0, tol, min_len, snap_R):
    # split the heading curve into straight pieces of heading-vs-distance (each = one constant curvature)
    def dp(i, j, out):
        if j - i < 2: out.append(j); return
        line = th[i] + (th[j] - th[i]) * (sk[i:j + 1] - sk[i]) / (sk[j] - sk[i])
        e = np.abs(th[i:j + 1] - line); m = int(np.argmax(e))
        if e[m] > tol: dp(i, i + m, out); dp(i + m, j, out)
        else: out.append(j)
    br = [0]; dp(0, K - 1, br)
    pieces = [[sk[b_] - sk[a_], [(th[b_] - th[a_]) / (sk[b_] - sk[a_])]] for a_, b_ in zip(br[:-1], br[1:])]
    # absorb tiny pieces into their neighbours (curvature changes need room)
    changed = True
    while changed and len(pieces) > 1:
        changed = False
        for i, pc in enumerate(pieces):
            if pc[0] < min_len:
                j = i - 1 if i == len(pieces) - 1 or (i > 0 and pieces[i - 1][0] < pieces[i + 1][0]) else i + 1
                j = max(0, min(len(pieces) - 1, j))
                w0, w1 = pieces[j][0], pc[0]
                pieces[j][1] = [(np.mean(pieces[j][1]) * w0 + np.mean(pc[1]) * w1) / (w0 + w1)]; pieces[j][0] += w1; pieces.pop(i); changed = True; break
    # neighbours with nearly the same curvature become one piece
    out = []
    for pc in pieces:
        if out and abs(pc[1][0] - out[-1][1][0]) < max(1.5e-4, 0.3 * abs(out[-1][1][0])) and np.sign(pc[1][0]) == np.sign(out[-1][1][0]):
            w0 = out[-1][0]; out[-1][1] = [(out[-1][1][0] * w0 + pc[1][0] * pc[0]) / (w0 + pc[0])]; out[-1][0] += pc[0]
        else: out.append(pc)
    pieces = out
    segs = [[float(Lp), float(np.mean(ks))] for Lp, ks in pieces]
    straight = [abs(k) < 1 / snap_R for _, k in segs]
    # refit the curved pieces' curvatures and the start pose to the points (straights stay straight)
    free = [i for i, st in enumerate(straight) if not st]
    def build(v):
        sg = [list(x) for x in segs]
        for n_, i in enumerate(free): sg[i][1] = v[3 + n_]
        for i in range(len(sg)):
            if straight[i]: sg[i][1] = 0.0
        return {'x0': v[0], 'z0': v[1], 'h0': v[2], 'segs': sg}
    def res(v):
        al = build(v); pts, _ = sample(al, 1.0)
        n = min(len(pts), len(Q)); e = pts[:n] - Q[:n]; e[0] *= 6; e[n - 1] *= 6   # ends sit on their junction nodes
        return e.ravel()
    v0 = np.array([p0[0], p0[1], th[0]] + [segs[i][1] for i in free])
    sol = least_squares(res, v0, loss='soft_l1', f_scale=0.5)
    al = build(sol.x); al['x0'], al['z0'], al['h0'] = float(al['x0']), float(al['z0']), float(al['h0'])
    al['segs'] = [[round(Lp, 2), float(k)] for Lp, k in al['segs']]
    pts, _ = sample(al, 1.0); n = min(len(pts), len(Q))
    al['fix'] = [[round(float(Q[0, 0] - pts[0, 0]), 3), round(float(Q[0, 1] - pts[0, 1]), 3)], [round(float(Q[-1, 0] - pts[-1, 0]), 3), round(float(Q[-1, 1] - pts[-1, 1]), 3)]]
    al['rms'] = float(np.sqrt(np.mean(np.sum((pts[:n] - Q[:n]) ** 2, axis=1))))
    al['max'] = float(np.max(np.hypot(*(pts[:n] - Q[:n]).T)))
    return al
