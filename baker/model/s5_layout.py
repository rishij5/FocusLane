import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# From the road description to finished geometry: pavement (curbs, medians with rounded noses, corner curb returns)
# and markings, for the test stretch. Writes /tmp/pave_model.json (route coordinates) and an overlay on the photo.
import pickle,json,math,numpy as np
from PIL import Image,ImageDraw
from scipy.ndimage import uniform_filter1d,gaussian_filter1d,map_coordinates
from scipy import ndimage as ndi
from shapely.geometry import Polygon,LineString,Point,MultiPolygon,box
from shapely.ops import unary_union,nearest_points
from common import *
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz
U=np.load(WD+'/sam_final.npy');v=np.asarray(Image.open(WD+'/m_sat.png').convert('RGB')).astype(float);lum=v.mean(-1);th=lum-ndi.grey_opening(lum,size=(5,5))
mask_at=lambda P:map_coordinates(U.astype(float),[(np.asarray(P)[:,1]-cz+H)/S,(np.asarray(P)[:,0]-cx+H)/S],order=0,cval=0)>0.5
BOX=box(cx-H,cz-H,cx+H,cz+H)
_gy,_gx=np.gradient(ndi.gaussian_filter(lum,1.2));GM=np.hypot(_gx,_gy)
def edge_score(geom,region):
    # mean brightness step under the outline inside region: high when the drawn curb sits on the real curb
    b=geom.boundary.intersection(region)
    if b.is_empty: return 0.0
    pts=[];
    for g in (b.geoms if hasattr(b,'geoms') else [b]):
        L=g.length;pts+= [g.interpolate(t).coords[0] for t in np.arange(0,L,0.2)]
    if len(pts)<5: return 0.0
    P=np.array(pts);return float(map_coordinates(GM,[(P[:,1]-cz+H)/S,(P[:,0]-cx+H)/S],order=1).mean())
roads=pickle.load(open(WD+'/model.pkl','rb'))
LW=3.6
def curbs(rd):
    # the far curb is its own fitted line/arc (straight where the real curb is straight); widths are read off it
    oth=rd['Rf'] if rd['useL'] else rd['Lf']
    W=np.einsum('ij,ij->i',oth-rd['ref'],rd['N'])
    return rd['ref'],oth,W
teel=[r for r in roads if r['oneway']];side=[r for r in roads if not r['oneway']]
# --- Teel: outer curbs and median curbs
info=[]
for k,r in enumerate(teel):
    ref,oth,W=curbs(r);o=teel[1-k]['ref']
    dref=np.mean(np.min(np.hypot(*(ref[:,None]-o[None]).transpose(2,0,1)),1));doth=np.mean(np.min(np.hypot(*(oth[:,None]-o[None]).transpose(2,0,1)),1))
    med,out=(ref,oth) if dref<doth else (oth,ref)
    info.append(dict(r=r,med=med,out=out,W=W,ref=ref))
