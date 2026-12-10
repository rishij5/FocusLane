import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Lanes: lane lines, edge lines, turn lanes and their marks, built from road rules and placed with the photo.
# For each of the route's carriageways, the finished curbs (pave_model rings) are read every metre. The usual width
# gives the number of through lanes (3.6 m each, never fewer than 1); a widening by most of a lane that runs into a
# crossing is a turn lane on the side whose curb moved. Lines are then laid out from the curbs, and the photo only
# moves them: one sideways shift per line per stretch (to the paint it can see), and the dash phase (10 ft dash,
# 30 ft gap). Edge lines and stop bars are drawn only where the photo shows them. Replaces the paint and marks in
# pave_model.json; writes lanes.json (what was decided and why) and lanes.jpg (the result on the photo).
import json,math,numpy as np
from PIL import Image,ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
sys.path.insert(0,os.path.join(HERE,'..','trace'));import fit,roads
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;nodes=d['net']['nodes']
pm=json.load(open(WD+'/pave_model.json'))
img=np.asarray(Image.open(WD+'/m_sat.png').convert('RGB'),np.float32)/255
lum=img.mean(-1);WH=ndi.gaussian_filter(lum-ndi.grey_opening(lum,size=(7,7)),0.7)       # thin bright lines (white paint)
mx=img.max(-1);mn=img.min(-1);YL=ndi.gaussian_filter((img[...,0]+img[...,1])/2-img[...,2]-((mx-mn)*0),0.7)   # yellowness
YL=YL-ndi.median_filter(YL,size=15)
samp=lambda F,P:map_coordinates(F,[(P[...,1]-cz+H)/S,(P[...,0]-cx+H)/S],order=1,mode='nearest')
# pavement from the finished rings (even-odd: medians are holes)
canvas=Image.new('1',(NPX,NPX),0);dr=ImageDraw.Draw(canvas)
for rg in pm['rings']:
    q=np.array(rg);m_=Image.new('1',(NPX,NPX),0);ImageDraw.Draw(m_).polygon([((x-cx+H)/S,(z-cz+H)/S) for x,z in q],fill=1)
    canvas=Image.fromarray(np.asarray(canvas)^np.asarray(m_))
PAVE=np.asarray(canvas).astype(float)
x0,z0,x1,z1=pm['coverage'][0]
inside=lambda P:(P[:,0]>x0)&(P[:,0]<x1)&(P[:,1]>z0)&(P[:,1]<z1)
LW=3.6;DASH,PER=3.05,12.19                    # Texas/MUTCD broken line: 10 ft dash, 30 ft gap
keep,J,ways=roads.route_roads(d,nodes,40)
paint=[];symbols=[];log=[]
def polyline(A,N,off,rows):
    P=A[rows]+N[rows]*off[rows][:,None];return P.round(3).tolist()
