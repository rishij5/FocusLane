"""Photo road builder: cut the road surface out of the satellite photo with MobileSAM, read its paint, write pave.json.

  python baker/pave/run.py routes/<id> [--zoom 20] [--near 300] [--cache .cache/esri] [--sam /path/MobileSAM]
                           [--report out/pave-report] [--only-square i,j] [--out routes/<id>/pave.json]

Steps (see the plan in the FocusLane chat):
  1. cover every mapped road within --near m of the route with overlapping 150 m squares
  2. per square: MobileSAM outlines the road surface from points placed on the mapped roads; masks that spill onto
     yards (outside the road corridor) or are brown (dirt) are dropped; parked cars count as road
  3. a quality gate per square; failing squares are left out (the game keeps its map-built roads there)
  4. the squares are stitched by majority vote into one road raster, outlined, and the outline is fitted with lines
     and arcs (no wobble)
  5. paint: dashed and solid lines, turn lanes (arrows, ONLY, stop bars) read off the photo along each carriageway,
     each line checked against the photo before it is kept
Only measurements are written (polygons, lines, symbol positions); no imagery.
"""
import argparse, json, math, os, sys, time
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import gaussian_filter1d, map_coordinates
from scipy.spatial import cKDTree

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE); sys.path.insert(0, os.path.join(HERE, '..', 'trace'))
import settings as K
from run import Tiles                     # baker/trace/run.py (z20, falls back to z19/z18 where z20 is missing)
import run2, fit

disk = lambda r: (lambda y, x: x * x + y * y <= r * r)(*np.ogrid[-r:r + 1, -r:r + 1])


class Route:
    def __init__(self, rdir, zoom, cache, near):
        self.d = json.load(open(f'{rdir}/route.json')); d = self.d
        self.lat0, self.lon0 = d['origin']; self.kx = 111320 * math.cos(math.radians(self.lat0)); self.kz = 110540
        self.nodes = d['net']['nodes']
        tr = f'{rdir}/trace.json'; self.trace = json.load(open(tr))['ways'] if os.path.exists(tr) else {}
        R = np.array([[p['x'], p['z']] for p in d['route']]); RT = cKDTree(R)
        self.ways = []
        for w in d['net']['ways']:
            if w['t'].get('highway') not in K.ROAD_CLASSES: continue
            P = np.array([self.nodes[n][:2] for n in w['nds'] if n in self.nodes], float)
            if len(P) < 2: continue
            Pd = dense(P, 2.0); keep = RT.query(Pd)[0] < near + 60          # only the parts near the route
            if keep.sum() < 2: continue
            T = self.trace.get(w['id'])
            hw = float(np.median([q[2] for q in T['st']])) if T and T['st'] and T.get('conf', 0) >= 0.3 else run2.expected_width(w['t'])[0] / 2
            if keep.all(): self.ways.append(dict(w=w, P=P, hw=hw, conf=(T or {}).get('conf', 0))); continue
            lab = np.cumsum(np.concatenate([[0], np.diff(keep.astype(int)) != 0]))
            for k in np.unique(lab[keep]):
                Q = Pd[(lab == k) & keep]
                if len(Q) >= 2: self.ways.append(dict(w=w, P=Q, hw=hw, conf=(T or {}).get('conf', 0)))
        deg = {}
        for x in self.ways:
            n = x['w']['nds']
            for k, nd in enumerate(n): deg[nd] = deg.get(nd, 0) + (1 if k in (0, len(n) - 1) else 2)
        self.J = np.array([self.nodes[k][:2] for k, g in deg.items() if g >= 3 and k in self.nodes] or [[1e9, 1e9]])
        self.T = Tiles(zoom, cache)

    def sample(self, X, Z):
        return self.T.sample(self.lat0 - np.asarray(Z) / self.kz, self.lon0 + np.asarray(X) / self.kx)


def dense(P, step):
    seg = np.hypot(*np.diff(P, axis=0).T); s = np.concatenate([[0], np.cumsum(seg)])
    u = np.arange(0, s[-1] + 1e-6, step); return np.stack([np.interp(u, s, P[:, 0]), np.interp(u, s, P[:, 1])], 1)