A,B=info
oa,ob=A['out'],B['out']
if np.dot(oa[-1]-oa[0],ob[-1]-ob[0])<0: ob=ob[::-1]
corridor=Polygon(np.concatenate([oa,ob[::-1]])).buffer(0)
# --- medians: between the two median curbs, ending in half-circle noses where the photo shows the crossing
ma,mb=A['med'],B['med']
pair=np.array([mb[np.argmin(np.hypot(*(mb-p).T))] for p in ma]);cen=(ma+pair)/2;wid=np.hypot(*(ma-pair).T)
gap=mask_at(cen)|(wid<1.0)
gap=ndi.binary_closing(gap,iterations=3)|gap
_vv=v.astype(float);GREEN=ndi.gaussian_filter(_vv[...,1]-(_vv[...,0]+_vv[...,2])/2-0.25*_vv.mean(-1),2.0)   # grass: green and darker than concrete
green_at=lambda P:map_coordinates(GREEN,[(np.asarray(P)[:,1]-cz+H)/S,(np.asarray(P)[:,0]-cx+H)/S],order=1)
medians=[];lab,nl=ndi.label(~gap)
for k in range(1,nl+1):
    idx=np.where(lab==k)[0]
    if len(idx)<6: continue
    i0,i1=idx[0],idx[-1];caps=[]
    # pull back each end that meets the crossing by half the median width, then cap it with a half circle
    def best_cap(s_nom,sgn):
        # slide the nose up to 2 m either way; keep the spot where its rounded end sits on the photo's curb
        sc=[]
        for ds in range(-2,3):
            s_=int(np.clip(s_nom+ds,1,len(ma)-2));cap=Point(cen[s_]).buffer(wid[s_]/2,resolution=24)
            a_,b_=(s_,s_+8) if sgn>0 else (s_-8,s_)
            body=Polygon(np.concatenate([ma[max(0,a_):b_+1],pair[max(0,a_):b_+1][::-1]])).buffer(0)
            sc.append((edge_score(unary_union([cap,body]),Point(cen[s_]).buffer(wid[s_]/2+1.0)),s_))
        return max(sc)[1]
    # where the median really ends: along its middle line, grass (darker, greener) gives way to concrete; read that off
    # the photo (the road outline can bleed a few metres into a median's tip), then centre the round nose behind it
    def tip(i_end,sgn):
        rows=np.arange(int(np.clip(i_end-sgn*12,0,len(ma)-1)),int(np.clip(i_end+sgn*25,0,len(ma)-1)),sgn)
        if len(rows)<6: return i_end
        g_=gaussian_filter1d(green_at(cen[rows]),1.5);inner=np.median(green_at(cen[idx[len(idx)//4:3*len(idx)//4]]));outer=np.median(green_at(cen[np.where(gap)[0]])) if gap.any() else g_.min()
        th_=(inner+outer)/2;hit=np.where(g_>th_)[0]
        return int(rows[hit[0]]) if len(hit) else i_end
    if i0>0: t0=tip(i0,1);s0=best_cap(t0+int(round(wid[t0]/2)),1);caps.append(s0)
    else: s0=i0
    if i1<len(ma)-1: t1=tip(i1,-1);s1=best_cap(t1-int(round(wid[t1]/2)),-1);caps.append(s1)
    else: s1=i1
    if s1-s0<2: continue
    strip=Polygon(np.concatenate([ma[s0:s1+1],pair[s0:s1+1][::-1]])).buffer(0)
    parts=[strip]+[Point(cen[s]).buffer(wid[s]/2,resolution=24) for s in caps]
    medians.append(unary_union(parts))
    print('median rows',i0,i1,'noses at',caps,'width at ends',[round(float(wid[s]),1) for s in caps])
MED=unary_union(medians)
# --- side street: its two curbs, run on into Teel
sides=[]
for r in side:
    ref,oth,W=curbs(r);n=len(ref);T=np.gradient(ref,axis=0);T/=np.hypot(*T.T)[:,None]
    jend=0 if r['dj'][0]<r['dj'][-1] else n-1;dirn=-T[0] if jend==0 else T[-1]
    ext=lambda C:(np.concatenate([[C[0]+dirn*25],C]) if jend==0 else np.concatenate([C,[C[-1]+dirn*25]]))
    sides.append(dict(a=ext(ref),b=ext(oth),jend=jend))
SIDE=unary_union([Polygon(np.concatenate([s['a'],s['b'][::-1]])).buffer(0) for s in sides])
pav=unary_union([corridor,SIDE]).difference(MED)
# --- corner curb returns: round each corner where the side street's curbs meet Teel's outer curb, radius from the photo
corners=[]
for s in sides:
    for C in (s['a'],s['b']):
        ls=LineString(C)
        for o in (oa,ob):
            x=ls.intersection(LineString(o))
            if not x.is_empty: corners.append(x if x.geom_type=='Point' else list(x.geoms)[0])
def iou(geom,region):
    minx,minz,maxx,maxz=region.bounds;gx=np.arange(minx,maxx,0.3);gz=np.arange(minz,maxz,0.3);X,Z=np.meshgrid(gx,gz);P=np.stack([X.ravel(),Z.ravel()],1)
    from shapely import contains_xy
    inr=contains_xy(region,P[:,0],P[:,1]);ing=contains_xy(geom,P[:,0],P[:,1]);m=mask_at(P)
    return ((ing&m)[inr]).sum()/max(1,((ing|m)[inr]).sum())
CORNERS=[]
for cpt in corners:
    best=None
    region=cpt.buffer(16)
    for rr in [5,6,7,8,9,10,12,14]:   # arterial curb returns: 5 m and up
        disc=cpt.buffer(rr*2.2);fil=pav.buffer(rr,resolution=24).buffer(-rr,resolution=24).intersection(disc)
        cand=unary_union([pav,fil]).difference(MED);sc=iou(cand,cpt.buffer(12))
        if best is None or sc>best[0]: best=(sc,rr,cand)
    import os
    if os.environ.get('CR'):
        rr=float(os.environ['CR'].split(',')[len(CORNERS)]);disc=cpt.buffer(rr*2.2);fil=pav.buffer(rr,resolution=24).buffer(-rr,resolution=24).intersection(disc)
        best=(0,rr,unary_union([pav,fil]).difference(MED))
    pav=best[2];CORNERS.append([round(cpt.x,2),round(cpt.y,2),best[1]]);print('corner',[round(cpt.x,1),round(cpt.y,1)],'curb return radius',best[1],'m, match',round(best[0],3))
pav=pav.intersection(BOX)
# --- markings, from the description
paint=[];symbols=[]
def phase(P,period=12.2):
    vals=map_coordinates(th,[(P[:,1]-cz+H)/S,(P[:,0]-cx+H)/S],order=1);s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))])
    z=(vals*np.exp(-2j*np.pi*s/period)).sum();return float((-np.angle(z))/(2*np.pi)*period%period)
