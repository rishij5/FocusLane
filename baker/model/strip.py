import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Straightened strips: each route carriageway resampled so rows run along the road (every 0.25 m) and columns run
# across it (every 0.05 m), measured from the left curb. In a strip every lane line is a vertical stripe, so paint
# can be found by adding up evidence along the road instead of trusting single pixels.
#   paint(u): a bright stripe 0.10-0.15 m wide (matched filter), minus its surroundings; joints are dark and score < 0
import json,math,numpy as np
from PIL import Image,ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
sys.path.insert(0,os.path.join(HERE,'..','trace'));import fit,roads
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;nodes=d['net']['nodes']
DA,DU=0.25,0.05
def load_photo(path):
    im=np.asarray(Image.open(path).convert('RGB'),np.float32)/255;return im
def curbs_from_rings(pm):
    canvas=np.zeros((NPX,NPX),bool)
    for rg in pm['rings']:
        m_=Image.new('1',(NPX,NPX),0);ImageDraw.Draw(m_).polygon([((x-cx+H)/S,(z-cz+H)/S) for x,z in rg],fill=1);canvas^=np.asarray(m_)
    return canvas.astype(np.float32)
def strips(pm,photos):
    """yield one dict per route carriageway: rows A (axis points), T, N, left curb offset L, width W, and per photo
    the straightened RGB strip (rows x cols x 3) covering left curb - 0.5 m .. left curb + Wmax + 0.5 m."""
    PAVE=curbs_from_rings(pm);x0,z0,x1,z1=pm['coverage'][0]
    keep,J,ways=roads.route_roads(d,nodes,40)
    for c in keep:
        if c.get('stub'): continue
        A,T,N=fit.axis(c['P']);ins=(A[:,0]>x0)&(A[:,0]<x1)&(A[:,1]>z0)&(A[:,1]<z1)
        if ins.sum()<20: continue
        A,T,N=A[ins],T[ins],N[ins]
        # resample the axis every DA m
        s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(A,axis=0).T))]);u=np.arange(0,s[-1],DA)
        A=np.c_[np.interp(u,s,A[:,0]),np.interp(u,s,A[:,1])];T=np.gradient(A,axis=0);T/=np.hypot(*T.T)[:,None];N=np.c_[-T[:,1],T[:,0]]
        t=np.arange(-14,14.001,0.1);Q=A[:,None,:]+N[:,None,:]*t[None,:,None]
        pv=map_coordinates(PAVE,[(Q[...,1]-cz+H)/S,(Q[...,0]-cx+H)/S],order=0)>0.5
        n=len(A);L=np.full(n,np.nan);R=np.full(n,np.nan);c0=len(t)//2
        for r in range(n):
            ks=np.where(pv[r])[0]
            if not len(ks): continue
            k=ks[np.argmin(abs(ks-c0))]
            if abs(t[k])>3: continue
            a=b=k
            while a>0 and pv[r,a-1]: a-=1
            while b<len(t)-1 and pv[r,b+1]: b+=1
            if a>0 and b<len(t)-1: L[r]=t[a];R[r]=t[b]
        ok=~np.isnan(L)&((R-L)<16)
        # the reference edge: left curb, smoothed; through crossings it is carried straight
        Ls=np.interp(np.arange(n),np.where(ok)[0],L[ok]);Ls=ndi.uniform_filter1d(ndi.median_filter(Ls,41,mode='nearest'),21,mode='nearest')
        Wm=float(np.nanpercentile((R-L)[ok],95))+1.0
        cols=np.arange(-0.5,Wm+0.5,DU)
        P=A[:,None,:]+N[:,None,:]*(Ls[:,None]+cols[None,:])[...,None]
        out=[]
        for ph in photos:
            ii,jj=(P[...,1]-cz+H)/S,(P[...,0]-cx+H)/S
            out.append(np.stack([map_coordinates(ph[...,k],[ii,jj],order=3,mode='nearest') for k in range(3)],-1))
        yield dict(twoway=c['t'].get('oneway')!='yes',name=c['t'].get('name'),A=A,T=T,N=N,L=L-Ls,R=R-Ls,ok=ok,Ls=Ls,cols=cols,strips=out)
