import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import os;PEN_C=float(os.environ.get("PEN_C",60));PEN_W=float(os.environ.get("PEN_W",6))
# Road model for the test stretch: each carriageway = reference line (lines/arcs) + lane sections + marks.
import sys,json,math,numpy as np
sys.path.insert(0,os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','trace'));import run2,fit
fit.ARC_MS=float(os.environ.get("ARC_MS",0.04))
from PIL import Image,ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates,gaussian_filter1d,median_filter
from common import *
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;nodes=d['net']['nodes']
U=np.load(WD+'/sam_final.npy');v=np.asarray(Image.open(WD+'/m_sat.png').convert('RGB')).astype(float);lum=v.mean(-1)
th=lum-ndi.grey_opening(lum,size=(5,5))
pix=lambda x,z:((np.asarray(z)-cz+H)/S,(np.asarray(x)-cx+H)/S)
ways=[w for w in d['net']['ways'] if w['t'].get('highway') in('tertiary','residential','secondary','primary')]
CH=run2.chains(ways,nodes)
# a carriageway runs on through a crossing: join one-way chains of the same road that continue straight on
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
# only the roads the route drives on, plus the first stretch of each street that meets them (to shape the crossing)
from scipy.spatial import cKDTree
RT=np.array([[p['x'],p['z']] for p in d['route']]);_s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(RT,axis=0).T))])
RT=np.c_[np.interp(np.arange(0,_s[-1],2),_s,RT[:,0]),np.interp(np.arange(0,_s[-1],2),_s,RT[:,1])];KT=cKDTree(RT)
keep=[]
for c in CH:
    P_=c['P'];_l=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P_,axis=0).T))]);_u=np.arange(0,_l[-1]+0.01,1.0)
    Pd=np.c_[np.interp(_u,_l,P_[:,0]),np.interp(_u,_l,P_[:,1])];dd=KT.query(Pd)[0]
    if np.median(dd)<12: keep.append(c);continue          # the route's own road (each carriageway)
    near=dd<40
    if near.sum()<2: continue
    idx=np.where(near)[0];run=np.split(idx,np.where(np.diff(idx)>1)[0]+1)
    run=max(run,key=len)
    if len(run)<2: continue
    c2=dict(c);c2['P']=Pd[run[0]:run[-1]+1];c2['stub']=True;keep.append(c2)
print('roads kept:',[(c['t'].get('name'),'stub' if c.get('stub') else 'route',len(c['P'])) for c in keep])
CH=keep
deg={}
for w in ways:
    for k,nd in enumerate(w['nds']): deg[nd]=deg.get(nd,0)+(1 if k in(0,len(w['nds'])-1) else 2)
J=np.array([nodes[k][:2] for k,g in deg.items() if g>=3 and k in nodes])
LW=3.6
def measure_edges(A,N,U,lum,th):
    t=np.arange(-14,14.01,0.15);ii,jj=pix(A[:,None,0]+N[:,None,0]*t,A[:,None,1]+N[:,None,1]*t)
    Mk=map_coordinates(U.astype(float),[ii.ravel(),jj.ravel()],order=0).reshape(ii.shape)>0.5
    Th=map_coordinates(th,[ii.ravel(),jj.ravel()],order=1).reshape(ii.shape)
    L=np.full(n,np.nan);R=np.full(n,np.nan);c0=len(t)//2
    for r in range(n):
        idx=np.where(Mk[r])[0]
        if not len(idx): continue
        k=idx[np.argmin(np.abs(idx-c0))]
        if abs(t[k])>6: continue
        a=b=k
        while a>0 and Mk[r,a-1]: a-=1
        while b<len(t)-1 and Mk[r,b+1]: b+=1
        if a>0 and b<len(t)-1: L[r]=t[a];R[r]=t[b]
    # curb refinement: from the outline's edge, look across the road (+-0.6 m) for the sharpest brightness step,
    # averaged over 5 m along the road, to a few centimetres (parabola through the peak)
    Lb=ndi.gaussian_filter(lum,1.0);TT=np.gradient(A,axis=0);TT/=np.hypot(*TT.T)[:,None]
    def refine(E,sgn):
        out=E.copy();strength=np.zeros(len(E))
        for r in range(len(E)):
            if np.isnan(E[r]): continue
            rows=[q for q in range(max(0,r-2),min(len(E),r+3)) if not np.isnan(E[q])]
            off=np.arange(-0.6,0.601,0.03);prof=np.zeros(len(off))
            for q in rows:
                Pq=A[q]+N[q]*(E[q]+off)[:,None];prof+=map_coordinates(Lb,[(Pq[:,1]-cz+H)/S,(Pq[:,0]-cx+H)/S],order=1)
            g=sgn*np.gradient(prof/len(rows),0.03);k=int(np.argmax(g))
            if 0<k<len(off)-1 and g[k]>6:
                den=g[k-1]-2*g[k]+g[k+1];sub=0.5*(g[k-1]-g[k+1])/den if den!=0 else 0
                out[r]=E[r]+off[k]+sub*0.03;strength[r]=g[k]
        return out,strength
    L0,R0=L.copy(),R.copy()
    L,sL=refine(L,+1);R,sR=refine(R,-1)
    moved=np.abs(np.concatenate([(L-L0)[~np.isnan(L0)],(R-R0)[~np.isnan(R0)]]))
    if False: print('   curb refine: median move',round(float(np.median(moved)),2),'m; sharp curb found on',round(float(np.mean(np.concatenate([sL,sR])[~np.isnan(np.concatenate([L0,R0]))]>0))*100),'% of rows')

    return L,R,Th