thb=ndi.gaussian_filter(th,0.7)
def paint_at(P): return map_coordinates(thb,[(P[:,1]-cz+H)/S,(P[:,0]-cx+H)/S],order=1)
_deg={}
for _w in [w for w in d['net']['ways'] if w['t'].get('highway') in('tertiary','residential','secondary','primary','unclassified')]:
    for _k,_nd in enumerate(_w['nds']): _deg[_nd]=_deg.get(_nd,0)+(1 if _k in(0,len(_w['nds'])-1) else 2)
JALL=np.array([d['net']['nodes'][k][:2] for k,g in _deg.items() if g>=3 and k in d['net']['nodes']])
report=[]
for it in info:
    r=it['r'];ref=it['ref'];N=r['N'];W=it['W'];n=len(ref)
    lanes=np.zeros(n,int)
    for s_ in r['secs']: lanes[s_['s0']:s_['s1']]=s_['lanes']
    farj=r['dj']>45
    wthru=float(np.percentile(r['Wf'][~(r['dj']<22)],30));thru=max(1,int(round(wthru/LW)))   # through lanes: the road's usual narrow width (turn bays and crossings only ever widen it)
    jz=r['dj']<22
    offs=np.arange(0.3,12,0.05)
    def measure(rows,guess,win=0.9):
        """offset from the reference curb where painted line shows best, near the guess"""
        G=np.array([paint_at(ref[q]+N[q]*offs[:,None]) for q in rows]);prof=np.percentile(G,85,axis=0)   # dashes cover a quarter of the length
        m=np.abs(offs-guess)<win
        if not m.any(): return guess,0
        k=np.where(m)[0][np.argmax(prof[m])];base=np.median(prof)
        return (float(offs[k]),float(prof[k]/max(1e-3,base)))
    thru_rows=np.where(~jz&(lanes==thru))[0]
    for k_ in range(1,thru):
        g=wthru*k_/thru;o,contrast=measure(thru_rows,g)
        use=o if contrast>1.8 else g
        report.append(f"{r['name'][:10]} lane line {k_}: rule {g:.2f} m, photo {o:.2f} m (contrast {contrast:.1f}) -> {use:.2f}")
        idx=np.where(~jz)[0]
        for run in np.split(idx,np.where(np.diff(idx)>1)[0]+1):
            if len(run)<6: continue
            P=ref[run]+N[run]*use;paint.append(dict(kind='dash',color='white',period=12.2,center=round(phase(P),2),pts=P.round(2).tolist()))
    # turn bays, shape first: where the road widens by most of a lane and the widening runs into a crossing, it is a turn
    # lane even when its paint is worn or blurred; paint that can be read places the line, the rest follows the rule
    dJ=np.min(np.hypot(*(ref[:,None]-JALL[None]).transpose(2,0,1)),1)
    bay=(r['Wf']>wthru+2.4)&~jz;idx=np.where(bay)[0]
    Tr=np.gradient(ref,axis=0);Tr/=np.hypot(*Tr.T)[:,None];sideN=1 if np.mean(np.einsum('ij,ij->i',N,np.stack([-Tr[:,1],Tr[:,0]],1)))>0 else -1
    oth_=it['ref']+N*it['W'][:,None]
    for run in np.split(idx,np.where(np.diff(idx)>1)[0]+1):
        if len(run)<12: continue
        # which end meets the crossing: the end nearer a junction; it must be close (a bay leads into a crossing)
        # a one-way carriageway's rows run in its direction of travel: a turn bay leads into the crossing ahead (its last row)
        e=run[-1];step=-1
        if dJ[e]>45:
            report.append(f"{r['name'][:10]} widening at rows {run[0]}-{run[-1]}: does not lead into a crossing ({dJ[e]:.0f} m away), no turn lane");continue
        # which curb stepped out: compare each with where it runs just outside the widening
        q0=np.clip(np.r_[run[0]-12:run[0]-2,run[-1]+3:run[-1]+13],0,n-1);q0=q0[(r['Wf'][q0]<wthru+1.0)]
        def drift(C):
            if len(q0)<3: return 0.0
            c_=np.polyfit(q0,np.einsum('ij,ij->i',C[q0]-ref[q0],N[q0]),1);return float(np.abs(np.einsum('ij,ij->i',C[run]-ref[run],N[run])-np.polyval(c_,run)).mean())
        ref_moved=drift(ref)>drift(oth_)
        Wr=float(it['W'][run].mean());bayw=float(np.clip(Wr-wthru,2.7,3.9))      # a turn lane is 2.7-3.9 m wide
        guess=bayw if ref_moved else Wr-bayw
        o,contrast=measure(run,guess,win=0.5);use=o if contrast>1.6 else guess
        P=ref[run]+N[run]*use;bright=float(paint_at(P).mean()/max(0.1,np.median(thb)))
        f=(ref[min(n-1,e+1)]-ref[max(0,e-1)]);f=f/np.hypot(*f)*(1 if step==-1 else -1)
        bayN=-1 if ref_moved else 1         # the bay lies on this side of the line (along N)
        right=np.dot(N[e]*bayN,[-f[1],f[0]])>0
        turn='arrow-right' if right else 'arrow-left'
        report.append(f"{r['name'][:10]} turn lane rows {run[0]}-{run[-1]} ({'right' if right else 'left'} turn, {'paint seen' if bright>=2 else 'paint faint: placed by shape'}, brightness {bright:.1f}), line {use:.2f} m from the {'far' if ref_moved else 'reference'} curb side")
        paint.append(dict(kind='solid',color='white',pts=P.round(2).tolist(),bay=dict(side=int(bayN*sideN),turn=turn,width=round(bayw,2),stopEnd=('end' if step==-1 else 'start'))))
        bw=bayw;mid=lambda i:ref[i]+N[i]*(use+bayN*bw/2)
        put=lambda kind,i,**kw:symbols.append(dict(kind=kind,x=round(float(mid(i)[0]),2),z=round(float(mid(i)[1]),2),fx=round(float(f[0]),4),fz=round(float(f[1]),4),**kw))
        put('stopbar',e,w=round(bw,2));put(turn,int(np.clip(e+step*3,0,n-1)));put('only',int(np.clip(e+step*8,0,n-1)));put(turn,int(np.clip(e+step*14,0,n-1)))
