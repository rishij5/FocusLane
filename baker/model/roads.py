# The roads a region is built from: the route's own carriageways (one-way chains joined straight through crossings)
# and the first stretch of each street that meets them. Shared by the Survey and Lanes steps.
import numpy as np
from scipy.spatial import cKDTree
import run2
def route_roads(d,nodes,stub_len=40):
    ways=[w for w in d['net']['ways'] if w['t'].get('highway') in('tertiary','residential','secondary','primary')]
    CH=run2.chains(ways,nodes)
    def carriageways(CH):
        CH=[dict(c) for c in CH];changed=True
        hd=lambda P,end:(P[-1]-P[max(0,len(P)-4)]) if end else (P[min(len(P)-1,3)]-P[0])
        while changed:
            changed=False
            for a in CH:
                if a['t'].get('oneway')!='yes': continue
                for b in CH:
                    if b is a or b['t'].get('oneway')!='yes' or b['t'].get('name')!=a['t'].get('name') or a['nds'][-1]!=b['nds'][0]: continue
                    u,v=hd(a['P'],1),hd(b['P'],0);cos=np.dot(u,v)/max(1e-9,np.linalg.norm(u)*np.linalg.norm(v))
                    if cos<0.9: continue
                    a['nds']=a['nds']+b['nds'][1:];a['P']=np.concatenate([a['P'],b['P'][1:]]);a['ids']=a['ids']+b['ids'];CH.remove(b);changed=True;break
                if changed: break
        return CH
    CH=carriageways(CH)
    RT=np.array([[p['x'],p['z']] for p in d['route']]);_s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(RT,axis=0).T))])
    RT=np.c_[np.interp(np.arange(0,_s[-1],2),_s,RT[:,0]),np.interp(np.arange(0,_s[-1],2),_s,RT[:,1])];KT=cKDTree(RT)
    keep=[]
    for c in CH:
        P_=c['P'];_l=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P_,axis=0).T))]);_u=np.arange(0,_l[-1]+0.01,1.0)
        Pd=np.c_[np.interp(_u,_l,P_[:,0]),np.interp(_u,_l,P_[:,1])];dd=KT.query(Pd)[0]
        if np.median(dd)<12: keep.append(c);continue
        near=dd<stub_len                                   # side streets: only the first 40 m, the same stretch the curb step keeps
        if near.sum()<2: continue
        idx=np.where(near)[0];run=max(np.split(idx,np.where(np.diff(idx)>1)[0]+1),key=len)
        if len(run)<2: continue
        c2=dict(c);c2['P']=Pd[run[0]:run[-1]+1];c2['stub']=True;keep.append(c2)
    deg={}
    for w in ways:
        for k,nd in enumerate(w['nds']): deg[nd]=deg.get(nd,0)+(1 if k in(0,len(w['nds'])-1) else 2)
    J=np.array([nodes[k][:2] for k,g in deg.items() if g>=3 and k in nodes])
    
    return keep,J,ways