def paint_response(G):
    """matched filter for a bright stripe ~0.12 m wide across the road: centre (3 px) minus flanks (0.2-0.4 m)"""
    G=ndi.uniform_filter1d(G,3,axis=0)            # 0.75 m along the road
    c=ndi.uniform_filter1d(G,3,axis=1)            # 0.15 m wide centre
    fl=(np.roll(ndi.uniform_filter1d(G,5,axis=1),6,axis=1)+np.roll(ndi.uniform_filter1d(G,5,axis=1),-6,axis=1))/2
    return c-fl

def find_lines(resp,L,R,cols,win=30.0,step=2.0,min_len=20.0):
    """lane-line tracks in a strip: peaks of the paint response summed over win metres, linked along the road.
    returns list of dict(rows, u (col offset per row, m), kind per row 'solid'/'dash'/'gap', strength)"""
    n,m=resp.shape;W=int(win/DA);St=int(step/DA);pos=np.clip(resp,0,None)
    inside=(cols[None,:]>np.nan_to_num(L,nan=99)[:,None]+0.35)&(cols[None,:]<np.nan_to_num(R,nan=-99)[:,None]-0.35)
    pos=np.where(inside,pos,0)
    peaks=[]   # (row centre, u, strength)
    for r0 in range(0,max(1,n-W),St):
        P=pos[r0:r0+W];okc=inside[r0:r0+W].mean(0)>0.8
        if okc.sum()<10: continue
        pr=P.mean(0);med=float(np.median(pr[okc]))
        for i in range(2,m-2):
            if okc[i] and pr[i]==pr[i-2:i+3].max() and pr[i]>max(1.7*med,0.004):
                # sub-column position (parabola)
                den=pr[i-1]-2*pr[i]+pr[i+1];sub=0.5*(pr[i-1]-pr[i+1])/den if den!=0 else 0
                peaks.append((r0+W//2,float(cols[i]+sub*DU),float(pr[i]/max(med,1e-4))))
    tracks=[]
    for rc,u,sg in sorted(peaks):
        best=None
        for tr in tracks:
            if 0<rc-tr['r'][-1]<=3*St and abs(tr['u'][-1]-u)<0.35 and (best is None or abs(tr['u'][-1]-u)<abs(best['u'][-1]-u)): best=tr
        if best is None or best['r'][-1]==rc: tracks.append(dict(r=[rc],u=[u],s=[sg]))
        else: best['r'].append(rc);best['u'].append(u);best['s'].append(sg)
    out=[]
    for tr in tracks:
        if (tr['r'][-1]-tr['r'][0])*DA+win<min_len or len(tr['r'])<3: continue
        a=max(0,tr['r'][0]-W//2);b=min(n-1,tr['r'][-1]+W//2);rows=np.arange(a,b+1)
        u=np.interp(rows,tr['r'],ndi.median_filter(np.array(tr['u']),5,mode='nearest'))
        # paint along the line, row by row: the best response within +-0.1 m of the track
        ci=np.clip(np.round((u-cols[0])/DU).astype(int),2,m-3)
        v=np.max([resp[rows,ci+k] for k in (-2,-1,0,1,2)],0)
        out.append(dict(rows=rows,u=u,v=v,strength=float(np.median(tr['s']))))
    return out
def classify(v,thr=None,seg=12.0):
    """per row: 'solid' where paint is on for >75% of the surrounding seg metres, 'dash' where it is on for 12-55%,
    else 'none'"""
    if thr is None: thr=0.5*float(np.percentile(v,90))
    on=(ndi.uniform_filter1d(v,3)>thr).astype(float);f=ndi.uniform_filter1d(on,int(seg/DA),mode='nearest')
    k=np.where(f>0.75,'solid',np.where((f>0.12)&(f<=0.55),'dash','none'))
    return k,on,thr