# lane lines never run inside a turn bay: drop dash stretches within the bay beside each bay line
bays=[LineString(l['pts']).buffer(min(2.9,l['bay']['width']-0.3),cap_style=2) for l in paint if l['kind']=='solid' and 'bay' in l]
if bays:
    BZ=unary_union(bays);keep=[]
    from shapely import contains_xy
    for l in paint:
        if l['kind']!='dash': keep.append(l);continue
        Pp=np.array(l['pts']);inb=contains_xy(BZ,Pp[:,0],Pp[:,1])
        for seg in np.split(np.arange(len(Pp)),np.where(np.diff(inb.astype(int))!=0)[0]+1):
            if not inb[seg[0]] and len(seg)>=6: keep.append(dict(l,pts=Pp[seg].tolist()))
        if inb.any(): report.append(f"dropped {int(inb.sum())} m of lane line inside a turn bay")
    paint=keep
for l in report: print(' ',l)
print('paint lines',len(paint),'symbols',[s['kind'] for s in symbols])
# --- the description itself (numbers the review page shows and lets you change)
desc=dict(version=1,origin=[lat0,lon0],box=[cx-H,cz-H,cx+H,cz+H],roads=[],medians=[],sides=[],corners=[])
for k,it in enumerate(info):
    r=it['r'];n=len(it['ref']);medside='ref' if it['med'] is it['ref'] else 'other'
    lanes_=np.zeros(n,int)
    for s_ in r['secs']: lanes_[s_['s0']:s_['s1']]=s_['lanes']
    desc['roads'].append(dict(id=k,name=r['name'],oneway=True,ref=it['ref'].round(2).tolist(),oth=np.asarray(r['Rf'] if r['useL'] else r['Lf']).round(2).tolist(),N=np.asarray(r['N']).round(4).tolist(),
        sections=[dict(s0=int(s_['s0']),s1=int(s_['s1']),width=round(float(s_['width']),2),w0=round(float(s_['width']),2),lanes=int(s_['lanes'])) for s_ in r['secs']],
        medSide=medside,jz=[int(q) for q in np.where(r['dj']<22)[0]]))
