import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
# Big intersections from a short spec instead of from the photo. routes/<id>/junctions.json lists each one:
#   {"name": "...", "lat": .., "lon": .., "approaches": {"N": "L,T,TR", "S": "L,T,T,R", ...}, "crosswalks": "NSEW"}
# An approach is named by the side its traffic comes FROM, and lists its lanes left to right at the stop bar
# (L left, T through, R right, combinations like TR). For each approach this step finds the incoming carriageway and
# where the intersection box starts (the road suddenly widens into the curb returns), then lays out, by standard rules:
# a stop bar, a crosswalk across the leg, lane lines over the last 45 m (solid between lanes going different ways,
# dashed between lanes going the same way), arrows (and ONLY on turn-only lanes), and lane centres for the car.
# The automatic lanes and marks inside the box and on the approach lanes are replaced; the far (outgoing) side of each
# leg keeps them.
import json,math,numpy as np
from PIL import Image,ImageDraw
from scipy.ndimage import map_coordinates
from shapely.geometry import Point,Polygon,LineString
from shapely.ops import unary_union
sys.path.insert(0,os.path.join(HERE,'..','trace'));import fit,roads
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;nodes=d['net']['nodes']
spec_f=os.path.join(ROUTE,'junctions.json')
if not os.path.exists(spec_f): print('junctions: no spec file');sys.exit(0)
SPEC=json.load(open(spec_f))['junctions']
pm=json.load(open(WD+'/pave_model.json'));x0,z0,x1,z1=pm['coverage'][0]
canvas=np.zeros((NPX,NPX),bool)
for rg in pm['rings']:
    m_=Image.new('1',(NPX,NPX),0);ImageDraw.Draw(m_).polygon([((x-cx+H)/S,(z-cz+H)/S) for x,z in rg],fill=1);canvas^=np.asarray(m_)
PAVE=canvas.astype(np.float32)
pav=lambda P:map_coordinates(PAVE,[(np.asarray(P)[...,1]-cz+H)/S,(np.asarray(P)[...,0]-cx+H)/S],order=0,mode='constant')>0.5
keep,J,ways=roads.route_roads(d,nodes,60)
COMPASS={'N':(0,-1),'S':(0,1),'E':(1,0),'W':(-1,0)}          # unit vector from the centre toward that side (z points south)
LW=3.6;STORE=45.0
log=[];n_done=0
def lane_layout(sig):
    return [s.strip().upper() for s in sig.split(',') if s.strip()]
