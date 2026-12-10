import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Outline: the region's pavement as smooth curb outlines, straight from the Survey mask (any road layout: divided or
# not, any number of carriageways). The mask's edges are already curb lines measured across the road; here they become
# polygons: car-sized holes filled, traced at the pixel edge, smoothed (8 m window, curb returns and median noses kept,
# since those come from the photo), and trimmed to the region's inner box (20 m off each side, where the next region
# takes over). Writes pave_model.json (rings, coverage); paint and marks are added by the lanes step.
import json,math,numpy as np
from scipy import ndimage as ndi
from scipy.signal import savgol_filter
from skimage import measure
from shapely.geometry import Polygon,box as sbox
from shapely.ops import unary_union
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz
M=np.load(WD+'/sam_mask.npy').astype(bool)
# holes under 30 m^2 are cars or stains, not medians
lab,n=ndi.label(~M);sz=ndi.sum(np.ones_like(lab),lab,range(1,n+1))
small=np.zeros(n+1,bool);small[1:]=sz*S*S<30
edge_l=set(np.unique(np.concatenate([lab[0],lab[-1],lab[:,0],lab[:,-1]])))
for k in edge_l: small[k]=False
M=M|small[lab]
M=ndi.binary_opening(M,iterations=2)          # no pixel whiskers
def smooth_ring(P):
    # P in metres, closed. resample every 0.5 m, Savitzky-Golay over 8 m (keeps arcs of 5 m radius and more)
    P=np.vstack([P,P[:1]]);s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))])
    if s[-1]<6: return None
    u=np.arange(0,s[-1],0.5);Q=np.c_[np.interp(u,s,P[:,0]),np.interp(u,s,P[:,1])]
    w=min(17,(len(Q)//2)*2-1)
    if w<5: return Q
    return np.c_[savgol_filter(Q[:,0],w,2,mode='wrap'),savgol_filter(Q[:,1],w,2,mode='wrap')]
polys=[]
pad=np.pad(M,1)
for c in measure.find_contours(pad.astype(float),0.5):
    P=np.c_[cx-H+(c[:,1]-1+0.5)*S,cz-H+(c[:,0]-1+0.5)*S]
    Q=smooth_ring(P)
    if Q is None or len(Q)<4: continue
    p=Polygon(Q).buffer(0)
    if p.area>4: polys.append(p)
# even-odd: outer outlines and their holes (medians) alternate, so combine by symmetric difference
g=None
for p in sorted(polys,key=lambda p:-p.area): g=p if g is None else g.symmetric_difference(p)
TRIM=20.0;BX=sbox(cx-H+TRIM,cz-H+TRIM,cx+H-TRIM,cz+H-TRIM)
g=g.intersection(BX) if g is not None else None
rings=[]
for p in (g.geoms if g is not None and hasattr(g,'geoms') else [g] if g is not None else []):
    if p.is_empty or p.geom_type!='Polygon' or p.area<4: continue
    rings.append(np.array(p.exterior.coords).round(2).tolist());rings+=[np.array(h.coords).round(2).tolist() for h in p.interiors]
pm=dict(coverage=[[cx-H+TRIM,cz-H+TRIM,cx+H-TRIM,cz+H-TRIM]],rings=rings,paint=[],symbols=[],exclude=[],source='road model (survey outline)')
json.dump(pm,open(WD+'/pave_model.json','w'))
print('outline:',len(rings),'rings, pavement',round(sum(Polygon(r).area for r in rings[:1]) if rings else 0),'m2 (first ring)')
