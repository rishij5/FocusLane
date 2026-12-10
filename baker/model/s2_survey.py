import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Survey: the road surface from cross-sections, not from a pixel classifier.
# Each carriageway's centreline comes from OpenStreetMap. Every metre along it, a strip is sampled straight across the
# road and walked outward from the centre until concrete turns into grass, dirt or a kerb shadow. The edges are then
# smoothed along the road with a robust running median (a car or shadow covers a few metres; its neighbours outvote it)
# and painted into the same sam_mask.npy the later steps read. Junction corners are filled from pale pavement
# pixels joined to the surveyed roads, so the corner-radius fit still sees the real kerb.
import math,numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
from scipy.spatial import cKDTree
sys.path.insert(0,os.path.join(HERE,'..','trace'));import run2,fit
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;nodes=d['net']['nodes']
img=np.asarray(Image.open(WD+'/m_sat.png').convert('RGB'),np.float32)/255
mx=img.max(-1);mn=img.min(-1);V=ndi.uniform_filter(mx,3);Sat=ndi.uniform_filter((mx-mn)/np.maximum(mx,1e-3),3)
G=ndi.uniform_filter(img[...,1]-(img[...,0]+img[...,2])/2,3)          # greenness
lum=img.mean(-1);CURB=ndi.grey_closing(lum,size=(5,5))-lum            # thin dark lines: the curb's gutter joint and shadow
CT=float(os.environ.get('CURB_T',0.09))
pix=lambda x,z:((np.asarray(z)-cz+H)/S,(np.asarray(x)-cx+H)/S)
samp=lambda F,P:map_coordinates(F,[(P[...,1]-cz+H)/S,(P[...,0]-cx+H)/S],order=1,mode='nearest')

# --- the same roads the curb step keeps: the route's carriageways and the first stretch of each side street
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
    near=dd<40                                   # side streets: only the first 40 m, the same stretch the curb step keeps
    if near.sum()<2: continue
    idx=np.where(near)[0];run=max(np.split(idx,np.where(np.diff(idx)>1)[0]+1),key=len)
    if len(run)<2: continue
    c2=dict(c);c2['P']=Pd[run[0]:run[-1]+1];c2['stub']=True;keep.append(c2)
deg={}
for w in ways:
    for k,nd in enumerate(w['nds']): deg[nd]=deg.get(nd,0)+(1 if k in(0,len(w['nds'])-1) else 2)
J=np.array([nodes[k][:2] for k,g in deg.items() if g>=3 and k in nodes])