for jn in SPEC:
    C=np.array([(jn['lon']-lon0)*kx,(lat0-jn['lat'])*kz])
    if not (x0<C[0]<x1 and z0<C[1]<z1): continue
    new_paint=[];new_sym=[];new_lanes=[];zones=[];info=dict(name=jn['name'],approaches={})
    box_r=[]
    for side,sig in jn['approaches'].items():
        lanes=lane_layout(sig);u_side=np.array(COMPASS[side],float)
        # the incoming carriageway on this side: a road axis that runs toward the centre from that side
        best=None
        for c in keep:
            A,T,N=fit.axis(c['P'])
            rel=A-C;dist=np.hypot(*rel.T);on_side=(rel@u_side)>8;ok=on_side&(dist<70)&(dist>8)
            if ok.sum()<5: continue
            inbound=-u_side;tdot=float(np.median((T[ok]@inbound)))
            two=c['t'].get('oneway')!='yes'
            if not two and tdot<0.7: continue                # a one-way road going away from the junction
            if two and abs(tdot)<0.7: continue
            lat_off=float(np.median(np.abs(rel[ok]@np.array([-u_side[1],u_side[0]]))))
            sc=lat_off-(5 if not two else 0)
            if best is None or sc<best[0]: best=(sc,c,two,1.0 if tdot>0 else -1.0)
        if best is None: info['approaches'][side]='no road found';continue
        _,c,two,sgn=best;A,T,N=fit.axis(c['P'])
        if sgn<0: A,T,N=A[::-1],-T[::-1],-N[::-1]          # travel toward the centre
        s_=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(A,axis=0).T))])
        dC=np.hypot(*(A-C).T);ic=int(np.argmin(dC))
        # cross-sections walking toward the centre: the carriageway width, and where the box starts (sudden widening)
        tt=np.arange(-14,14.01,0.1);rows=[r for r in range(ic) if s_[ic]-s_[r]<70]
        Wd=[];Ls=[];Rs=[]
        for r in rows:
            Q=A[r]+N[r]*tt[:,None];pv=pav(Q);c0=len(tt)//2
            if two:                                      # our half: from the centre line to the right curb
                k=c0
                while k<len(tt)-1 and pv[k+1]: k+=1
                Ls.append(0.0);Rs.append(tt[k] if pv[c0] else np.nan)
            else:
                ks=np.where(pv)[0]
                if not len(ks): Ls.append(np.nan);Rs.append(np.nan);continue
                k=ks[np.argmin(abs(ks-c0))];a=b=k
                while a>0 and pv[a-1]: a-=1
                while b<len(tt)-1 and pv[b+1]: b+=1
                Ls.append(tt[a]);Rs.append(tt[b])
        Ls=np.array(Ls);Rs=np.array(Rs);Wd=Rs-Ls
        dist_in=np.array([s_[ic]-s_[r] for r in rows])
        far=(dist_in>40)&~np.isnan(Wd);normal=float(np.median(Wd[far])) if far.sum()>3 else float(np.nanmedian(Wd))
        edge=None
        for i_ in range(len(rows)-1,-1,-1):              # from the centre outward: first place the width is back to normal
            if not np.isnan(Wd[i_]) and Wd[i_]<normal+2.5 and dist_in[i_]>6: edge=i_;break
        if edge is None: info['approaches'][side]='no box edge';continue
        r_edge=rows[edge];d_edge=float(dist_in[edge]);box_r.append(d_edge)
        r_stop=r_edge;s_stop=s_[r_edge]-1.5             # stop bar 1.5 m back from the box edge (crosswalk sits on the edge)
        r_stop=int(np.argmin(abs(s_-s_stop)))
        # the approach's lanes at the stop bar: equal widths between the left and right curbs (or centre line)
        Lst,Rst=Ls[edge],Rs[edge];Wst=Rst-Lst;n=len(lanes);lw=Wst/n
        idx=[r for r in range(len(A)) if s_stop-STORE<=s_[r]<=s_stop]
        if len(idx)<5: info['approaches'][side]='too short';continue
        Lc=np.interp([s_[r] for r in idx],[s_[rows[i]] for i in range(len(rows)) if not np.isnan(Ls[i])],[Ls[i] for i in range(len(rows)) if not np.isnan(Ls[i])])
        Rc=np.interp([s_[r] for r in idx],[s_[rows[i]] for i in range(len(rows)) if not np.isnan(Rs[i])],[Rs[i] for i in range(len(rows)) if not np.isnan(Rs[i])])
        # straight approach lanes: hold the stop-bar layout parallel to the right curb (turn lanes widen at the left)
        Rc=np.full(len(idx),float(np.median(Rc[-10:])));Lc=Rc-Wst
        P=lambda u:(A[idx]+N[idx]*np.asarray(u)[:,None]).round(3).tolist() if np.ndim(u) else (A[idx]+N[idx]*u).round(3).tolist()
        for k in range(1,n):
            u=Lc+k*lw;same=lanes[k-1]==lanes[k] or (set(lanes[k-1])&set(lanes[k]) and 'T' in lanes[k-1] and 'T' in lanes[k])
            pts=(A[idx]+N[idx]*u[:,None]).round(3).tolist()
            if same: new_paint.append(dict(kind='dash',color='white',pts=pts,period=12.19,center=1.5))
            else: new_paint.append(dict(kind='solid',color='white',pts=pts))
        Ts=T[r_stop];Ps=A[r_stop]
        bar_c=Ps+N[r_stop]*(Lst+Rst)/2
        new_sym.append(dict(kind='stopbar',x=round(float(bar_c[0]),2),z=round(float(bar_c[1]),2),fx=round(float(Ts[0]),4),fz=round(float(Ts[1]),4),w=round(float(Wst),2)))
        for k,ln in enumerate(lanes):                     # arrows: 6 m and 25 m back from the stop bar; ONLY at 12 m on turn-only lanes
            u=Lst+(k+0.5)*lw
            kinds=['arrow-left'] if ln=='L' else ['arrow-right'] if ln=='R' else ['arrow-through']
            for back,kk in ((6,kinds[0]),(25,kinds[0]))+(((12,'only'),) if ln in ('L','R') else ()):
                r2=int(np.argmin(abs(s_-(s_stop-back))));p=A[r2]+N[r2]*u
                new_sym.append(dict(kind=kk,x=round(float(p[0]),2),z=round(float(p[1]),2),fx=round(float(T[r2,0]),4),fz=round(float(T[r2,1]),4)))
            # lane centre for the car, from the storage start to the box edge
            cl=(A[idx]+N[idx]*(Lc+(k+0.5)*lw)[:,None]).round(3).tolist()
            if 'T' in ln: new_lanes.append(dict(role='through',j=k,pts=cl))
        # crosswalk on this leg: bars 0.6 m wide, 3 m long, every 1.2 m, across the whole road at the box edge
        if side in jn.get('crosswalks','NSEW'):
            q=A[r_edge];nn=N[r_edge];full_w=normal+(Wst if two else 0)
            # the whole leg (both directions): find its curbs at the edge row
            tt2=np.arange(-25,25,0.1);pv2=pav(q+nn*tt2[:,None]);ks=np.where(pv2)[0]
            if len(ks):
                c0=len(tt2)//2;k=ks[np.argmin(abs(ks-c0))]
                # walk across both carriageways (and a median) within 25 m
                a_=ks.min();b_=ks.max();ua,ub=tt2[a_]+0.5,tt2[b_]-0.5
                cwc=q+T[r_edge]*1.8                    # centre of the 3 m band, just inside the edge
                for u in np.arange(ua,ub,1.2):
                    if not pav((cwc+nn*u)[None])[0]: continue
                    p=cwc+nn*u
                    new_sym.append(dict(kind='stopbar',x=round(float(p[0]),2),z=round(float(p[1]),2),fx=round(float(nn[0]),4),fz=round(float(nn[1]),4),w=3.0))
        # zone whose automatic paint is replaced: this approach's lanes over the storage length, plus a margin
        poly=Polygon(np.concatenate([A[idx]+N[idx]*(Lc-0.3)[:,None],(A[idx]+N[idx]*(Rc+0.3)[:,None])[::-1]]))
        zones.append(poly.buffer(0.5))
        info['approaches'][side]=dict(road=c['t'].get('name'),lanes=lanes,width_at_stop=round(float(Wst),2),lane_width=round(float(lw),2),box_edge_m=round(d_edge,1))
    if not box_r: log.append(info);continue
    zone=unary_union(zones+[Point(C).buffer(float(np.median(box_r))+2)])
    def outside(pts): return not any(zone.contains(Point(q)) for q in pts[::3])
    pm['paint']=[l for l in pm['paint'] if outside(l['pts'])]+new_paint
    pm['symbols']=[m for m in pm['symbols'] if not zone.contains(Point(m['x'],m['z']))]+new_sym
    pm['lane_centres']=[l for l in pm.get('lane_centres',[]) if outside(l['pts'])]+new_lanes
    log.append(info);n_done+=1
json.dump(pm,open(WD+'/pave_model.json','w'));json.dump(log,open(WD+'/junctions.json','w'),indent=1)
print('junctions built:',n_done,json.dumps(log))