# ---------------------------------------------------------------------------------------------------------------
def square_mask(R, pred, cx, cz):
    """MobileSAM road mask for one square. Returns (mask, rgb, info)."""
    H = K.SQUARE / 2; n = int(round(K.SQUARE / K.PX)); S = K.PX
    g = np.arange(n) * S - H; gx, gz = np.meshgrid(cx + g, cz + g)
    rgb, ins = R.sample(gx, gz)
    if ins.mean() < 0.5: return None, rgb, dict(skip='no photo')
    img = np.clip(rgb, 0, 255).astype(np.uint8)
    v = rgb.astype(float); mx = v.max(-1); mn = v.min(-1); sat = (mx - mn) / np.maximum(mx, 1)
    to_px = lambda x, z: ((z - cz + H) / S, (x - cx + H) / S)
    # mapped roads in this square: centre lines and the corridor a road may occupy
    COR = np.zeros((n, n), bool); CL = np.zeros((n, n), bool); prompts = []
    WID = np.full((n, n), -1, np.int32); ALONG = np.zeros((n, n), np.float32); CLW = []
    for wi, x in enumerate(R.ways):
        Q = dense(x['P'], 0.3); i, j = to_px(Q[:, 0], Q[:, 1]); k = (i >= 0) & (i < n) & (j >= 0) & (j < n)
        if not k.any(): continue
        L = np.zeros((n, n), bool); L[i[k].astype(int), j[k].astype(int)] = True
        WID[i[k].astype(int), j[k].astype(int)] = wi; ALONG[i[k].astype(int), j[k].astype(int)] = np.arange(len(Q))[k] * 0.3
        COR |= ndi.distance_transform_edt(~L) * S < x['hw'] + K.CORRIDOR_PAD
        if x['conf'] >= 0.3: CL |= L; CLW.append((wi, L))   # roads the tracer saw paved in the photo
        Pp = dense(x['P'], K.PROMPT_EVERY)
        if len(Pp) < 2: continue
        i, j = to_px(Pp[:, 0], Pp[:, 1]); k = (i > 20) & (i < n - 20) & (j > 20) & (j < n - 20)
        pts = np.stack([j[k], i[k]], 1)
        Tg = np.gradient(Pp, axis=0); Tg /= np.maximum(1e-9, np.hypot(*Tg.T))[:, None]; Nn = np.stack([-Tg[:, 1], Tg[:, 0]], 1)[k]
        off = (x['hw'] + 2.5) / S
        for a in range(0, len(pts), K.PROMPTS_PER_CALL):
            q = pts[a:a + K.PROMPTS_PER_CALL]; nv = Nn[a:a + K.PROMPTS_PER_CALL]
            neg = np.concatenate([q + nv * off, q - nv * off]); neg = neg[(neg > 3).all(1) & (neg < n - 3).all(1)]
            prompts.append((q, neg, wi))
    i, j = to_px(R.J[:, 0], R.J[:, 1]); k = (i >= -150) & (i < n + 150) & (j >= -150) & (j < n + 150)
    JM_d = np.full((n, n), 1e9, np.float32)
    if k.any():
        JM = np.zeros((n, n), bool)
        for a, b in zip(i[k].astype(int), j[k].astype(int)):
            if 0 <= a < n and 0 <= b < n: JM[a, b] = True
        if JM.any(): JM_d = ndi.distance_transform_edt(~JM) * S; COR |= JM_d < K.JUNCTION_R
    if not prompts: return None, rgb, dict(skip='no roads')
    # what this photo's paved road looks like: saturation along the roads the tracer saw paved (tones vary by capture)
    ref = float(np.median(sat[ndi.binary_dilation(CL, disk(4))])) if CL.any() else None
    dirt = (ref + 0.06) if ref is not None else K.DIRT_SAT
    pred.set_image(img); masks = []; raw = np.zeros((n, n), bool); dropped = 0
    def best_of(pts, lab):
        m, sc, _ = pred.predict(point_coords=pts, point_labels=lab, multimask_output=True)
        outf = [(m[t] & ~COR).sum() / max(1, m[t].sum()) for t in range(3)]
        b = min(range(3), key=lambda t: (round(outf[t], 2), -sc[t])); return m, outf, b
    dirt_w = {}; kept_w = set()
    for q, neg, wi in prompts:
        m, outf, b = best_of(q, np.ones(len(q)))
        if (outf[b] > K.SPILL_MAX or sat[m[b]].mean() > dirt) and len(neg):
            # spilled onto the verge or a field: say where the road is NOT (just past both curbs) and ask again
            m, outf, b = best_of(np.concatenate([q, neg]), np.concatenate([np.ones(len(q)), np.zeros(len(neg))]))
        if os.environ.get("PAVE_DEBUG"): print("    prompt", [int(v) for v in q[0]], "neg" if len(neg) else "", "outf", round(outf[b], 2), "sat", round(float(sat[m[b]].mean()), 3), "dirt>", round(dirt, 3), "area", int(m[b].sum()))
        if sat[m[b]].mean() > dirt: dirt_w[wi] = dirt_w.get(wi, 0) + 1
        if outf[b] > K.SPILL_MAX or sat[m[b]].mean() > dirt: dropped += 1; continue
        masks.append(m[b]); raw |= m[b]; kept_w.add(wi)
    if not masks: return None, rgb, dict(skip='no masks', dropped=dropped)
    U = np.any(masks, 0) & COR
    U = trim_overhang(U, WID, ALONG, JM_d)
    # the photo is a snapshot: a parked car (and the strip of road beside it) is road
    lum = ndi.gaussian_filter(v.mean(-1), 1); roadlike = U | ((lum > 150) & (sat < 0.22))
    lab, _ = ndi.label(lum < K.CAR_DARK); cars = np.zeros_like(U)
    for t, sl in enumerate(ndi.find_objects(lab), 1):
        blob = lab[sl] == t; area = blob.sum() * S * S; h, w = blob.shape
        if not (2.5 < area < 16) or max(h, w) / max(1, min(h, w)) > 3.5: continue
        big = np.zeros_like(U); big[sl] = blob; ring = ndi.binary_dilation(big, disk(int(1.0 / S))) & ~big
        if roadlike[ring].mean() > 0.45: cars |= big
    if cars.any():
        zone = ndi.binary_dilation(cars, disk(int(3.0 / S)))
        U = U | (ndi.binary_closing(U | cars, disk(int(2.5 / S))) & zone)
    holes = ndi.binary_fill_holes(U) & ~U; lab, nh = ndi.label(holes)
    if nh:
        idx = np.arange(1, nh + 1); area = ndi.sum(holes, lab, index=idx) * S * S
        exg = (2 * v[..., 1] - v[..., 0] - v[..., 2]) / 255; veg = ndi.mean(exg > 0.04, lab, index=idx)
        jd = ndi.minimum(JM_d, lab, index=idx)
        fill = (area < 20) | ((area < 150) & (veg < 0.3) & (jd < K.JUNCTION_R))   # paint/stains; queued cars at junctions
        U |= np.isin(lab, idx[fill])
    U = ndi.binary_opening(U, disk(3))
    # quality gate (roads this photo shows as dirt are left out of it: the game keeps their map-built shape)
    unpaved = {wi for wi, c in dirt_w.items() if wi not in kept_w}
    if unpaved:
        CL = np.zeros((n, n), bool)
        for wi, L in CLW:
            if wi not in unpaved: CL |= L
    edge = np.zeros((n, n), bool); edge[30:-30, 30:-30] = True
    spill = float((raw & ~COR).sum() / max(1, raw.sum()))
    miss = float((CL & edge & ~U).sum() / max(1, (CL & edge).sum())) if (CL & edge).any() else 0.0
    reg = regularity(R, U, cx, cz, JM_d, unpaved)
    ok = spill <= K.QA_SPILL and miss <= K.QA_MISS and (reg is None or reg >= K.QA_REGULAR)
    return U, rgb, dict(spill=round(spill, 3), miss=round(miss, 3), reg=None if reg is None else round(reg, 3), prompts=len(prompts), dropped=dropped, ok=ok)


