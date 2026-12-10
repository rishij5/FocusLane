# Accuracy check: the generated road outline against the Survey outlines (photo), wherever a Survey square exists.
#   python3 check.py design.json gen.json out.json SURVEY_DIR [...]
# Every metre of generated curb is compared with the nearest photo curb and vice versa; runs of more than 1 m
# error are grouped into "spots" (road, place, how far off, too wide or too narrow) - the editor's to-do list.
import sys, json, math
import numpy as np
import shapely
from shapely.geometry import Polygon, LineString, MultiLineString, box
from shapely.ops import unary_union
sys.path.insert(0, __import__('os').path.dirname(__file__))
import align

D = json.load(open(sys.argv[1])); G = json.load(open(sys.argv[2])); OUT = sys.argv[3]; SURV = sys.argv[4:]

def evenodd(rings):
    P = None
    for r in rings:
        if len(r) < 3: continue
        g = Polygon(r).buffer(0); P = g if P is None else P.symmetric_difference(g)
    if P.geom_type == 'GeometryCollection':
        from shapely.geometry import MultiPolygon
        P = MultiPolygon([q for g_ in P.geoms for q in (g_.geoms if g_.geom_type == 'MultiPolygon' else [g_]) if q.geom_type == 'Polygon'])
    return P
GP = evenodd(G['rings']); shapely.prepare(GP)
def bpts(poly, step=1.0):
    out = []
    for ring in ([poly.exterior] + list(poly.interiors)) if poly.geom_type == 'Polygon' else [r for p in poly.geoms for r in [p.exterior] + list(p.interiors)]:
        L = ring.length; n = max(2, int(L / step))
        out.append(np.array([ring.interpolate(t).coords[0] for t in np.linspace(0, L, n, endpoint=False)]))
    return np.vstack(out) if out else np.zeros((0, 2))

# design road axes (for naming spots)
axes = []
for r in D['roads']:
    P = align.sample(r['align'])[0] if 'align' in r else np.array(r['pts'])
    axes.append((r, P))
from scipy.spatial import cKDTree
allP = np.vstack([P for _, P in axes]); owner = np.concatenate([np.full(len(P), i) for i, (_, P) in enumerate(axes)])
st = np.concatenate([np.arange(len(P)) for _, P in axes]); KA = cKDTree(allP)
# the Survey traced the route's own roads and the first ~40 m of each side street: compare only there
import os
ROUTE = os.environ.get('ROUTE', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'routes', 'prosper-teel'))
rd = json.load(open(ROUTE + '/route.json'))
KR = cKDTree(align.resample(np.array([[p['x'], p['z']] for p in rd['route']]), 2.0)[0])
NEAR = 32.0

gb_all = bpts(GP, 1.0)
recs = []
for sd in SURV:
    pm = json.load(open(sd + '/pave_model.json')); SP = evenodd(pm['rings']); shapely.prepare(SP)
    inner = unary_union([box(b[0] + 24, b[1] + 24, b[2] - 24, b[3] - 24) for b in pm['coverage']]); shapely.prepare(inner)   # the outline itself stops ~20 m inside its square
    SB = SP.boundary; GB = GP.boundary
    gb = gb_all[shapely.contains_xy(inner, gb_all[:, 0], gb_all[:, 1]) & (KR.query(gb_all)[0] < NEAR)]
    gb = gb[shapely.distance(shapely.points(gb), SP) < 12] if len(gb) else gb      # further out: a street the Survey never traced
    sb = bpts(SP, 1.0); sb = sb[shapely.contains_xy(inner, sb[:, 0], sb[:, 1]) & (KR.query(sb)[0] < NEAR)]
    if len(gb):
        dg = shapely.distance(shapely.points(gb), SB)
        wide = ~shapely.contains_xy(SP, gb[:, 0], gb[:, 1])        # generated curb out on the grass: built too wide
        for p, e, w in zip(gb, dg, wide): recs.append((p[0], p[1], e, 'too wide' if w else 'too narrow', 'gen'))
    if len(sb):
        ds = shapely.distance(shapely.points(sb), GB)
        miss = ~shapely.contains_xy(GP, sb[:, 0], sb[:, 1])         # photo curb outside the build: pavement missing
        for p, e, m in zip(sb, ds, miss): recs.append((p[0], p[1], e, 'missing pavement' if m else 'extra pavement', 'photo'))
R = np.array([(a, b, c) for a, b, c, _, _ in recs]); kinds = [k for *_, k, _ in recs]; src = [s for *_, s in recs]
if not len(R): print('no overlap with any Survey square'); sys.exit()
dist_axis, ia = KA.query(R[:, :2])
road_of = owner[ia]
gen_mask = np.array([s == 'gen' for s in src])
e = R[:, 2]
def pct(m, t): return 100 * np.mean(e[m] <= t) if m.any() else float('nan')
summary = {'points': int(gen_mask.sum()), 'within_0.5m': round(pct(gen_mask, 0.5), 1), 'within_1m': round(pct(gen_mask, 1.0), 1), 'within_2m': round(pct(gen_mask, 2.0), 1),
           'median_m': round(float(np.median(e[gen_mask])), 2), 'photo_within_1m': round(pct(~gen_mask, 1.0), 1)}
# spots: bad points (>1 m) that belong to a designed road (photo curbs far from every road are lots/driveways: separate)
bad = (e > 1.0)
modelled = dist_axis < 25
spots = []
used = np.zeros(len(R), bool)
order = np.argsort(-e)
KB = cKDTree(R[:, :2])
for i in order:
    if used[i] or not bad[i] or not modelled[i]: continue
    # grow a cluster of bad points of the same kind within 3 m steps
    cl = [i]; used[i] = True; q = [i]
    while q:
        k = q.pop()
        for m in KB.query_ball_point(R[k, :2], 3.0):
            if not used[m] and bad[m] and modelled[m] and kinds[m] == kinds[i]: used[m] = True; cl.append(m); q.append(m)
    if len(cl) < 4: continue
    c = R[cl, :2].mean(axis=0); r = axes[road_of[i]][0]
    spots.append({'road': r['name'] or r['highway'], 'id': r['id'], 'kind': kinds[i], 'length_m': len(cl), 'mean_err_m': round(float(e[cl].mean()), 2),
                  'max_err_m': round(float(e[cl].max()), 2), 'x': round(float(c[0]), 1), 'z': round(float(c[1]), 1)})
spots.sort(key=lambda s: -s['length_m'] * s['mean_err_m'])
unmodelled = int((bad & ~modelled & ~gen_mask).sum())
np.save(OUT.replace('.json', '_pts.npy'), np.c_[R, np.array([['too wide','too narrow','missing pavement','extra pavement'].index(k) for k in kinds])])
json.dump({'summary': summary, 'spots': spots, 'unmodelled_photo_curb_m': unmodelled}, open(OUT, 'w'), indent=1)
print(json.dumps(summary))
print(f'{len(spots)} spots over 1 m (photo curb far from any road, e.g. parking lots: {unmodelled} m, not counted)')
for s in spots[:25]: print(f"  {s['road'][:22]:22s} {s['kind']:16s} {s['length_m']:4d} m  avg {s['mean_err_m']:.1f}  max {s['max_err_m']:.1f}   at {s['x']:.0f},{s['z']:.0f}")