# --- survey each carriageway
t=np.arange(-16,16.001,0.15);c0=len(t)//2;GAP=3      # samples across; a run of 3 non-pavement samples (0.45 m) ends the road
mask=np.zeros((NPX,NPX),bool);report=[];polys=[];REF=[]
keep.sort(key=lambda c:bool(c.get('stub')))
from PIL import ImageDraw
canvas=Image.new('1',(NPX,NPX),0);dr=ImageDraw.Draw(canvas)
for c in keep:
    A,T,N=fit.axis(c['P']);i,j=pix(A[:,0],A[:,1]);ins=(i>-40)&(i<NPX+40)&(j>-40)&(j<NPX+40)
    if ins.sum()<10: continue
    A,N=A[ins],N[ins];n=len(A)
    Q=A[:,None,:]+N[:,None,:]*t[None,:,None]
    v,s,g=samp(V,Q),samp(Sat,Q),samp(G,Q)
    # what this road's pavement looks like here: the middle 2 m, a running median over 40 m along the road
    mid=np.abs(t)<1.0;vr=np.median(v[:,mid],1);sr=np.median(s[:,mid],1)
    vr=ndi.median_filter(vr,41,mode='nearest');sr=ndi.median_filter(sr,41,mode='nearest')
    if not c.get('stub'): REF.append((float(np.median(vr)),float(np.median(sr))))
    elif REF:
        # a side street must look like the route's pavement; OSM also maps streets that are still dirt tracks
        vR,sR=np.median([q[0] for q in REF]),np.median([q[1] for q in REF])
        if np.median(sr)>sR+0.08 or np.median(vr)<vR-0.25:
            report.append((c['t'].get('name'),'stub skipped: not paved (dirt or unbuilt)'));continue
        vr=np.minimum(vr,vR);sr=np.maximum(np.minimum(sr,sR+0.04),sR)
    pav=(v>vr[:,None]-0.15)&(s<sr[:,None]+0.08)&(g<0.09)
    curb=samp(CURB,Q)>CT                       # a sidewalk poured against the curb is the same concrete; the curb line still separates them
    L=np.full(n,np.nan);R=np.full(n,np.nan)
    for r in range(n):
        row=pav[r]
        for side,arr in ((-1,L),(1,R)):
            k=c0;lim=c0+side*int(3/0.15)                  # start at the first pavement sample within 3 m of the centreline
            while k!=lim and not row[k]: k+=side
            if not row[k]: continue
            miss=0;last=k
            reach=c0+side*int((10 if c.get('stub') else 12)/0.15)   # no road is wider than this either side of its line
            while 0<k<len(t)-1 and k!=reach:
                k+=side
                if curb[r,k] and abs(t[k])>2.5:
                    # a dark line with only a sidewalk's width of concrete beyond it is the curb; with a lane's
                    # width (2.6 m+) beyond it, it is a joint between lanes (e.g. where a turn lane was poured)
                    ahead=row[k+side:k+side*int(2.6/0.15):side] if side>0 else row[k-1:max(0,k-int(2.6/0.15)):-1]
                    if len(ahead)<int(2.6/0.15)-1 or ahead.mean()<0.85: break
                if row[k]: last=k;miss=0
                else:
                    miss+=1
                    if miss>=GAP: break
            if 0<k<len(t)-1 and k!=reach: arr[r]=t[last]
    # robust along the road: running median over 13 m, then reject points > 0.6 m from it and fill
    for arr in (L,R):
        ok=~np.isnan(arr)
        if ok.sum()<5: continue
        f=np.interp(np.arange(n),np.where(ok)[0],arr[ok]);m=ndi.median_filter(f,13,mode='nearest')
        bad=~ok|(np.abs(f-m)>0.6);f[bad]=m[bad];arr[:]=ndi.median_filter(f,5,mode='nearest')
    if np.isnan(L).all() or np.isnan(R).all(): continue
    dj=np.min(np.hypot(A[:,None,0]-J[None,:,0],A[:,None,1]-J[None,:,1]),1) if len(J) else np.full(n,99)
    w=R-L;report.append((c['t'].get('name'),'stub' if c.get('stub') else 'route',n,round(float(np.median(w[dj>20])) if (dj>20).any() else float(np.median(w)),1)))
    okw=(w>4)&(w<16)&(dj>14)
    if c.get('stub') and okw.sum()<12:
        report.append((c['t'].get('name'),'stub skipped: no steady paved width'));continue
    Lp=A+N*L[:,None];Rp=A+N*R[:,None]
    poly=np.concatenate([Lp,Rp[::-1]]);pi,pj=pix(poly[:,0],poly[:,1])
    dr.polygon(list(zip(pj.tolist(),pi.tolist())),fill=1)
    one=Image.new('1',(NPX,NPX),0);ImageDraw.Draw(one).polygon(list(zip(pj.tolist(),pi.tolist())),fill=1);polys.append(np.asarray(one).astype(bool))
mask=np.asarray(canvas).astype(bool)
print('surveyed:',report)
# junction corners: pale pavement within 16 m of a junction that joins the surveyed roads
if len(J):
    jj_,ii_=np.meshgrid(np.arange(NPX),np.arange(NPX));X=cx-H+(jj_+0.5)*S;Z=cz-H+(ii_+0.5)*S
    nearJ=np.zeros((NPX,NPX),bool)
    for q in J:
        if abs(q[0]-cx)<H+20 and abs(q[1]-cz)<H+20: nearJ|=np.hypot(X-q[0],Z-q[1])<16
    vroad=float(np.median(V[mask])) if mask.any() else 0.6;sroad=float(np.median(Sat[mask])) if mask.any() else 0.1
    pale=(V>vroad-0.15)&(Sat<sroad+0.08)&(G<0.09)&nearJ
    near2=np.zeros((NPX,NPX),np.uint8)
    for pm in polys: near2+=(ndi.distance_transform_edt(~pm)*S<7).astype(np.uint8)
    pale&=near2>=2                     # a corner is the fillet between two built roads, nothing beyond them
    pale&=~ndi.binary_dilation(CURB>CT)   # and it stops at the curb line, so corner ramps and sidewalks stay out
    pale=ndi.binary_opening(pale,iterations=2)
    lab,_=ndi.label(pale|mask);keepl=np.unique(lab[mask]);keepl=keepl[keepl>0]
    mask=np.isin(lab,keepl)&(mask|nearJ)
mask=ndi.binary_closing(mask,iterations=2)
np.save(WD+'/sam_mask.npy',mask)
o=(img*255).astype(np.uint8);o[mask]=(o[mask]*0.5+np.array([60,120,255])*0.5).astype(np.uint8)
Image.fromarray(o).resize((1000,1000)).save(WD+'/survey.jpg',quality=88)
print(f'survey: road {mask.mean():.3f} of the area')
