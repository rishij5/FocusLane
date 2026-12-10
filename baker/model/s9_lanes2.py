import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Lanes, by scoring whole layouts. Each route carriageway is straightened (strip.py: rows every 0.25 m along the road,
# columns every 0.05 m across, from the left curb). At every metre a layout is a number of through lanes (1-3) plus an
# optional turn lane on the left or right. A layout predicts where the lines, the wheel paths and the arrows should be,
# and it is scored against what the photo shows there:
#   paint     - the matched-filter paint response near each predicted line, summed over +-15 m
#   wheels    - darker tyre tracks 0.9 m either side of each predicted lane centre (concrete only, a weak vote)
#   arrows    - large white marks: wanted inside a turn lane, unwanted in through lanes
#   design    - lane widths near 3.65 m (11-12 ft); a turn lane only within 90 m before a crossing
# The best layout along the whole road is found with a Viterbi pass (changing layout costs, so it changes only where
# the evidence does). Lines are then drawn from the layout: dashed between through lanes (dash rhythm fitted to the
# paint), solid between a turn lane and the through lanes, arrows and ONLY in turn lanes, stop bars where seen.
import json,math,numpy as np
from PIL import Image,ImageDraw
from scipy import ndimage as ndi
from strip import strips,paint_response,load_photo,car_mask,curbs_from_rings,DA,DU,cx,cz,d as RD,nodes as RN
import roads as _roads
_k,_J,_w=_roads.route_roads(RD,RN,40);JNODES=np.array(_J) if len(_J) else np.zeros((0,2))
pm=json.load(open(WD+'/pave_model.json'));ph=load_photo(WD+'/m_sat.png')
CARS=car_mask(ph,ndi.binary_dilation(curbs_from_rings(pm)>0.5,iterations=2));CARS3=np.repeat(CARS[...,None].astype(np.float32),3,-1)
print('vehicle pixels',int(CARS.sum()))
CAR_W=float(os.environ.get('CAR_W',1.5))
LW0,LWS=3.65,0.28;STEP=4                       # layout decided every STEP rows (1 m)
LAYOUTS=[(n,b) for n in (1,2,3) for b in (0,-1,1,2)]   # b: 0 none, -1 turn lane on the left, +1 on the right, 2 both
paint=[];symbols=[];log=[];lanes_c=[]
def wsum(F,half):                              # running mean along rows over +-half rows
    return ndi.uniform_filter1d(F,2*half+1,axis=0,mode='nearest')

def twoway(st):
    """An undivided road: lanes each way around a centre (double yellow, or a two-way left-turn lane between yellow
    lines). Each stretch between crossings gets one layout, scored on the paint (yellow and white) and lane widths."""
    G=st['strips'][0];Gl=G.mean(-1);cols=st['cols'];L,R=st['L'],st['R'];n=len(Gl);A,T,N,Ls=st['A'],st['T'],st['N'],st['Ls']
    W=R-L;open_=np.isnan(W)|(W>22);good=~open_
    to_world=lambda rr,u:(A[rr]+N[rr]*(Ls[rr]+u)[:,None])
    ci=lambda u:np.clip(np.round((u-cols[0])/DU).astype(int),0,len(cols)-1)
    pav=(cols[None,:]>np.nan_to_num(L,nan=99)[:,None]+0.3)&(cols[None,:]<np.nan_to_num(R,nan=-99)[:,None]-0.3)
    def evid(F):
        rsp=np.where(pav,np.clip(paint_response(F),0,None),0);Pw=wsum(rsp,60)
        med=np.array([np.median(Pw[r][pav[r]]) if pav[r].any() else 1 for r in range(n)])
        return rsp,np.log(np.maximum(Pw/np.maximum(med,1e-4)[:,None],1e-3))
    respW,PW=evid(Gl)
    yel=np.clip((G[...,0]+G[...,1])/2-G[...,2],0,None);respY,PY=evid(yel)
    big=ndi.white_tophat(Gl,size=(9,13));md=float(np.median(big[pav]));mad=float(np.median(np.abs(big[pav]-md)))+1e-6
    blob=(big>md+5*mad)&pav;lab_,nb_=ndi.label(blob);keepc=np.zeros(nb_+1,bool)
    for i_,sl in enumerate(ndi.find_objects(lab_),1):
        if sl is None: continue
        keepc[i_]=int((lab_[sl]==i_).sum())>=30 and (sl[1].stop-sl[1].start)>=6 and (sl[0].stop-sl[0].start)<=40
    Bw=wsum(keepc[lab_].astype(np.float32),40)
    okr=good&~np.isnan(R);okl=good&~np.isnan(L)
    if okr.sum()<40 or okl.sum()<40: return
    Lc=np.interp(np.arange(n),np.where(okl)[0],L[okl]);Rc=np.interp(np.arange(n),np.where(okr)[0],R[okr])
    gi=np.where(good)[0];runs_=[r_ for r_ in np.split(gi,np.where(np.diff(gi)>1)[0]+1) if len(r_)*DA>=15]
    info=dict(road=st['name'],kind='two-way',stretches=[],lines=[])
    for rr in runs_:
        for C_ in (Lc,Rc): C_[rr]=ndi.uniform_filter1d(ndi.median_filter(C_[rr],41,mode='nearest'),41,mode='nearest')
        Wm=float(np.median(Rc[rr]-Lc[rr]));C=(Lc[rr]+Rc[rr])/2;best=None
        for k in (1,2):
            for tw in (0,1):
                m=2*k+tw;lw=Wm/m;tww=lw if tw else 0.0
                sc=-0.5*((lw-LW0)/LWS)**2*len(rr)/40
                ys=[C-tww/2,C+tww/2] if tw else [C]
                for y in ys: sc+=1.6*float(np.mean(np.max([PY[rr,ci(y+o_)] for o_ in np.arange(-0.3,0.31,DU)],0)))*len(rr)/40
                # turn arrows down the middle are the mark of a centre turn lane; arrows elsewhere are not
                cb=float(np.mean([Bw[r,ci(C[i_]-1.2):ci(C[i_]+1.2)+1].mean() for i_,r in enumerate(rr)]))
                sc+=(40*cb if tw else -40*cb)*len(rr)/40
                for side in (-1,1):
                    for j in range(1,k):
                        u=C+side*(tww/2+j*lw);sc+=1.6*float(np.mean(np.max([PW[rr,ci(u+o_)] for o_ in np.arange(-0.3,0.31,DU)],0)))*len(rr)/40
                if best is None or sc>best[0]: best=(sc,k,tw,lw)
        _,k,tw,lw=best;tww=lw if tw else 0.0
        # centre correction from the yellow paint
        offs=np.arange(-0.5,0.501,DU);cand=np.array([PY[rr,ci(C+o_)] for o_ in offs]).mean(1);cc=float(offs[np.argmax(cand)]) if cand.max()>0.4 and not tw else 0.0
        C=C+cc
        if tw:
            for side in (-1,1):
                paint.append(dict(kind='solid',color='yellow',pts=to_world(rr,C+side*(tww/2+0.08)).round(3).tolist()))
                paint.append(dict(kind='dash',color='yellow',pts=to_world(rr,C+side*(tww/2-0.15)).round(3).tolist(),period=12.19,center=1.5))
        else:
            for side in (-1,1): paint.append(dict(kind='solid',color='yellow',pts=to_world(rr,C+side*0.1).round(3).tolist()))
        for side in (-1,1):
            for j in range(1,k):
                paint.append(dict(kind='dash',color='white',pts=to_world(rr,C+side*(tww/2+j*lw)).round(3).tolist(),period=12.19,center=1.5))
            for j in range(k):                       # lane centres, pointing the way the lane's traffic goes
                u=C+side*(tww/2+(j+0.5)*lw);P=to_world(rr,u).round(3).tolist()
                lanes_c.append(dict(role='through',j=int(j),pts=P if side>0 else P[::-1]))
        info['stretches'].append(dict(centre_marks_pct=round(100*float(np.mean([Bw[r,ci(C[i_]-1.2):ci(C[i_]+1.2)+1].mean() for i_,r in enumerate(rr)])),2),from_m=round(rr[0]*DA,1),to_m=round(rr[-1]*DA,1),lanes_each_way=k,centre_turn_lane=bool(tw),lane_width=round(lw,2),width=round(Wm,2)))
    log.append(info)

for st in strips(pm,[ph,CARS3]):
    if st['twoway']:
        twoway(st);continue
    G=st['strips'][0].mean(-1);cols=st['cols'];L,R=st['L'],st['R'];n=len(G);A,T,N,Ls=st['A'],st['T'],st['N'],st['Ls']
    W=R-L;open_=np.isnan(W)|(W>16)
    # ---- evidence maps (rows x cols), each normalised per row over the pavement
    pav=(cols[None,:]>np.nan_to_num(L,nan=99)[:,None]+0.3)&(cols[None,:]<np.nan_to_num(R,nan=-99)[:,None]-0.3)
    resp=np.where(pav,np.clip(paint_response(G),0,None),0)
    Pw=wsum(resp,60);Pmed=np.array([np.median(Pw[r][pav[r]]) if pav[r].any() else 1 for r in range(n)])
    PAINT=np.log(np.maximum(Pw/np.maximum(Pmed,1e-4)[:,None],1e-3))          # ~0 background, ~1 a real line
    lumd=G-ndi.uniform_filter1d(G,41,axis=1,mode='nearest')                 # remove the slow across-road trend
    Dw=wsum(np.where(pav,-ndi.uniform_filter1d(lumd,11,axis=1),0),60)        # darkness, 0.55 m wide, +-15 m
    Dz=np.array([(Dw[r]-np.mean(Dw[r][pav[r]]))/(np.std(Dw[r][pav[r]])+1e-6) if pav[r].sum()>20 else 0*Dw[r] for r in range(n)])
    CM=wsum(np.where(pav,st['strips'][1][...,0],0),120)                       # vehicles over +-30 m
    CMn=CM/np.maximum(CM.max(1,keepdims=True),1e-6)
    big=ndi.white_tophat(G,size=(9,13))                                       # bright marks wider than a line
    md=float(np.median(big[pav]));mad=float(np.median(np.abs(big[pav]-md)))+1e-6
    blob=(big>md+5*mad)&pav;lab_,nb_=ndi.label(blob)
    keepc=np.zeros(nb_+1,bool)
    for i_,sl in enumerate(ndi.find_objects(lab_),1):
        if sl is None: continue
        hgt=sl[0].stop-sl[0].start;wid=sl[1].stop-sl[1].start;npx=int((lab_[sl]==i_).sum())
        keepc[i_]=npx>=30 and wid>=6 and hgt<=40          # arrows/words: wider than a line, shorter than 10 m
    blob=keepc[lab_]
    Bw=wsum(blob.astype(np.float32),40)
    HR=ndi.uniform_filter1d(G-(np.roll(G,4,0)+np.roll(G,-4,0))/2,7,axis=1)       # bright band across the road (stop bar)
    # rows to the next crossing (downstream = increasing rows)
    jr=np.where(open_)[0];dnext=np.full(n,1e9)
    for r in range(n):
        a_=jr[jr>r]
        if len(a_): dnext[r]=(a_[0]-r)*DA
    # crossings from the map too (a wide junction can keep curbs on both sides, so it never reads as open): the
    # stop line sits about 15 m before the crossing's centre
    for q in JNODES:
        dd=np.hypot(*(A-q).T);r0=int(np.argmin(dd))
        if dd[r0]>20 or r0 in (0,n-1): continue
        for r in range(r0):
            dnext[r]=min(dnext[r],max(0.0,(r0-r)*DA-15))
    ci=lambda u:np.clip(np.round((u-cols[0])/DU).astype(int),0,len(cols)-1)
    def lines_of(r,lay):
        """lane edges (left to right) for a layout at row r: list of u; and which lane is the turn lane"""
        k,b=lay;m=k+(0 if b==0 else 2 if b==2 else 1);w=W[r]/m;edges=[L[r]+w*i for i in range(m+1)]
        turn=set([0] if b in (-1,2) else [])|set([m-1] if b in (1,2) else [])
        return edges,turn,w
    def score(r,lay):
        if open_[r]: return 0.0
        edges,turn,w=lines_of(r,lay);k,b=lay
        s=-0.5*((w-LW0)/LWS)**2
        if b!=0 and dnext[r]>90: s-=4
        for e in edges[1:-1]:                    # every inner line should have paint near it (+-0.3 m)
            s+=1.6*float(np.max(PAINT[r,ci(e-0.3):ci(e+0.3)+1]))
        cm_on=0.0;cm_off=0.0
        for e in edges[1:-1]: cm_off+=float(CMn[r,ci(e)])
        for i in range(len(edges)-1):            # wheel paths
            c_=(edges[i]+edges[i+1])/2;s+=0.25*float(Dz[r,ci(c_-0.9)]+Dz[r,ci(c_+0.9)]);cm_on+=float(CMn[r,ci(c_)])
            band=Bw[r,ci(edges[i]+0.5):ci(edges[i+1]-0.5)+1].mean() if edges[i+1]-edges[i]>1.2 else 0
            s+=(25*band if i in turn else -25*band)
        # vehicles queue in the middle of lanes, never on a lane line (only counts where there are cars)
        if CAR_W and CM[r].max()>0.02: s+=CAR_W*(cm_on/(len(edges)-1))-CAR_W*(cm_off/max(1,len(edges)-2))
        return s
    rows=np.arange(0,n,STEP);K=len(LAYOUTS);SC=np.array([[score(r,l) for l in LAYOUTS] for r in rows])
    # Viterbi: changing the number of through lanes costs more than adding/removing a turn lane
    sw=np.array([[0 if a==b else (3.0 if a[0]==b[0] else 9.0) for b in LAYOUTS] for a in LAYOUTS])
    V=SC[0].copy();BP=np.zeros((len(rows),K),int)
    for t in range(1,len(rows)):
        if open_[rows[t]]: M=V[:,None]-0*sw
        else: M=V[:,None]-sw
        BP[t]=np.argmax(M,0);V=M[BP[t],np.arange(K)]+SC[t]
    path=np.zeros(len(rows),int);path[-1]=int(np.argmax(V))
    for t in range(len(rows)-1,0,-1): path[t-1]=BP[t,path[t]]
    lay_r=np.array([LAYOUTS[path[min(len(rows)-1,r//STEP)]] for r in range(n)])
    # a turn lane must run into a crossing: drop turn-lane stretches that end > 12 m before one
    for side in (-1,1):                          # each side's turn lane on its own
        has=np.isin(lay_r[:,1],(side,2));lab,nl=ndi.label(has)
        for i in range(1,nl+1):
            rr=np.where(lab==i)[0]
            if dnext[rr[-1]]>12 or (rr[-1]-rr[0])*DA<15:
                for r in rr:
                    b0=lay_r[r,1];lay_r[r,1]=(0 if b0==side else -side) if b0!=2 else -side
    # ---- clean-up: an idealised road built from the layout
    good=~open_;to_world=lambda rr,u:(A[rr]+N[rr]*(Ls[rr]+u)[:,None])
    # 1) no layout runs shorter than 20 m (they are noise): merge each short run into its longer neighbour
    MIN=int(20/DA)
    for _ in range(6):
        segs=[];r=0
        while r<n:
            q_=r
            while q_<n and good[q_]==good[r] and tuple(lay_r[q_])==tuple(lay_r[r]): q_+=1
            segs.append([r,q_]);r=q_
        changed=False
        for i_,(r0,r1) in enumerate(segs):
            if not good[r0] or r1-r0>=MIN: continue
            nb=[j for j in (i_-1,i_+1) if 0<=j<len(segs) and good[segs[j][0]]]
            if not nb: continue
            j=max(nb,key=lambda j:segs[j][1]-segs[j][0]);lay_r[r0:r1]=lay_r[segs[j][0]];changed=True
        if not changed: break
    # 2) smooth curbs (the strip's left curb is the reference, u=0; the right curb is smoothed the same way)
    # (smoothed within each stretch only, so nothing from a crossing's corners leaks into the curb line)
    okr=good&~np.isnan(R);Rc=np.interp(np.arange(n),np.where(okr)[0],R[okr])
    okl=good&~np.isnan(L);Lc=np.interp(np.arange(n),np.where(okl)[0],L[okl])
    gi0=np.where(good)[0];HOLD=int(15/DA)
    for rr_ in np.split(gi0,np.where(np.diff(gi0)>1)[0]+1):
        for C_ in (Lc,Rc):
            if len(rr_)>2*HOLD+4:                  # hold the curb steady over the last 15 m into a crossing (corners, noses)
                C_[rr_[-HOLD:]]=np.median(C_[rr_[-2*HOLD:-HOLD]]);C_[rr_[:HOLD]]=np.median(C_[rr_[HOLD:2*HOLD]])
            C_[rr_]=ndi.uniform_filter1d(ndi.median_filter(C_[rr_],41,mode='nearest'),41,mode='nearest')
    gi=gi0
    # 3) one through-lane width for the whole carriageway: from stretches without turn lanes
    k_=lay_r[:,0];b_=lay_r[:,1];plain=good&(b_==0)
    lw=float(np.median((Rc-Lc)[plain]/k_[plain])) if plain.sum()>40 else LW0
    lw=float(np.clip(lw,3.2,4.1))
    # 4) the band the through lanes occupy, row by row; turn lanes take what is left beside it
    # the through lanes: beside a one-sided turn lane they keep their distance from the other curb; with turn lanes on
    # both sides the road widens around them evenly
    C=np.where(b_==-1,Rc-k_*lw/2,np.where(b_==1,Lc+k_*lw/2,(Lc+Rc)/2))
    TL=C-k_*lw/2;TR=C+k_*lw/2
    TL=np.where(b_==0,Lc,TL);TR=np.where(b_==0,Rc,TR)     # no turn lane: the lanes fill the road (curb to curb)
    # gentle shifts where the band moves (start or end of a turn lane): ease over 25 m
    TLs=TL.copy();TRs=TR.copy()
    for rr_ in np.split(gi,np.where(np.diff(gi)>1)[0]+1):
        for X_,Y_ in ((TL,TLs),(TR,TRs)):
            Y_[rr_]=ndi.uniform_filter1d(ndi.uniform_filter1d(X_[rr_],int(12.5/DA),mode='nearest'),int(12.5/DA),mode='nearest')
    # 5) one constant correction per line role, from the paint (median distance between model and paint)
    def paint_offset(U,rows):
        offs=np.arange(-0.45,0.451,DU);c_=np.array([PAINT[rows,ci(U[rows]+o_)] for o_ in offs]);bi=np.argmax(c_,0);bv=c_[bi,np.arange(len(rows))]
        ok_=bv>0.5;return float(np.median(offs[bi][ok_])) if ok_.sum()>40 else 0.0
    def runs(mask):
        idx=np.where(mask)[0]
        return [r_ for r_ in np.split(idx,np.where(np.diff(idx)>1)[0]+1) if len(r_)*DA>=8] if len(idx) else []
    info=dict(road=st['name'],through_lane_width=round(lw,2),stretches=[],lines=[])
    # through lane lines: line j sits j lane widths from the band's left edge, everywhere it exists
    for j in range(1,int(k_.max())):
        U=TLs+j*(TRs-TLs)/np.maximum(k_,1);has=good&(k_>j)
        for rr in runs(has):
            corr=paint_offset(U,rr);u=U[rr]+corr
            v=np.max([resp[rr,ci(u)+d_] for d_ in (-2,-1,0,1,2)],0);sa=(rr-rr[0])*DA;bp=(0,-1,12.19)
            if len(rr)*DA>20:
                for per in np.arange(11.0,16.01,0.1):
                    for ph_ in np.arange(0,per,0.2):
                        on=((sa-ph_)%per)<3.05;sc=float(v[on].mean()-v[~on].mean())
                        if sc>bp[1]: bp=(ph_,sc,per)
            paint.append(dict(kind='dash',color='white',pts=to_world(rr,u).round(3).tolist(),period=round(float(bp[2]),2),center=round(float(bp[0]+1.525),2)))
            info['lines'].append(dict(kind='lane line',from_m=round(rr[0]*DA,1),to_m=round(rr[-1]*DA,1),paint_correction=round(corr,2),dash_period=round(float(bp[2]),2)))
    # lane centres for driving: halfway between each through lane's two boundaries, as drawn (with their paint
    # corrections), so the car sits in the middle of the painted lane
    kmax=int(k_.max());corrB=np.zeros(kmax+1)
    for j in range(1,kmax):
        U=TLs+j*(TRs-TLs)/np.maximum(k_,1);rs_=np.where(good&(k_>j))[0]
        if len(rs_)>40: corrB[j]=paint_offset(U,rs_)
    for side,jb,Ub in ((-1,0,TLs),(1,kmax,TRs)):
        rs_=np.where(good&np.isin(b_,(side,2)))[0]
        if len(rs_)>40: corrB[jb]=paint_offset(Ub,rs_)
    for j in range(kmax):
        has=good&(k_>j)
        for rr in runs(has):
            kk=np.maximum(k_[rr],1);ua=TLs[rr]+j*(TRs[rr]-TLs[rr])/kk;ub=TLs[rr]+(j+1)*(TRs[rr]-TLs[rr])/kk
            ca=corrB[j] if j>0 else np.where(np.isin(b_[rr],(-1,2)),corrB[0],0.0)
            cb=corrB[j+1] if j+1<kmax else np.where(np.isin(b_[rr],(1,2)),corrB[kmax],0.0)
            U=(ua+ca+ub+cb)/2;U=ndi.uniform_filter1d(U,int(10/DA),mode='nearest')
            lanes_c.append(dict(role='through',j=int(j),pts=to_world(rr,U).round(3).tolist()))
    # turn lanes: solid line along the band's edge from where the turn lane is nearly full width to the crossing
    for side in (-1,1):
        has=good&np.isin(b_,(side,2))
        for rr in runs(has):
            U=TLs if side<0 else TRs;curb=Lc if side<0 else Rc;bw=np.abs(U-curb)[rr]
            fin=float(np.median(bw[-max(4,int(10/DA)):]))
            if fin<2.4 or dnext[rr[-1]]>14: continue
            full=np.where(bw>=0.85*fin)[0];st0=full[0];r_line=rr[st0:]
            corr=paint_offset(U,r_line);u=U[r_line]+corr
            paint.append(dict(kind='solid',color='white',pts=to_world(r_line,u).round(3).tolist(),bay=dict(side=int(side))))
            # stop bar and arrows, centred in the turn lane
            end=rr[-1];cen=(U+curb)/2+corr/2;bar=None
            for back in range(0,int(8/DA)):
                r_=end-back;lo_,hi_=sorted((U[r_]+corr,curb[r_]));v=float(np.mean(HR[r_,ci(lo_+0.4):ci(hi_-0.4)+1]))
                if bar is None or v>bar[1]: bar=(r_,v)
            ref=[float(np.mean(HR[q_,ci(min(U[q_],curb[q_])+0.4):ci(max(U[q_],curb[q_])-0.4)+1])) for q_ in range(max(rr[0],end-int(40/DA)),end-int(10/DA))]
            z=float((bar[1]-np.median(ref))/(np.std(ref)+1e-6)) if len(ref)>10 else 0.0
            sb=bar[0] if z>4 else end-int(1.0/DA)
            if z>4:
                P=to_world(np.array([sb]),np.array([cen[sb]]))[0]
                symbols.append(dict(kind='stopbar',x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[sb,0]),4),fz=round(float(T[sb,1]),4),w=round(float(abs(U[sb]+corr-curb[sb])),2)))
            kind='arrow-left' if side<0 else 'arrow-right'
            for kk,back in ((kind,3.5),('only',9.0),(kind,14.5)):
                r2=sb-int(back/DA)
                if r2<r_line[0]: continue
                P=to_world(np.array([r2]),np.array([cen[r2]]))[0]
                symbols.append(dict(kind=kk,x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[r2,0]),4),fz=round(float(T[r2,1]),4)))
            mk=float(np.mean([Bw[r,ci(min(U[r],curb[r])+0.5):ci(max(U[r],curb[r])-0.5)+1].mean() if abs(U[r]-curb[r])>1.2 else 0 for r in rr]))*100
            info['stretches'].append(dict(turn_lane={-1:'left',1:'right'}[side],from_m=round(rr[0]*DA,1),to_m=round(rr[-1]*DA,1),line_from_m=round(r_line[0]*DA,1),width=round(fin,2),stop_bar=bool(z>4),stop_bar_z=round(z,1),arrow_marks_pct=round(mk,2)))
    log.append(info)
# every line ends straight: the last 15 m at each end continue the direction of the 15 m before them (the reference
# curb and the map axis both bend at crossings; real lane lines do not)
def straight_ends(pts,L=15.0):
    P=np.array(pts,float)
    if len(P)<4: return pts
    s_=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);tot=s_[-1]
    if tot<2.5*L: L=tot/2.5
    for end in (1,-1):
        Q=P if end==1 else P[::-1];sq=s_ if end==1 else tot-s_[::-1]
        ref=(sq>=L)&(sq<=2*L)
        if ref.sum()<2: continue
        c=np.polyfit(sq[ref],Q[ref,0],1),np.polyfit(sq[ref],Q[ref,1],1);m=sq<L
        Q[m,0]=np.polyval(c[0],sq[m]);Q[m,1]=np.polyval(c[1],sq[m])
        P=Q if end==1 else Q[::-1]
    return P.round(3).tolist()
for l in paint: l['pts']=straight_ends(l['pts'])
for l in lanes_c: l['pts']=straight_ends(l['pts'])
pm['paint']=paint;pm['symbols']=symbols;pm['lanes']='s9_lanes2';pm['lane_centres']=lanes_c
json.dump(pm,open(WD+'/pave_model.json','w'));json.dump(log,open(WD+'/lanes.json','w'),indent=1)
for l in log:
    print(l['road'],'through lane width',l.get('through_lane_width'),l.get('kind',''))
    for x in l['lines']: print('   ',x)
    for x in l['stretches']: print('   ',x)
img=ph;o=Image.fromarray((img*255).astype(np.uint8));g=ImageDraw.Draw(o);px=lambda q:((q[0]-cx+H)/S,(q[1]-cz+H)/S)
for rg in pm['rings']: g.line([px(q) for q in rg],fill=(0,255,255),width=2)
for l in paint:
    P=np.array(l['pts'])
    if l['kind']=='dash':
        s_=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);on=((s_-l['center']+1.5)%l['period'])<3
        for i in range(len(P)-1):
            if on[i]: g.line([px(P[i]),px(P[i+1])],fill=(255,60,255),width=4)
    else: g.line([px(q) for q in P],fill=(255,60,60),width=3)
for m_ in symbols:
    p=px((m_['x'],m_['z']));g.ellipse([p[0]-6,p[1]-6,p[0]+6,p[1]+6],outline=(255,0,255) if m_['kind']!='stopbar' else (0,255,0),width=3)
o.save(WD+'/lanes.jpg',quality=90)
