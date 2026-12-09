import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import os,sys
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from common import *
import json,numpy as np
d=json.load(open(WD+'/desc.json'))
import numpy as _n
d['paint']=[l for l in d['paint'] if l['kind']!='solid' or _n.hypot(*_n.diff(_n.array(l['pts']),axis=0).T).sum()>=12]   # a turn-lane line shorter than 12 m is a misread
for l in d['paint']:
    if 'dashes' in l:
        Ls=[b-a for a,b,o,s in l['dashes'] if s];med=float(np.median(Ls))
        for dd in l['dashes']: m=(dd[0]+dd[1])/2;dd[0],dd[1]=round(m-med/2,2),round(m+med/2,2)
json.dump(d,open(WD+'/desc.json','w'))
pm=json.load(open(WD+'/pave_model.json'))
def sub(P,a,b):
    P=np.array(P);s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);u=np.linspace(a,b,max(2,int((b-a)/0.25)+1))
    Q=np.c_[np.interp(u,s,P[:,0]),np.interp(u,s,P[:,1])];T=np.gradient(Q,axis=0);T/=np.linalg.norm(T,axis=1)[:,None];return Q,np.c_[-T[:,1],T[:,0]]
out=[]
for l in d['paint']:
    if l.get('off'): continue
    if l['kind']=='dash' and 'dashes' in l:
        for s0,s1,o,_ in l['dashes']:
            if s1-max(0,s0)<0.5: continue
            Q,N=sub(l['pts'],max(0,s0),s1)
            if not (np.isfinite(Q).all() and np.isfinite(N).all()): continue
            out.append(dict(kind='solid',color=l['color'],pts=(Q+N*(o+l.get('shift',0))).round(3).tolist()))
    else: out.append({k:v for k,v in l.items() if k!='dashes'})
pm['paint']=out;pm['symbols']=d['symbols']
json.dump(pm,open(WD+'/pave_model.json','w'))
print('exported',len(out),'paint pieces')
# keep only the inside of the region: the outer 20 m is where fits are weakest (the next region's inside covers it)
from shapely.geometry import Polygon,LineString,box as _box
TRIM=20.0;x0_,z0_,x1_,z1_=pm['coverage'][0];BX=_box(x0_+TRIM,z0_+TRIM,x1_-TRIM,z1_-TRIM)
g=None
for r_ in pm['rings']:
    p_=Polygon(r_).buffer(0);g=p_ if g is None else g.symmetric_difference(p_)
g=g.intersection(BX);rings=[]
for p_ in (g.geoms if hasattr(g,'geoms') else [g]):
    if p_.is_empty or p_.geom_type!='Polygon': continue
    rings.append(np.array(p_.exterior.coords).round(2).tolist());rings+=[np.array(h.coords).round(2).tolist() for h in p_.interiors]
paint=[]
for l in pm['paint']:
    if len(l['pts'])<2: continue
    ls=LineString(l['pts']).intersection(BX)
    for s_ in (ls.geoms if hasattr(ls,'geoms') else [ls]):
        if not s_.is_empty and s_.length>0.3: paint.append(dict(l,pts=np.array(s_.coords).round(3).tolist()))
pm.update(coverage=[[x0_+TRIM,z0_+TRIM,x1_-TRIM,z1_-TRIM]],rings=rings,paint=paint,symbols=[m for m in pm['symbols'] if BX.contains(__import__('shapely').geometry.Point(m['x'],m['z']))])
pm.setdefault('exclude',[])
json.dump(pm,open(WD+'/pave_model.json','w'))
print('trimmed to the inner region:',len(rings),'rings',len(paint),'paint pieces')
