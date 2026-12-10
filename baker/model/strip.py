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
        if ok.sum()<20: continue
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

def find_cars(RGB,L,R,cols,min_len=3.2,max_len=7.5,min_w=1.4,max_w=2.6):
    """cars in a strip: compact blobs that differ in colour from the pavement around them, about 1.8 m across and
    4.5 m along the road. Returns a list of (row, u_centre, width_m, length_m)."""
    n,m,_=RGB.shape
    pav=(cols[None,:]>np.nan_to_num(L,nan=99)[:,None]+0.2)&(cols[None,:]<np.nan_to_num(R,nan=-99)[:,None]-0.2)
    # the pavement's own colour, per row, from a running median along the road (cars cover only part of a window)
    ref=np.zeros((n,3),np.float32)
    for k in range(3):
        ch=np.where(pav,RGB[...,k],np.nan);rm=np.nanmedian(ch,1);rm=np.where(np.isnan(rm),np.nanmedian(rm),rm)
        ref[:,k]=ndi.median_filter(rm,61,mode='nearest')
    dev=np.sqrt(((RGB-ref[:,None,:])**2).sum(-1))
    lum=RGB.mean(-1)-ref.mean(-1)[:,None]
    thr=0.12
    obj=(dev>thr)&pav
    obj=ndi.binary_opening(obj,structure=np.ones((3,3)));obj=ndi.binary_fill_holes(obj)
    lab,nb=ndi.label(obj);out=[]
    for i,sl in enumerate(ndi.find_objects(lab),1):
        if sl is None: continue
        mask=lab[sl]==i;hl=(sl[0].stop-sl[0].start)*DA;wu=(sl[1].stop-sl[1].start)*DU;area=mask.sum()*DA*DU
        if not (min_w<=wu<=max_w) or hl<min_len: continue
        if hl<=max_len:
            if area<0.5*hl*wu: continue                   # cars are solid rectangles, not streaks
            rr,cc=np.nonzero(mask);out.append((int(sl[0].start+rr.mean()),float(cols[0]+(sl[1].start+cc.mean())*DU),round(wu,2),round(hl,2)))
        elif hl<=80 and area>0.45*hl*wu:                  # a queue: cars bumper to bumper read as one long blob
            for r0 in np.arange(sl[0].start+int(2.5/DA),sl[0].stop-int(2/DA),int(5.5/DA)):
                cc=np.nonzero(lab[r0,sl[1]]==i)[0]
                if len(cc): out.append((int(r0),float(cols[0]+(sl[1].start+cc.mean())*DU),round(wu,2),5.5))
    return out

def find_cars_image(ph,corridor):
    """cars anywhere in the region photo (within corridor, a boolean mask): blobs whose colour differs from the
    surrounding pavement, car-sized (1.4-2.6 m by 3.2-7 m in any direction), or queues of them.
    Returns world points (x, z) of car centres."""
    # pale concrete is the background: cars are much darker than it, or strongly coloured (a queue of cars fills
    # whole lanes, so the reference is the pavement's typical brightness over the whole region, not a local one)
    lum=ph.mean(-1);mx=ph.max(-1);mn=ph.min(-1);sat=(mx-mn)/np.maximum(mx,1e-3);grn=ph[...,1]-(ph[...,0]+ph[...,2])/2
    pl=float(np.percentile(lum[corridor],70))
    obj=((lum<pl-0.28)|((sat>0.40)&(grn<0.03)&(lum<pl-0.05)))&corridor
    obj=ndi.binary_opening(obj,structure=np.ones((3,3)));obj=ndi.binary_fill_holes(obj)
    lab,nb=ndi.label(obj);pts=[]
    for i,sl in enumerate(ndi.find_objects(lab),1):
        if sl is None: continue
        mask=lab[sl]==i;rr,cc=np.nonzero(mask);npx=len(rr)
        if npx<60: continue
        # size along the blob's own axes
        P=np.c_[cc,rr].astype(float);mu=P.mean(0);ev,evec=np.linalg.eigh(np.cov((P-mu).T))
        proj=(P-mu)@evec;wid=(proj[:,0].max()-proj[:,0].min())*S;lng=(proj[:,1].max()-proj[:,1].min())*S
        if not (1.3<=wid<=2.7) or lng<3.0: continue
        if npx*S*S<0.5*wid*lng: continue
        ncar=max(1,int(round(lng/5.5))) if lng<=80 else 0
        for k in range(ncar):
            t=(k+0.5)/ncar*(proj[:,1].max()-proj[:,1].min())+proj[:,1].min();c=mu+evec[:,1]*t
            pts.append((cx-H+(c[0]+sl[1].start+0.5)*S,cz-H+(c[1]+sl[0].start+0.5)*S))
    return pts

def car_mask(ph,corridor):
    """pixels that are probably vehicles on the pavement: much darker than the concrete, or strongly coloured"""
    lum=ph.mean(-1);mx=ph.max(-1);mn=ph.min(-1);sat=(mx-mn)/np.maximum(mx,1e-3);grn=ph[...,1]-(ph[...,0]+ph[...,2])/2
    pl=float(np.percentile(lum[corridor],70)) if corridor.any() else 0.7
    obj=((lum<pl-0.28)|((sat>0.40)&(grn<0.03)&(lum<pl-0.05)))&corridor
    obj=ndi.binary_opening(obj,structure=np.ones((3,3)))
    # keep blobs of at least car size (drops paint flecks and joints)
    lab,nb=ndi.label(obj);sz=ndi.sum(np.ones_like(lab),lab,range(1,nb+1));keep=np.zeros(nb+1,bool);keep[1:]=sz*S*S>=2.0
    return keep[lab]