PAST=[]
for k_,nm in [(1,'2025-11 capture'),(2,'2023-06 capture')]:
    if not os.path.exists(f'{WD}/wb_{k_}.png'): continue   # older captures are optional (a consistency check only)
    vk=np.asarray(Image.open(f'{WD}/wb_{k_}.png').convert('RGB')).astype(float);lk=vk.mean(-1)
    PAST.append((np.load(f'{WD}/wb_final_{k_}.npy'),lk,lk-ndi.grey_opening(lk,size=(5,5)),nm))
roads=[]
for c in CH:
    A,T,N=fit.axis(c['P']);i,j=pix(A[:,0],A[:,1]);ins=(i>3)&(i<NPX-3)&(j>3)&(j<NPX-3)
    if ins.sum()<20: continue
    A,N=A[ins],N[ins];n=len(A)
    dj=np.min(np.hypot(A[:,None,0]-J[None,:,0],A[:,None,1]-J[None,:,1]),1)
    L,R,Th=measure_edges(A,N,U,lum,th);t=np.arange(-14,14.01,0.15)
    # past captures: where they agree with the current photo (road unchanged), they vote; where the road was rebuilt
    # since, they are ignored for this road
    Ls,Rs,Ths=[L],[R],[Th]
    for (Uk,lk,tk,nm) in PAST:
        Lk,Rk,Thk=measure_edges(A,N,Uk,lk,tk);both=~np.isnan(L)&~np.isnan(Lk)&~np.isnan(R)&~np.isnan(Rk)
        dev=float(np.median(np.abs(np.concatenate([(Lk-L)[both],(Rk-R)[both]])))) if both.sum()>20 else 9
        agree=dev<0.35 and both.sum()>0.5*(~np.isnan(L)).sum()
        print('   ',nm,': same road' if agree else ': road differs (rebuilt or hidden)','- median curb difference',round(dev,2),'m')
        # consistency check only: the archive here holds one older photo (two releases of it), taken before Teel was
        # rebuilt, so it cannot outvote the current photo; it confirms the curbs where the road is unchanged
    if len(Ls)>1:
        Ls=np.array(Ls);Rs=np.array(Rs)
        L=np.nanmedian(Ls,0);R=np.nanmedian(Rs,0);Th=np.mean(Ths,0)
        print('    curbs from',len(Ls),'photos; spread between photos',round(float(np.nanmedian(np.nanstd(np.concatenate([Ls,Rs],1),0))),2),'m')
    good=~np.isnan(L)&(dj>18)
    if good.sum()<15: continue
    # 1) both curbs, each fitted with lines/arcs where they can be seen (not across the junction mouth)
    far=good&(dj>22)
    use_=good&(dj>11);Lp=A+N*np.interp(np.arange(n),np.where(use_)[0],L[use_])[:,None];Rp=A+N*np.interp(np.arange(n),np.where(use_)[0],R[use_])[:,None]
    # robust: a car, shadow or driveway pulls a few metres of measured edge off the curb; those points are dropped
    # (residual > 0.3 m from the fit, or a dark car-sized blob right at the edge) and the curb refitted, twice
    # snap each measured edge to the strongest brightness step within 0.8 m (the mask edge can sit off the curb)
    Lb_=ndi.gaussian_filter(lum,1.2)
    def snap(P,sgn_in):
        oo=np.arange(-0.8,0.81,0.05);out=P.copy()
        for r_ in range(n):
            Q_=P[r_]+np.outer(oo,N[r_]);v_=map_coordinates(Lb_,[(Q_[:,1]-cz+H)/S,(Q_[:,0]-cx+H)/S],order=1);g_=np.abs(np.gradient(v_))
            k_=np.argmax(g_);
            if g_[k_]>2.0: out[r_]=Q_[k_]
        return out
    Lp=snap(Lp,1);Rp=snap(Rp,-1)
    dark=lambda P:map_coordinates(lum,[(P[:,1]-cz+H)/S,(P[:,0]-cx+H)/S],order=1)
    # each curb = a stiff smooth curve (bending penalty): straight where the photo is straight, gentle tapers where
    # the road widens, never a jump between pieces; outliers (car, shadow, driveway) lose their vote
    LAM=float(os.environ.get('LAM',3000))
    D2=np.diff(np.eye(n),2,axis=0);K=LAM*D2.T@D2
    # each curb = straight runs joined by short tapers (a road is built that way): fit with an L1 penalty on its bending,
    # so it stays dead straight where the photo is straight but takes a real taper (turn lane, median nose) as one
    # clean kink pair; data errors (car, shadow, driveway) are down-weighted (Huber), not followed
    LAM=float(os.environ.get('LAM1',1.5));D2=np.diff(np.eye(n),2,axis=0)
    def robust(P,w0):
        e=np.einsum('ij,ij->i',P-A,N);f=e.copy();f[w0<0.5]=np.interp(np.where(w0<0.5)[0],np.where(w0>=0.5)[0],e[w0>=0.5]) if (w0>=0.5).any() else f
        for _ in range(25):
            r=e-f;wd=w0*np.minimum(1.0,0.25/np.maximum(np.abs(r),1e-6))
            ws=LAM/np.maximum(np.abs(D2@f),0.003)
            f=np.linalg.solve(np.diag(wd)+D2.T@(ws[:,None]*D2)+1e-9*np.eye(n),wd*e)
        dropped=int(((np.abs(e-f)>0.35)&(w0>0.5)).sum())
        return A+N*f[:,None],dropped
    carL=dark(Lp+N*1.2)<0.55*np.median(dark(A));carR=dark(Rp-N*1.2)<0.55*np.median(dark(A))
    near=good&(dj>11)&~far;w0=far*1.0+near*0.5+0.001   # curbs near the crossing count too (half vote), so the curb runs true into the corner
    Lf,dl=robust(Lp,np.where(carL,0.001,w0));Rf,dr=robust(Rp,np.where(carR,0.001,w0))
    print('    curb points dropped (car/shadow/driveway): left',dl+int((carL&far).sum()),'right',dr+int((carR&far).sum()))
    # the reference line is the curb that stays put (the other one steps out where a turn bay is added)
    bend=lambda Q:float(np.abs(np.diff(Q,2,axis=0)).sum())
    wl=np.array([np.dot(Rf[r]-Lf[r],N[r]) for r in range(n)])
    spreadL=float(np.std(np.einsum('ij,ij->i',Lp-A,N)[far]-gaussian_filter1d(np.einsum('ij,ij->i',Lp-A,N),40)[far]))
    spreadR=float(np.std(np.einsum('ij,ij->i',Rp-A,N)[far]-gaussian_filter1d(np.einsum('ij,ij->i',Rp-A,N),40)[far]))
    useL=bend(Lf)+5*spreadL<=bend(Rf)+5*spreadR
    ref=Lf if useL else Rf
    Tr=np.gradient(ref,axis=0);Tr/=np.hypot(*Tr.T)[:,None];Nr=np.stack([-Tr[:,1],Tr[:,0]],1)
    other=Rf if useL else Lf;sgn=1 if useL else -1
    Wm=np.array([sgn*np.dot(other[r]-ref[r],Nr[r]) for r in range(n)])
    # 2) lane sections: width as flat runs, junction rows carry the width of the road next to them
    Wf=fit.flat_runs(Wm,far.astype(float)+0.001,step=3,pen=PEN_W,tol=0.4,taper=1)
    # 3) paint: bright lines measured from the reference line, every metre
    um=np.arange(0.5,14,0.15)
    G=np.array([np.interp(um,sgn*np.array([np.dot(A[r]+N[r]*tt-ref[r],Nr[r]) for tt in t])[::sgn],Th[r][::sgn]) for r in range(n)])
    G[~good]=0
    prof=gaussian_filter1d(np.maximum(0,G-np.median(G[G>0])).mean(0),1.0)
    pk=[q for q in range(3,len(um)-3) if prof[q]==prof[max(0,q-6):q+7].max() and prof[q]>0.25*prof.max() and 1.5<um[q]<float(np.median(Wm[far]))-1.5]
    lines=sorted(um[q] for q in pk)
    # lane count per flat run: from the paint where seen, else width / 3.6
    secs=[];r0=0
    for r in range(1,n+1):
        if r==n or abs(Wf[r]-Wf[r0])>0.4:
            w=float(np.median(Wf[r0:r]));nl=max(1,int(round(w/LW)))
            secs.append(dict(s0=r0,s1=r,width=round(w,2),lanes=nl));r0=r
    roads.append(dict(Th=Th,L=L,R=R,A=A,Nax=N,hwy=c['t'].get('highway'),Lf=Lf,Rf=Rf,useL=useL,Wf=Wf,name=c['t'].get('name'),oneway=c['t'].get('oneway')=='yes',ref=ref,N=Nr*sgn,secs=secs,lines=lines,good=good,dj=dj))
    print(c['t'].get('name'),c['t'].get('oneway'),'ref','L' if useL else 'R','sections',[(s['s0'],s['s1'],s['width'],s['lanes']) for s in secs],'paint at',[round(x,2) for x in lines])
import pickle;pickle.dump(roads,open(WD+'/model.pkl','wb'))