def regularity(R, U, cx, cz, JM_d, skip=()):
    """Share of cross-sections (every 2 m along each photo-confirmed road, away from junctions, in the square's inner
    part) where the cut-out road is there and about as wide as the road should be. Patchy or half-built squares fail."""
    H = K.SQUARE / 2; S = K.PX; n = U.shape[0]; good = tot = 0
    for wi, x in enumerate(R.ways):
        if x['conf'] < 0.3 or wi in skip: continue
        Q = dense(x['P'], 2.0)
        if len(Q) < 3: continue
        Tg = np.gradient(Q, axis=0); Tg /= np.maximum(1e-9, np.hypot(*Tg.T))[:, None]
        for p, t in zip(Q, Tg):
            i, j = (p[1] - cz + H) / S, (p[0] - cx + H) / S
            if not (100 < i < n - 100 and 100 < j < n - 100) or JM_d[int(i), int(j)] < K.JUNCTION_R: continue
            nn = np.array([-t[1], t[0]]); d = np.arange(-15, 15.01, S)
            ii = np.clip(((p[1] + nn[1] * d - cz + H) / S).astype(int), 0, n - 1); jj = np.clip(((p[0] + nn[0] * d - cx + H) / S).astype(int), 0, n - 1)
            prof = U[ii, jj]; c0 = len(d) // 2; tot += 1
            k = np.where(prof)[0]
            if not len(k): continue
            k0 = k[np.argmin(np.abs(k - c0))]
            if abs(d[k0]) > 2.5: continue
            a = b = k0
            while a > 0 and prof[a - 1]: a -= 1
            while b < len(d) - 1 and prof[b + 1]: b += 1
            w = (b - a + 1) * S
            if 0.6 * 2 * x['hw'] <= w <= 1.5 * 2 * x['hw'] + 1.0: good += 1
    return good / tot if tot >= 15 else None