for c in keep:
    if c.get('stub') or c['t'].get('oneway')!='yes': continue          # the route's divided carriageways
    A,T,N=fit.axis(c['P']);ins=inside(A)
    if ins.sum()<20: continue
    A,T,N=A[ins],T[ins],N[ins];n=len(A);ds=float(np.median(np.hypot(*np.diff(A,axis=0).T)))
    t=np.arange(-14,14.001,0.1);c0=len(t)//2;Q=A[:,None,:]+N[:,None,:]*t[None,:,None];pv=samp(PAVE,Q)>0.5
    L=np.full(n,np.nan);R=np.full(n,np.nan)
    for r in range(n):
        k=c0
        if not pv[r,k]:
            ks=np.where(pv[r])[0]
            if not len(ks) or abs(ks[np.argmin(abs(ks-c0))]-c0)>30: continue
            k=ks[np.argmin(abs(ks-c0))]
        a=b=k
        while a>0 and pv[r,a-1]: a-=1
        while b<len(t)-1 and pv[r,b+1]: b+=1
        if a>0 and b<len(t)-1: L[r]=t[a];R[r]=t[b]
    W=R-L;open_=np.isnan(W)|(W>16)                 # crossings: no curb within reach, or a side street's mouth
    # rows close to a crossing (downstream, in travel direction = increasing row) and the distance to it
    jrow=np.where(open_)[0];dnext=np.full(n,1e9);dprev=np.full(n,1e9)
    for r in range(n):
        a_=jrow[jrow>r];b_=jrow[jrow<r]
        if len(a_): dnext[r]=(a_[0]-r)*ds
        if len(b_): dprev[r]=(r-b_[-1])*ds
    good=~open_
    if good.sum()<20: continue
    W0=float(np.percentile(W[good&(dnext>25)&(dprev>25)] if (good&(dnext>25)&(dprev>25)).sum()>20 else W[good],30))
    nl=max(1,int(round((W0-0.3)/LW)))
    Lm=float(np.median(L[good&(W<W0+1)]));Rm=float(np.median(R[good&(W<W0+1)]))
    # turn lanes: widened by most of a lane, for at least 15 m, running into the next crossing
    wide=good&(W>W0+2.4);bays=[]
    lab,nb_=ndi.label(wide)
    for k in range(1,nb_+1):
        rows=np.where(lab==k)[0]
        if (rows[-1]-rows[0])*ds<15 or dnext[rows[-1]]>12: continue
        # which curb moved: compare the stretch just before the widening with the widest part
        pre=np.arange(max(0,rows[0]-25),max(1,rows[0]-5));pre=pre[good[pre]&(W[pre]<W0+1.2)] if len(pre) else pre
        if len(pre)<3: pre=np.where(good&(W<W0+1))[0]
        top=rows[np.argsort(W[rows])[-max(3,len(rows)//3):]]
        dL=float(np.median(L[pre])-np.median(L[top]));dR=float(np.median(R[top])-np.median(R[pre]))
        side=-1 if dL>dR else 1
        # the painted arrows decide when they can be seen: more white marking in the left-most or the right-most
        # lane band over the widened stretch
        bl=A[rows][:,None,:]+N[rows][:,None,:]*(L[rows][:,None]+np.linspace(0.6,3.0,9)[None,:])[...,None]
        br=A[rows][:,None,:]+N[rows][:,None,:]*(R[rows][:,None]-np.linspace(0.6,3.0,9)[None,:])[...,None]
        ml=float(np.mean(samp(WH,bl)>0.06));mr=float(np.mean(samp(WH,br)>0.06))
        if max(ml,mr)>0.01 and abs(ml-mr)>0.5*max(ml,mr): side=-1 if ml>mr else 1
        # extend back over the taper (where the widening starts) for the line's start
        st=rows[0]
        while st>0 and good[st-1] and W[st-1]>W0+1.2: st-=1
        bays.append(dict(rows=rows,side=side,start=st,end=rows[-1],marks=(round(ml,3),round(mr,3)),shape=(round(dL,2),round(dR,2))))
    # through edges: where a turn lane is, the through lanes are measured from the other curb
    Lt=L.copy();Rt=R.copy()
    for b in bays:
        rr=np.arange(b['start'],b['end']+1)
        if b['side']<0: Lt[rr]=np.maximum(L[rr],R[rr]-W0)
        else: Rt[rr]=np.minimum(R[rr],L[rr]+W0)
    for arr in (Lt,Rt):                            # smooth the through edges (curb wiggles, taper ends)
        ok=~np.isnan(arr);arr[ok]=ndi.uniform_filter1d(arr[ok],9,mode='nearest')
    # stretches between crossings
    runs=[r_ for r_ in np.split(np.where(good)[0],np.where(np.diff(np.where(good)[0])>1)[0]+1) if len(r_)*ds>=12]
    name=c['t'].get('name','?');info=dict(road=name,through_width=round(W0,2),through_lanes=nl,turn_lanes=[],lines=[])
    for rows in runs:
        # lane lines between through lanes: evenly between the through edges, then one shift to the paint
        for k in range(1,nl):
            off=Lt+(Rt-Lt)*k/nl
            best=(0,-1)
            for sh in np.arange(-0.6,0.61,0.05):
                P=A[rows]+N[rows]*(off[rows]+sh)[:,None];v=samp(WH,P)
                sc=float(np.percentile(v,80))
                if sc>best[1]: best=(sh,sc)
            sh=best[0] if best[1]>0.02 else 0.0
            off=off+sh;P=A[rows]+N[rows]*off[rows][:,None];v=samp(WH,P)
            # dash phase: the 10/30 ft pattern that covers the most paint
            # dash pattern: the dash is 10 ft; the gap varies by road (30 ft standard, longer on some city streets),
            # so period and phase are fitted together on this line's paint
            sa=(rows-rows[0])*ds;bp=(0,-1,PER)
            for per in np.arange(11.0,16.01,0.1):
                for ph in np.arange(0,per,0.2):
                    on=((sa-ph)%per)<DASH;sc=float(v[on].mean()-v[~on].mean()) if on.any() and (~on).any() else 0
                    if sc>bp[1]: bp=(ph,sc,per)
            if bp[1]<0.01: bp=(0,bp[1],PER)
            # the line stops where a turn lane's solid line or the stop bar takes over
            paint.append(dict(kind='dash',color='white',pts=polyline(A,N,off,rows),period=round(float(bp[2]),2),center=round(float(bp[0]+DASH/2),2)))
            info['lines'].append(dict(kind='lane line',rows=[int(rows[0]),int(rows[-1])],shift=round(float(sh),2),paint_seen=round(best[1],3),dash_phase=round(float(bp[0]),2),dash_period=round(float(bp[2]),2),dash_contrast=round(bp[1],3)))
        # edge lines: only where the photo shows them (yellow on the median side, white on the outside)
        for side,col,base in ((-1,'yellow',L),(1,'white',R)):
            off=base+(-side)*0.3;P=A[rows]+N[rows]*off[rows][:,None]
            F=YL if col=='yellow' else WH;v=samp(F,P);mid=samp(F,A[rows]+N[rows]*((Lt[rows]+Rt[rows])/2)[:,None])
            seen=float(np.mean(v>np.percentile(mid,90)+0.015))
            if seen>0.5:
                paint.append(dict(kind='solid',color=col,pts=polyline(A,N,off,rows)))
            info['lines'].append(dict(kind=f'{col} edge line',rows=[int(rows[0]),int(rows[-1])],seen=round(seen,2),drawn=seen>0.5))
    for b in bays:
        rr=np.arange(b['start'],b['end']+1);sd=b['side'];edge=Lt if sd<0 else Rt
        # solid line between the turn lane and the through lanes, from the end of the taper to the crossing
        ex=W[rr]-W0;full=rr[ex>0.95*np.percentile(ex,90)];s0=full[0] if len(full) else rr[0]
        src='shape'     # (the solid line itself is too faint at 15 cm a pixel to time reliably; the joint beside it misleads)
        lr=np.arange(s0,b['end']+1)
        paint.append(dict(kind='solid',color='white',pts=polyline(A,N,edge,lr),bay=dict(side=int(sd))))
        # stop bar: across the whole carriageway, 1 m before the crossing, only if the photo shows a bar there
        e=b['end'];found=None
        for back in np.arange(0,8,0.25):
            r_=max(0,e-int(round(back/ds)));a_,b_=(L[r_]+0.4,edge[r_]) if sd<0 else (edge[r_],R[r_]-0.4)
            q=A[r_]+N[r_]*np.linspace(a_,b_,20)[:,None];v=float(np.median(samp(WH,q)))
            if found is None or v>found[1]: found=(r_,v)
        r_=found[0];bar=found[1]>0.03
        a_,b_=(L[r_],edge[r_]) if sd<0 else (edge[r_],R[r_]);mid=(a_+b_)/2;P=A[r_]+N[r_]*mid
        if bar: symbols.append(dict(kind='stopbar',x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[r_,0]),4),fz=round(float(T[r_,1]),4),w=round(float(b_-a_),2)))
        # arrows and ONLY in the middle of the turn lane: arrow, ONLY, arrow back from the stop bar
        bayc=(edge+(L if sd<0 else R))/2;kind='arrow-left' if sd<0 else 'arrow-right'
        span=(b['end']-s0)*ds
        for kk,back in ((kind,3.5),('only',9.0),(kind,14.5)):
            if back>span-3: continue
            r2=max(0,e-int(round((back+(e-r_)*ds)/ds)));P=A[r2]+N[r2]*bayc[r2]
            symbols.append(dict(kind=kk,x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[r2,0]),4),fz=round(float(T[r2,1]),4)))
        info['turn_lanes'].append(dict(line_from=src,side='left' if sd<0 else 'right',marks_left_right=b['marks'],curb_moved_left_right=b['shape'],length_m=round(span,1),width_m=round(float(np.median(W[full]-W0)) if len(full) else 0,2),stop_bar=bool(bar),stop_bar_paint=round(found[1],3)))
    log.append(info)
