"""Road-model tracer driver: python baker/trace/run2.py routes/<id> [--near 300] [--cache .cache/esri] [--out trace.json]

Writes routes/<id>/trace.json in the format the game already reads ({ways:{id:{conf, st:[[x,z,hw,ok]], lines:[]}}}).
"""
import argparse, json, math, os, sys, time
import numpy as np
from scipy.spatial import cKDTree
sys.path.insert(0, os.path.dirname(__file__))
from run import Tiles
SKIP = {'footway', 'path', 'track', 'cycleway', 'pedestrian', 'steps', 'construction', 'bridleway', 'proposed'}
import fit

ONEWAY = ('yes', '1', '-1', 'true')


def tag_lanes(t):
    try: return int(str(t.get('lanes', '0')).split(';')[0])
    except ValueError: return 0


def expected_width(t):
    ow = t.get('oneway') in ONEWAY or t.get('highway', '').endswith('_link') or t.get('junction') == 'roundabout'
    n = tag_lanes(t)
    tl = t.get('turn:lanes') or t.get('turn:lanes:forward') or ''
    if tl: n = max(n if ow else 0, len(tl.split('|'))) if ow else n
    hwy = t.get('highway', '')
    if hwy == 'service':
        sv = t.get('service', '')
        w = {'alley': 5.5, 'parking_aisle': 7.0, 'driveway': 4.5, 'drive-through': 4.0}.get(sv, 6.0)
        return w, ow, 1 if ow else 2
    if not n: n = (2 if hwy in ('primary', 'trunk', 'secondary', 'tertiary') else 1) if ow else 2
    lw = 3.6 if hwy in ('primary', 'trunk', 'secondary', 'tertiary', 'motorway') else 3.3
    w = n * lw + (1.0 if hwy not in ('residential', 'unclassified', 'living_street') else 0.6)
    if t.get('width'):
        try: w = float(str(t['width']).split()[0])
        except ValueError: pass
    return w, ow, n


def chains(ways, nodes):
    """Merge ways end-to-end where exactly two drivable way-ends meet and the roads are the same kind."""
    ends = {}
    for w in ways:
        for k in (0, -1): ends.setdefault(w['nds'][k], []).append(w)
    interior = {}
    for w in ways:
        for n in w['nds'][1:-1]: interior[n] = interior.get(n, 0) + 1
    key = lambda w: (w['t'].get('highway'), w['t'].get('oneway') in ONEWAY)
    used, out = set(), []
    for w0 in ways:
        if w0['id'] in used: continue
        used.add(w0['id']); seq = list(w0['nds']); ids = [w0['id']]
        for direction in (1, 0):
            while True:
                end = seq[-1] if direction else seq[0]
                cand = [w for w in ends.get(end, []) if w['id'] not in used and key(w) == key(w0)]
                if len(ends.get(end, [])) != 2 or interior.get(end) or len(cand) != 1: break
                w = cand[0]; nd = list(w['nds'])
                if key(w0)[1]:   # one-way: only continue in travel direction
                    if direction and nd[0] != end: break
                    if not direction and nd[-1] != end: break
                if direction: seq += (nd if nd[0] == end else nd[::-1])[1:]
                else: seq = (nd if nd[-1] == end else nd[::-1])[:-1] + seq
                used.add(w['id']); ids.append(w['id'])
        P = np.array([nodes[n][:2] for n in seq if n in nodes], float)
        keep = np.concatenate([[True], np.hypot(*np.diff(P, axis=0).T) > 0.05]) if len(P) > 1 else [True]
        out.append(dict(ids=ids, nds=seq, P=P[keep], t=w0['t']))
    return out


_CLF = {}