# ---------------------------------------------------------------------------------------------------------------
def trim_overhang(U, WID, ALONG, JM_d, win=20.0):
    """Driveways and patios joined to the road: find the curb as the distance from the centre line where road cover
    drops (per road, per 20 m), and cut what sticks out beyond it (not at junctions, where corners belong)."""
    S = K.PX
    if (WID >= 0).sum() == 0: return U
    D, (ii, jj) = ndi.distance_transform_edt(WID < 0, return_indices=True); D = D * S
    wid = WID[ii, jj]; seg = (ALONG[ii, jj] // win).astype(np.int64); key = wid.astype(np.int64) * 100000 + seg
    near = (D < 18) & (JM_d > K.JUNCTION_R - 4)
    cut = np.zeros_like(U); bins = np.arange(0, 18.01, 0.3)
    for kk in np.unique(key[near & U]):
        sel = near & (key == kk)
        h_all, _ = np.histogram(D[sel], bins); h_on, _ = np.histogram(D[sel & U], bins)
        frac = h_on / np.maximum(1, h_all)
        lo = np.where(frac < 0.5)[0]
        if not len(lo): continue
        hw = bins[lo[0]]
        if hw < 1.5: continue
        cut |= sel & U & (D > hw + 0.3)
    return U & ~cut


def outline(road, X0, Z0):
    """Closed rings (outer edges and holes) of the stitched road raster, fitted with lines and arcs."""
    from skimage import measure
    G = K.GRID; n0, n1 = road.shape; rings = []
    for c in measure.find_contours(np.pad(road, 1).astype(float), 0.5):
        P = (c - 1) * G
        if len(P) < 24: continue
        seg = np.hypot(*np.diff(P, axis=0).T); s = np.concatenate([[0], np.cumsum(seg)])
        if s[-1] < 12: continue
        u = np.arange(0, s[-1], 0.5); Q = np.stack([np.interp(u, s, P[:, 0]), np.interp(u, s, P[:, 1])], 1); Rr = Q.copy()
        border = (Q[:, 0] < 0.5) | (Q[:, 1] < 0.5) | (Q[:, 0] > n0 * G - 0.5) | (Q[:, 1] > n1 * G - 0.5)
        lab = np.cumsum(np.concatenate([[0], np.diff(border.astype(int)) != 0]))
        for k in np.unique(lab):
            idx = np.where((lab == k) & ~border)[0]
            if len(idx) >= 8: Rr[idx] = fit.fit_primitives(Q[idx], np.ones(len(idx)), step=4, pen=K.EDGE_PEN, tol=K.EDGE_TOL)
        rings.append([[round(float(X0 + p[1]), 2), round(float(Z0 + p[0]), 2)] for p in Rr[::2]])
    return rings


# ---------------------------------------------------------------------------------------------------------------
def read_paint(R, road, X0, Z0, covered):
    """Lane lines (dashed/solid, checked against the photo) and turn-lane symbols along every carriageway."""
    G = K.GRID; lines, symbols = [], []
    ways = list({x['w']['id']: x['w'] for x in R.ways if x['w']['t'].get('highway') in K.PAINTED}.values()); CH = run2.chains(ways, R.nodes)
    rmap = lambda X, Z: map_coordinates(road.astype(float), [(np.asarray(Z) - Z0) / G, (np.asarray(X) - X0) / G], order=0, mode='constant', cval=0) > 0.5
    for c in CH:
        if len(c['P']) < 2: continue
        A, T, N = fit.axis(c['P'])
        cov = covered(A[:, 0], A[:, 1])
        if cov.sum() < 24: continue
        t = np.arange(-14, 14.01, 0.15)
        X = A[:, None, 0] + N[:, None, 0] * t; Z = A[:, None, 1] + N[:, None, 1] * t
        Mk = rmap(X, Z)
        # the photo along the road at 0.5 m rows, bright-stripe response, then 1 m rows (max of two)
        u2 = np.arange(0, len(A) - 1, 0.5); A2 = np.stack([np.interp(u2, np.arange(len(A)), A[:, 0]), np.interp(u2, np.arange(len(A)), A[:, 1])], 1)
        N2 = np.stack([np.interp(u2, np.arange(len(A)), N[:, 0]), np.interp(u2, np.arange(len(A)), N[:, 1])], 1)
        rgb, ins = R.sample(A2[:, None, 0] + N2[:, None, 0] * t, A2[:, None, 1] + N2[:, None, 1] * t)
        lum = rgb.mean(-1); th = lum - ndi.grey_opening(lum, size=(3, 5)); th[~ins] = 0
        th1 = np.zeros((len(A), len(t))); th1[:len(th[0::2])] = th[0::2]; th1[:len(th[1::2])] = np.maximum(th1[:len(th[1::2])], th[1::2])
        L = np.full(len(A), np.nan); Rr = np.full(len(A), np.nan); c0 = len(t) // 2
        for r in range(len(A)):
            idx = np.where(Mk[r])[0]
            if not len(idx): continue
            k = idx[np.argmin(np.abs(idx - c0))]; a = k; b = k
            while a > 0 and Mk[r, a - 1]: a -= 1
            while b < len(t) - 1 and Mk[r, b + 1]: b += 1
            if a > 0 and b < len(t) - 1 and abs(t[k]) < 6: L[r] = t[a]; Rr[r] = t[b]
        ok = ~np.isnan(L)
        if ok.sum() < 24: continue
        from scipy.ndimage import median_filter
        Ls = np.interp(np.arange(len(A)), np.where(ok)[0], median_filter(L[ok], 15, mode='nearest'))
        Rs = np.interp(np.arange(len(A)), np.where(ok)[0], median_filter(Rr[ok], 15, mode='nearest'))
        dj = cKDTree(R.J).query(A)[0]
        far = (dj > 16) & ok & cov
        lab = np.cumsum(np.concatenate([[0], np.diff(far.astype(int)) != 0]))
        for k in np.unique(lab):
            rows = np.where((lab == k) & far)[0]
            if len(rows) < 24: continue
            u = np.arange(0.4, 14, 0.15); Wr = Rs[rows] - Ls[rows]; Wm = float(np.median(Wr))
            Gm = np.array([np.interp(Ls[r] + u, t, th1[r]) for r in rows]); Gm[u[None, :] > Wr[:, None] - 0.4] = 0
            base = np.median(Gm[Gm > 0]) if (Gm > 0).any() else 0; Gm = np.maximum(0, Gm - base)
            sidx = np.arange(len(rows)) * 1.0; best = np.zeros(len(u))
            for Pd in np.arange(K.DASH_PERIOD[0], K.DASH_PERIOD[1], 0.1):
                e = np.exp(-2j * np.pi * sidx / Pd); best = np.maximum(best, np.abs((Gm * e[:, None]).sum(0)) / max(1, len(rows)))
            sc = gaussian_filter1d(best, 1.0); mean = gaussian_filter1d(Gm.mean(0), 1.0)
            cs = sc / max(1e-6, sc.max()) + mean / max(1e-6, mean.max())
            peaks = [q for q in range(2, len(u) - 2) if 0.8 < u[q] < Wm - 0.8 and cs[q] == cs[max(0, q - 4):q + 5].max() and cs[q] > 0.35]
            kept = []
            for q in sorted(peaks, key=lambda q: -cs[q]):
                if all(abs(u[q] - u[p]) > 2.4 for p in kept): kept.append(q)
            thr0 = 3 * np.median(Gm[Gm > 0]) if (Gm > 0).any() else 1
            for q in sorted(kept):
                gl = Gm[:, max(0, q - 1):q + 2].max(1); gs = gaussian_filter1d(gl, 0.7)
                pres = gs > max(thr0, 0.35 * np.percentile(gs, 98))
                runs = []; r0 = None
                for i_, p_ in enumerate(np.append(pres, False)):
                    if p_ and r0 is None: r0 = i_
                    if not p_ and r0 is not None: runs.append((r0, i_)); r0 = None
                mr = []
                for r_ in runs:
                    if mr and r_[0] - mr[-1][1] <= 1.5: mr[-1] = (mr[-1][0], r_[1])
                    else: mr.append(r_)
                stretches = [('solid', r_[0], r_[1]) for r_ in mr if r_[1] - r_[0] >= 6]
                short = [r_ for r_ in mr if 1 <= r_[1] - r_[0] < 6]
                if len(short) >= 3:
                    cc = np.array([(r_[0] + r_[1]) / 2 for r_ in short]); gaps = np.diff(cc); good = np.abs(gaps - 12.2) < 2.0; i0 = None
                    for k_ in range(len(good) + 1):
                        g_ = k_ < len(good) and good[k_]
                        if g_ and i0 is None: i0 = k_
                        if not g_ and i0 is not None:
                            if k_ - i0 >= 2: stretches.append(('dash', max(0, short[i0][0] - 6), min(len(rows) - 1, short[k_][1] + 6), float(np.median(gaps[i0:k_])), float(cc[i0])))
                            i0 = None
                for st in stretches:
                    rr = np.arange(int(st[1]), min(len(rows) - 1, int(st[2])) + 1)
                    if len(rr) < 4: continue
                    if st[0] == 'dash':   # photo check: dashes on paint, gaps on bare road
                        Pd, cd = st[3], st[4]; on = (((rr - cd + 1.5) % Pd) + Pd) % Pd < 3
                        vv = gl[rr]; ratio = vv[on].mean() / max(1e-3, vv[~on].mean()) if on.any() and (~on).any() else 0
                        if ratio < K.PAINT_CHECK: continue
                    P = A[rows[rr]] + N[rows[rr]] * (Ls[rows[rr]] + u[q])[:, None]
                    if len(P) > 12: P = fit.fit_primitives(P, np.ones(len(P)), step=4, pen=40, tol=0.2)
                    Ln = dict(kind=st[0], color='white', pts=[[round(float(p[0]), 2), round(float(p[1]), 2)] for p in P])
                    if st[0] == 'dash': Ln['period'] = round(st[3], 2); Ln['center'] = round(st[4] - st[1], 2)
                    lines.append(Ln)
                    if st[0] == 'solid':
                        end_j = min(dj[rows[min(len(rows) - 1, int(st[2]))]], dj[rows[int(st[1])]])
                        lane_w = (Wm - u[q]) if u[q] > Wm / 2 else u[q]
                        if end_j < 40 and 2.6 <= lane_w <= 4.8: symbols.extend(turn_lane(A, N, rows, Ls, Rs, u, q, Wm, Gm, st))
    return lines, symbols


def turn_lane(A, N, rows, Ls, Rs, u, q, Wm, Gm, st):
    """A solid line fences a turn lane between it and the nearer curb: arrows, ONLY and the stop bar in it."""
    out = []; uq = float(u[q]); hi = uq > Wm / 2
    lc = (u > uq + 0.5) & (u < Wm - 0.6) if hi else (u > 0.6) & (u < uq - 0.5)
    if lc.sum() < 5: return out
    thr = 3 * np.median(Gm[Gm > 0]) if (Gm > 0).any() else 1; prof = (Gm[:, lc] > thr).mean(1)
    s_lo, s_hi = int(st[1]), int(min(len(rows) - 1, st[2] + 8)); seg = prof[s_lo:s_hi + 1]
    mid = (uq + Wm) / 2 if hi else uq / 2
    def put(kind, ri, **kw):
        ri = int(np.clip(ri, 0, len(rows) - 1)); r = rows[ri]; p = A[r] + N[r] * (Ls[r] + mid)
        f = A[min(len(A) - 1, r + 1)] - A[max(0, r - 1)]; f = f / max(1e-9, np.hypot(*f))
        out.append(dict(kind=kind, x=round(float(p[0]), 2), z=round(float(p[1]), 2), fx=round(float(f[0]), 4), fz=round(float(f[1]), 4), **kw))
    bars = [i for i in range(len(seg)) if seg[i] > 0.55]
    on = gaussian_filter1d((seg > 0.12).astype(float), 0.8) > 0.3; cl = []; r0 = None
    for i, p in enumerate(np.append(on, False)):
        if p and r0 is None: r0 = i
        if not p and r0 is not None: cl.append((r0, i)); r0 = None
    arr = 'arrow-right' if hi else 'arrow-left'
    for a, b in cl:
        if b - a < 1.5 or (any(a <= x <= b for x in bars) and b - a <= 2): continue
        if b - a >= 8: put(arr, s_lo + b - 5); put('only', s_lo + a + 1)
        else: put(arr if b - a >= 3.5 else 'only', s_lo + (a + b) // 2)
    if bars: put('stopbar', s_lo + bars[-1], w=round((Wm - uq) if hi else uq, 2))
    return out


# ---------------------------------------------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('route'); ap.add_argument('--zoom', type=int, default=20); ap.add_argument('--near', type=float, default=300)
    ap.add_argument('--cache', default='.cache/esri'); ap.add_argument('--sam', default=os.environ.get('MOBILE_SAM', 'MobileSAM'))
    ap.add_argument('--report', default=None); ap.add_argument('--only-square', default=None); ap.add_argument('--out', default=None); ap.add_argument('--around', default=None, help='x,z,r in route metres (testing)')
    a = ap.parse_args(argv); t0 = time.time()
    sys.path.insert(0, a.sam)
    from mobile_sam import sam_model_registry, SamPredictor
    import torch; torch.set_num_threads(os.cpu_count() or 2)
    sam = sam_model_registry['vit_t'](checkpoint=os.path.join(a.sam, 'weights', 'mobile_sam.pt')); sam.eval(); pred = SamPredictor(sam)
    R = Route(a.route, a.zoom, a.cache, a.near)
    allP = np.concatenate([x['P'] for x in R.ways]); pad = 40
    X0, Z0 = allP[:, 0].min() - pad, allP[:, 1].min() - pad; X1, Z1 = allP[:, 0].max() + pad, allP[:, 1].max() + pad
    nr, nc = int((Z1 - Z0) / K.GRID) + 1, int((X1 - X0) / K.GRID) + 1
    votes = np.zeros((nr, nc), np.uint8); counts = np.zeros((nr, nc), np.uint8)
    # squares: every grid square that has a mapped road in its inner part
    dP = cKDTree(np.concatenate([dense(x['P'], 5) for x in R.ways])); H = K.SQUARE / 2; m = 15.0
    squares = []
    for cz in np.arange(Z0 + H - pad, Z1 - H + pad + K.STEP, K.STEP):
        for cx in np.arange(X0 + H - pad, X1 - H + pad + K.STEP, K.STEP):
            if dP.query([cx, cz])[0] < H: squares.append((float(cx), float(cz)))
    if a.only_square:
        k = [int(v) for v in a.only_square.split(',')]; squares = [squares[i] for i in k]
    if a.around:
        ax_, az_, ar_ = map(float, a.around.split(',')); squares = [q for q in squares if math.hypot(q[0] - ax_, q[1] - az_) < ar_]
    print(f'  pave: {len(R.ways)} roads, {len(squares)} squares, raster {nc}x{nr}', flush=True)
    report = []; cover = []; thumbs = []
    for si, (cx, cz) in enumerate(squares):
        ts = time.time()
        try: U, rgb, info = square_mask(R, pred, cx, cz)
        except Exception as e:       # one bad square must not sink the run: it falls back to the map-built road
            U, rgb, info = None, None, dict(skip=f'error: {e}')
        info.update(i=si, x=round(cx, 1), z=round(cz, 1))
        info['sec'] = round(time.time() - ts, 1); report.append(info)
        print(f'  pave: square {si + 1}/{len(squares)} {info}', flush=True)
        if a.report and rgb is not None: thumbs.append((si, rgb, U, info))
        if U is None or not info.get('ok'): continue
        # vote, inside the square minus a margin (neighbours cover the margin)
        x0, x1, z0, z1 = cx - H + m, cx + H - m, cz - H + m, cz + H - m
        c0, c1 = max(0, int((x0 - X0) / K.GRID)), min(nc, int((x1 - X0) / K.GRID)); r0, r1 = max(0, int((z0 - Z0) / K.GRID)), min(nr, int((z1 - Z0) / K.GRID))
        if c1 <= c0 or r1 <= r0: continue
        cc = X0 + (np.arange(c0, c1) + 0.5) * K.GRID; rr = Z0 + (np.arange(r0, r1) + 0.5) * K.GRID
        jj = np.clip(((cc - (cx - H)) / K.PX).astype(int), 0, U.shape[1] - 1); ii = np.clip(((rr - (cz - H)) / K.PX).astype(int), 0, U.shape[0] - 1)
        sub = U[np.ix_(ii, jj)]
        votes[r0:r1, c0:c1] += sub.astype(np.uint8); counts[r0:r1, c0:c1] += 1
        cover.append([round(x0, 2), round(z0, 2), round(x1, 2), round(z1, 2)])
    road = (counts > 0) & (votes.astype(int) * 2 > counts)
    road = ndi.binary_opening(road, disk(2))
    holes = ndi.binary_fill_holes(road) & ~road; lab, nh = ndi.label(holes)
    if nh:
        sz = ndi.sum(holes, lab, index=np.arange(1, nh + 1)) * K.GRID ** 2
        road |= np.isin(lab, np.where(sz < 12)[0] + 1)        # pin holes, not medians
    rings = outline(road, X0, Z0)
    print(f'  pave: {len(cover)}/{len(squares)} squares passed, {len(rings)} outline rings ({time.time() - t0:.0f} s)', flush=True)
    covered_mask = counts > 0
    covered = lambda X, Z: map_coordinates(covered_mask.astype(float), [(np.asarray(Z) - Z0) / K.GRID, (np.asarray(X) - X0) / K.GRID], order=0, mode='constant', cval=0) > 0.5
    if a.report: contact_sheet(a.report, thumbs, rings, [], X0, Z0)
    lines, symbols = read_paint(R, road, X0, Z0, covered)
    print(f'  pave: {len(lines)} painted lines, {len(symbols)} symbols ({time.time() - t0:.0f} s)', flush=True)
    out = dict(source=f'Esri World Imagery z{a.zoom}; road surface outlined with MobileSAM', coverage=cover, exclude=seam_junctions(R.J, cover), rings=rings, paint=lines, symbols=symbols,
               squares=[{k: v for k, v in r.items() if k != 'sec'} for r in report])
    dst = a.out or f'{a.route}/pave.json'
    json.dump(out, open(dst, 'w'), separators=(',', ':'))
    print(f'  pave: wrote {dst} ({os.path.getsize(dst) // 1024} KB, {time.time() - t0:.0f} s)', flush=True)
    if a.report: contact_sheet(a.report, thumbs, rings, lines, X0, Z0)


def seam_junctions(J, cover, r=32.0):
    """Junctions that straddle the edge of the photo-built area: leave the whole junction to the map-built road, so one
    intersection is never half one and half the other."""
    C = np.array(cover) if cover else np.zeros((0, 4))
    inside = lambda x, z: bool(((C[:, 0] < x) & (x < C[:, 2]) & (C[:, 1] < z) & (z < C[:, 3])).any()) if len(C) else False
    ang = np.linspace(0, 2 * np.pi, 16, endpoint=False); out = []
    for x, z in J:
        pts = [(x, z)] + [(x + r * math.cos(a), z + r * math.sin(a)) for a in ang]; hit = [inside(*p) for p in pts]
        if any(hit) and not all(hit): out.append([round(float(x), 2), round(float(z), 2), r])
    return out


def contact_sheet(dst, thumbs, rings, lines, X0, Z0):
    """Photo vs result for every square (for review; contains imagery, so it is a workflow download, never committed)."""
    os.makedirs(dst, exist_ok=True); H = K.SQUARE / 2; T = 360; per = 12
    for p0 in range(0, len(thumbs), per):
        sheet = Image.new('RGB', (T * 4, T * ((min(per, len(thumbs) - p0) + 1) // 2)), (30, 30, 30)); dr0 = ImageDraw.Draw(sheet)
        for k, (si, rgb, U, info) in enumerate(thumbs[p0:p0 + per]):
            cx, cz = info['x'], info['z']; im = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).resize((T, T))
            ov = im.copy(); d = ImageDraw.Draw(ov); s = T / K.SQUARE
            P = lambda x, z: ((x - cx + H) * s, (z - cz + H) * s)
            for r in rings:
                pts = [P(*q) for q in r if abs(q[0] - cx) < H + 5 and abs(q[1] - cz) < H + 5]
                if len(pts) > 1: d.line(pts, fill=(0, 255, 255), width=2)
            for l in lines:
                pts = [P(*q) for q in l['pts'] if abs(q[0] - cx) < H and abs(q[1] - cz) < H]
                if len(pts) > 1: d.line(pts, fill=(255, 60, 60) if l['kind'] == 'solid' else (255, 255, 0), width=2)
            x = (k % 2) * 2 * T; y = (k // 2) * T; sheet.paste(im, (x, y)); sheet.paste(ov, (x + T, y))
            dr0.text((x + 4, y + 4), f"#{si} {'OK' if info.get('ok') else 'FALLBACK'} spill {info.get('spill')} miss {info.get('miss')} {info.get('skip', '')}", fill=(255, 255, 0))
        sheet.save(f'{dst}/sheet-{p0 // per + 1:02d}.jpg', quality=82)


if __name__ == '__main__':
    main()
