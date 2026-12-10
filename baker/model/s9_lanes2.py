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
from strip import strips,paint_response,load_photo,DA,DU,cx,cz
pm=json.load(open(WD+'/pave_model.json'));ph=load_photo(WD+'/m_sat.png')
LW0,LWS=3.65,0.28;STEP=4                       # layout decided every STEP rows (1 m)
LAYOUTS=[(n,b) for n in (1,2,3) for b in (0,-1,1,2)]   # b: 0 none, -1 turn lane on the left, +1 on the right, 2 both
paint=[];symbols=[];log=[]
def wsum(F,half):                              # running mean along rows over +-half rows
    return ndi.uniform_filter1d(F,2*half+1,axis=0,mode='nearest')
for st in strips(pm,[ph]):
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
        for i in range(len(edges)-1):            # wheel paths
            c_=(edges[i]+edges[i+1])/2;s+=0.25*float(Dz[r,ci(c_-0.9)]+Dz[r,ci(c_+0.9)])
            band=Bw[r,ci(edges[i]+0.5):ci(edges[i+1]-0.5)+1].mean() if edges[i+1]-edges[i]>1.2 else 0
            s+=(25*band if i in turn else -25*band)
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
    # ---- lines from the layout, per stretch of constant layout between crossings
    good=~open_;to_world=lambda rr,u:(A[rr]+N[rr]*(Ls[rr]+u)[:,None])
    info=dict(road=st['name'],stretches=[])
    seg=np.concatenate([[0],np.where((np.any(np.diff(lay_r,axis=0)!=0,1))|(np.diff(good.astype(int))!=0))[0]+1,[n]])
    for a_,b_ in zip(seg[:-1],seg[1:]):
        rr=np.arange(a_,b_)
        if not good[rr].all() or len(rr)*DA<6: continue
        lay=tuple(lay_r[a_]);k,b=lay;m=k+(0 if b==0 else 2 if b==2 else 1)
        E=np.array([lines_of(r,lay)[0] for r in rr])           # rows x (m+1)
        turn=lines_of(rr[0],lay)[1];ent=dict(rows=[int(rr[0]),int(rr[-1])],through=int(k),turn={0:'none',-1:'left',1:'right',2:'both'}[int(b)],lane_width=round(float(np.median(W[rr]/m)),2),lines=[])
        for i in range(1,m):
            u=E[:,i];is_bay=(b in (-1,2) and i==1) or (b in (1,2) and i==m-1);bside=-1 if (b in (-1,2) and i==1) else 1
            # one sideways shift for the whole stretch, to the paint
            # follow the paint: best column within +-0.45 m of the layout's line, row by row (the paint map is already
            # summed over +-15 m), kept only where the paint is clear, then smoothed along the road
            offs=np.arange(-0.45,0.451,DU);cand=np.array([PAINT[rr,ci(u+o_)] for o_ in offs])
            bi=np.argmax(cand,0);bv=cand[bi,np.arange(len(rr))];dv=offs[bi];okp=bv>0.4
            if okp.sum()>len(rr)*0.3:
                d_=np.interp(np.arange(len(rr)),np.where(okp)[0],dv[okp]);d_=ndi.uniform_filter1d(ndi.median_filter(d_,41,mode='nearest'),21,mode='nearest')
            else: d_=np.zeros(len(rr))
            sh=float(np.median(d_));best=(sh,float(np.median(bv)));u=u+d_;E[:,i]=u
            if is_bay:
                bw=np.abs(u-(L[rr] if bside<0 else R[rr]));fin=float(np.median(bw[-max(4,int(10/DA)):]))
                full=np.where(bw>=0.85*fin)[0];st0=full[0] if len(full) else 0
                # the solid line starts where the turn lane has nearly its full width (before that: the taper)
                paint.append(dict(kind='solid',color='white',pts=to_world(rr[st0:],u[st0:]).round(3).tolist(),bay=dict(side=int(bside))))
                ent['lines'].append(dict(kind='turn-lane line',shift=round(sh,2),paint=round(best[1],2)));continue
            # dash rhythm: 10 ft dash, period fitted 11-16 m, on this line's raw paint response
            v=np.max([resp[rr,ci(u)+d] for d in (-2,-1,0,1,2)],0);sa=(rr-rr[0])*DA;bp=(0,-1,12.19)
            if len(rr)*DA>20:
                for per in np.arange(11.0,16.01,0.1):
                    for ph_ in np.arange(0,per,0.2):
                        on=((sa-ph_)%per)<3.05;sc=float(v[on].mean()-v[~on].mean())
                        if sc>bp[1]: bp=(ph_,sc,per)
            paint.append(dict(kind='dash',color='white',pts=to_world(rr,u).round(3).tolist(),period=round(float(bp[2]),2),center=round(float(bp[0]+1.525),2)))
            ent['lines'].append(dict(kind='lane line',shift=round(sh,2),paint=round(best[1],2),dash_period=round(float(bp[2]),2)))
        for bs in ([-1] if b==-1 else [1] if b==1 else [-1,1] if b==2 else []):
          if dnext[rr[-1]]<14:
              # stop bar across the turn lane, where the photo shows one; arrows back from it
              e0,e1=(E[:,0],E[:,1]) if bs<0 else (E[:,-2],E[:,-1]);end=rr[-1];bar=None
              for back in range(0,int(8/DA)):
                  r_=end-back;v=float(np.mean(HR[r_,ci(e0[r_-rr[0]]+0.4):ci(e1[r_-rr[0]]-0.4)+1]))
                  if bar is None or v>bar[1]: bar=(r_,v)
              # a bar stands out against the same lane further back by several spreads
              ref=[float(np.mean(HR[q_,ci(e0[q_-rr[0]]+0.4):ci(e1[q_-rr[0]]-0.4)+1])) for q_ in range(max(rr[0],end-int(40/DA)),end-int(10/DA))]
              zbar=float((bar[1]-np.median(ref))/(np.std(ref)+1e-6)) if len(ref)>10 else 0.0;bar=(bar[0],zbar)
              r_=bar[0];mid=(e0[r_-rr[0]]+e1[r_-rr[0]])/2;P=to_world(np.array([r_]),np.array([mid]))[0]
              if bar[1]>4: symbols.append(dict(kind='stopbar',x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[r_,0]),4),fz=round(float(T[r_,1]),4),w=round(float(e1[r_-rr[0]]-e0[r_-rr[0]]),2)))
              kind='arrow-left' if bs<0 else 'arrow-right'
              for kk,back in ((kind,3.5),('only',9.0),(kind,14.5)):
                  r2=r_-int(back/DA)
                  if r2<rr[0]: continue
                  P=to_world(np.array([r2]),np.array([(e0[r2-rr[0]]+e1[r2-rr[0]])/2]))[0]
                  symbols.append(dict(kind=kk,x=round(float(P[0]),2),z=round(float(P[1]),2),fx=round(float(T[r2,0]),4),fz=round(float(T[r2,1]),4)))
              ent['stop_bar']=bool(bar[1]>4);ent['stop_bar_z']=round(bar[1],1)
        bands=[]
        for i in range(m):
            v=[Bw[r,ci(E[r-rr[0],i]+0.5):ci(E[r-rr[0],i+1]-0.5)+1].mean() for r in rr];bands.append(round(float(np.mean(v))*100,2))
        ent['marks_per_lane_pct']=bands
        info['stretches'].append(ent)
    log.append(info)
pm['paint']=paint;pm['symbols']=symbols;pm['lanes']='s9_lanes2'
json.dump(pm,open(WD+'/pave_model.json','w'));json.dump(log,open(WD+'/lanes.json','w'),indent=1)
for l in log:
    print(l['road'])
    for s in l['stretches']: print('  rows',s['rows'],'through',s['through'],'turn',s['turn'],'lane',s['lane_width'],'marks/lane',s['marks_per_lane_pct'],[(x['kind'],x['paint']) for x in s['lines']])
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