def main(argv=None):
    ap = argparse.ArgumentParser(); ap.add_argument('route'); ap.add_argument('--zoom', type=int, default=20)
    ap.add_argument('--cache', default='.cache/esri'); ap.add_argument('--near', type=float, default=300)
    ap.add_argument('--out', default=None); ap.add_argument('--offline', default=None); ap.add_argument('--around', default=None, help='lat,lon,r: only roads within r m'); ap.add_argument('--only', default=None, help='comma list of way ids (debug)')
    a = ap.parse_args(argv); t_start = time.time()
    d = json.load(open(f'{a.route}/route.json')); net = d['net']; lat0, lon0 = d['origin']; nodes = net['nodes']
    kx, kz = 111320 * math.cos(math.radians(lat0)), 110540
    T = Tiles(a.zoom, a.cache, a.offline)
    sample = lambda X, Z: T.sample(lat0 - np.asarray(Z) / kz, lon0 + np.asarray(X) / kx)
    ways = [w for w in net['ways'] if w['t'].get('highway') and w['t'].get('highway') not in SKIP and len(w['nds']) > 1]
    route = np.array([[p['x'], p['z']] for p in d['route']]); RT = cKDTree(route)
    if a.near > 0:
        ways = [w for w in ways if RT.query(np.array([nodes[n][:2] for n in w['nds'] if n in nodes]))[0].min() < a.near]
    if a.around:
        la, lo, rr = map(float, a.around.split(',')); cx, cz = (lo - lon0) * kx, (lat0 - la) * kz
        def clip(w):
            n2 = [n for n in w['nds'] if n in nodes and math.hypot(nodes[n][0] - cx, nodes[n][1] - cz) < rr]
            return dict(w, nds=n2) if len(n2) > 1 else None
        ways = [x for x in map(clip, ways) if x]
    # junctions: nodes shared by 3+ road ends among non-service roads
    deg = {}
    for w in ways:
        for k, n in enumerate(w['nds']): deg[n] = deg.get(n, 0) + (1 if k in (0, len(w['nds']) - 1) else 2)
    J = np.array([nodes[n][:2] for n, g in deg.items() if g >= 3 and n in nodes] or [[1e9, 1e9]])
    JT = cKDTree(J)
    CH = chains(ways, nodes)
    for c in CH:
        c['w_exp'], c['ow'], c['n'] = expected_width(c['t'])
        c['w_lo'] = max(3.0, 0.55 * c['w_exp']); c['w_hi'] = min(34.0, max(c['w_exp'] * 1.7, c['w_exp'] + 7))
        c['half'] = fit.C_MAX + c['w_hi'] / 2 + 3
        c['A'], c['T'], c['N'] = fit.axis(c['P'])
        dj, _ = JT.query(c['A']); rj = 0.5 * c['w_exp'] + 10
        c['weight'] = np.clip((dj - rj) / 6, 0, 1)
    allpts = np.concatenate([c['A'] for c in CH]); allw = np.concatenate([np.full(len(c['A']), c['w_exp'] / 2) for c in CH])
    AT = cKDTree(allpts)
    print(f'  fit: {len(CH)} chains from {len(ways)} roads, {sum(len(c["A"]) for c in CH)} m', flush=True)
    # pass 1: training pixels labelled from OSM
    pos, neg = [], []
    for c in ([] if a.route in _CLF else CH):
        rgb, ins, t = fit.strip(c['A'][::3], c['N'][::3], c['half'], sample)
        F = fit.features(rgb); wt = c['weight'][::3]
        cols = np.abs(t) < min(1.2, 0.2 * c['w_exp'])
        m = ins & (wt[:, None] > 0.9) & cols[None]
        pos.append(F[m][::2])
        far = np.abs(t) > c['w_hi'] / 2 + 4
        X = c['A'][::3, None, 0] + c['N'][::3, None, 0] * t[None]; Z = c['A'][::3, None, 1] + c['N'][::3, None, 1] * t[None]
        cand = ins & far[None] & (wt[:, None] > 0.5)
        if cand.any():
            q = np.stack([X[cand], Z[cand]], 1); dd, ii = AT.query(q)
            ok = dd > allw[ii] + 5
            Fn = F[cand][ok]; neg.append(Fn[::4])
    if a.route in _CLF: clf = _CLF[a.route]
    else:
        pos = np.concatenate(pos); neg = np.concatenate(neg)
        clf = _CLF[a.route] = fit.Classifier().fit(pos, neg)
    if len(pos): print(f'  fit: classifier on {len(pos)} pavement / {len(neg)} other pixels ({time.time() - t_start:.0f} s)', flush=True)
    if a.only: CH = [c for c in CH if set(c['ids']) & set(a.only.split(','))]
    # pass 2: fit every chain
    out = {}; dbg = {}
    for c in CH:
        rgb, ins, t = fit.strip(c['A'], c['N'], c['half'], sample)
        F = fit.features(rgb); P = clf.predict(F); P[~ins] = 0.5
        EL, ER, Pm = fit.evidence(P, F[..., 3], ins)
        wt = c['weight'] * (ins.mean(1) > 0.6)
        cc, ww, sL, sR, inside = fit.viterbi(EL, ER, Pm, t, wt, c['w_exp'], c['w_lo'], c['w_hi'])
        ok = (sL > 0.25) & (sR > 0.25) & (inside > 0.6) & (wt > 0.5)
        if fit.PAR.get('prim', 1):
            raw = c['A'] + c['N'] * cc[:, None]
            vw = np.where(wt > 0.5, 0.3 + ok, 0.0)
            Csn = fit.fit_primitives(raw, vw)
            cs = np.einsum('ij,ij->i', Csn - c['A'], c['N'])
            wsm = 2 * fit.flat_runs(ww / 2, vw) if fit.PAR.get('flatw', 1) else fit.smooth_fit(cc, ww, wt)[1]
        else:
            cs, wsm = fit.smooth_fit(cc, ww, wt)
        meas = wt > 0.5
        conf = float(ok[meas].mean()) if meas.any() else 0.0
        if meas.any() and np.median(inside[meas]) < 0.55: conf = min(conf, 0.2)
        C = c['A'] + c['N'] * cs[:, None]
        c.update(C=C, hw=wsm / 2, ok=ok, conf=conf)
        dbg[tuple(c['ids'])] = dict(P=P, t=t)
        CT = cKDTree(c['A'])
        for wid in c['ids']:
            w = next(x for x in ways if x['id'] == wid)
            Wp, L = fit.resample(np.array([nodes[n][:2] for n in w['nds'] if n in nodes], float), 2.0)
            _, ii = CT.query(Wp)
            st = [[round(float(C[i, 0]), 2), round(float(C[i, 1]), 2), round(float(c['hw'][i]), 2), int(ok[i])] for i in ii]
            out[wid] = dict(conf=round(conf, 2), st=st, lines=[])
    dst = a.out or f'{a.route}/trace.json'
    json.dump(dict(source=f'Esri World Imagery z{a.zoom} (road-model fit)', ways=out), open(dst, 'w'), separators=(',', ':'))
    confs = np.array([c['conf'] for c in CH])
    print(f'  fit: wrote {len(out)} roads; confidence median {np.median(confs):.2f}, {np.mean(confs > 0.6) * 100:.0f}% above 0.6 ({time.time() - t_start:.0f} s)', flush=True)
    return CH, sample, d


if __name__ == '__main__':
    main()
