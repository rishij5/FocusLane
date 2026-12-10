import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Tidy: the last pass on a region's finished road. Finds small kinks and bumps in curbs and lines and smooths them out
# without touching real shapes:
#   - a bump is where the outline strays 3-25 cm from an 8 m smoothed copy of itself; bigger departures are real
#     shapes (curb returns, median noses, square ends where a stub or the region stops) and are left alone
#   - lines get the same treatment, with their ends kept where they are
# Writes tidy.json: how many points moved and where the biggest fixes were, so every region can be checked at a glance.
import json,numpy as np
from scipy.signal import savgol_filter
pm=json.load(open(WD+'/pave_model.json'));x0,z0,x1,z1=pm['coverage'][0]
STEP=0.5;WIN=17                                   # 0.5 m points, 8 m window
def resample(P,closed):
    P=np.array(P,float)
    if closed: P=np.vstack([P,P[:1]])
    s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);u=np.arange(0,s[-1]+1e-9,STEP)
    if closed: u=u[:-1] if len(u)>1 and s[-1]-u[-1]<STEP/2 else u
    return np.c_[np.interp(u,s,P[:,0]),np.interp(u,s,P[:,1])]
def tidy(P,closed):
    Q=resample(P,closed)
    if len(Q)<WIN+4: return P,0,0.0
    mode='wrap' if closed else 'interp'
    Sm=np.c_[savgol_filter(Q[:,0],WIN,2,mode=mode),savgol_filter(Q[:,1],WIN,2,mode=mode)]
    dev=np.hypot(*(Q-Sm).T)
    edge=(np.abs(Q[:,0]-x0)<0.5)|(np.abs(Q[:,0]-x1)<0.5)|(np.abs(Q[:,1]-z0)<0.5)|(np.abs(Q[:,1]-z1)<0.5)
    real=np.convolve(((dev>0.25)|edge).astype(float),np.ones(WIN),'same')>0      # near a real shape or the region edge
    fix=(dev>0.03)&~real
    if not closed: fix[:WIN]=False;fix[-WIN:]=False
    if not fix.any(): return P,0,0.0
    w=np.convolve(fix.astype(float),np.ones(5)/5,'same')[:,None]                # blend in and out over 2 m
    Q=Q*(1-w)+Sm*w
    return Q.round(3).tolist(),int(fix.sum()),float(dev[fix].max())
rep=dict(rings=[],lines=0,line_points=0)
rings=[]
for r in pm['rings']:
    R_,n_,mx=tidy(r,True);rings.append(R_);rep['rings'].append(dict(points_moved=n_,max_bump_cm=round(mx*100,1)))
pm['rings']=rings
for l in pm['paint']:
    if len(l['pts'])<WIN+4: continue
    P_,n_,mx=tidy(l['pts'],False)
    if n_: l['pts']=P_;rep['lines']+=1;rep['line_points']+=n_
for l in pm.get('lane_centres',[]):
    if len(l['pts'])>=WIN+4: l['pts']=tidy(l['pts'],False)[0]
json.dump(pm,open(WD+'/pave_model.json','w'));json.dump(rep,open(WD+'/tidy.json','w'),indent=1)
print('tidy:',json.dumps(rep))