pm['paint']=paint;pm['symbols']=symbols;pm['lanes']='s9_lanes'
json.dump(pm,open(WD+'/pave_model.json','w'));json.dump(log,open(WD+'/lanes.json','w'),indent=1)
for l in log: print(json.dumps(l))
# picture: the result on the photo
o=Image.fromarray((img*255).astype(np.uint8));g=ImageDraw.Draw(o);px=lambda q:((q[0]-cx+H)/S,(q[1]-cz+H)/S)
for rg in pm['rings']: g.line([px(q) for q in rg],fill=(0,255,255),width=2)
for l in paint:
    P=np.array(l['pts']);col=(255,220,0) if l['color']=='yellow' else (255,60,60) if l.get('bay') else (255,255,255)
    if l['kind']=='dash':
        s_=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);ph=((s_-l['center']+1.5)%l['period'])<3
        for i in range(len(P)-1):
            if ph[i]: g.line([px(P[i]),px(P[i+1])],fill=(255,60,255),width=4)
    else: g.line([px(q) for q in P],fill=col,width=3)
for m in symbols:
    p=px((m['x'],m['z']));g.ellipse([p[0]-6,p[1]-6,p[0]+6,p[1]+6],outline=(255,0,255) if m['kind']!='stopbar' else (0,255,0),width=3)
o.save(WD+'/lanes.jpg',quality=90)