desc['corners']=[dict(x=c[0],z=c[1],r=c[2]) for c in CORNERS];desc['paint']=paint;desc['symbols']=symbols
desc['medians']=[dict(a=0,b=1,pair=[int(np.argmin(np.hypot(*(mb-p).T))) for p in ma],noses=[])]
for k in range(1,nl+1):
    idx=np.where(lab==k)[0]
    if len(idx)<6: continue
    if idx[0]>0: desc['medians'][0]['noses'].append(dict(row=int(idx[0]),dir=1))
    if idx[-1]<len(ma)-1: desc['medians'][0]['noses'].append(dict(row=int(idx[-1]),dir=-1))
desc['medians'][0]['segments']=[[int(np.where(lab==k)[0][0]),int(np.where(lab==k)[0][-1])] for k in range(1,nl+1) if (lab==k).sum()>=6]
for s in sides: desc['sides'].append(dict(a=np.asarray(s['a']).round(2).tolist(),b=np.asarray(s['b']).round(2).tolist()))
json.dump(desc,open(WD+'/desc.json','w'))
# --- export + overlay
rings=[]
geoms=[pav] if pav.geom_type=='Polygon' else list(pav.geoms)
for g in geoms:
    rings.append(np.array(g.exterior.coords).round(2).tolist())
    for h in g.interiors: rings.append(np.array(h.coords).round(2).tolist())
json.dump(dict(coverage=[[cx-H,cz-H,cx+H,cz+H]],rings=rings,paint=paint,symbols=symbols,source='road model (test stretch)'),open(WD+'/pave_model.json','w'))
img=Image.open(WD+'/m_sat.png').convert('RGB');dr=ImageDraw.Draw(img);P=lambda q:((q[0]-cx+H)/S,(q[1]-cz+H)/S)
for rg in rings: dr.line([P(q) for q in rg],fill=(0,255,255),width=3)
for l in paint:
    pts=np.array(l['pts'])
    if l['kind']=='solid': dr.line([P(q) for q in pts],fill=(255,60,60),width=3)
    else:
        s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(pts,axis=0).T))])
        for i in range(len(pts)-1):
            if ((s[i]-l['center']+1.5)%l['period'])<3: dr.line([P(pts[i]),P(pts[i+1])],fill=(255,255,0),width=3)
for m in symbols:
    p=P((m['x'],m['z']));dr.ellipse([p[0]-7,p[1]-7,p[0]+7,p[1]+7],outline=(255,0,255),width=3)
img.resize((900,900)).save(WD+'/model_full.jpg',quality=88)
