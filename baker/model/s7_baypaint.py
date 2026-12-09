import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import json,numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'s6_dashes.py')).read().split('if __name__')[0])
desc=json.load(open(WD+'/desc.json'));DS=0.05
def strip(P,half):
    u,Q,N=resample(P,DS);offs=np.arange(-half,half+0.001,DS)
    img=np.stack([map_coordinates(L_,[((Q+N*o)[:,1]-cz+H)/S,((Q+N*o)[:,0]-cx+H)/S],order=1) for o in offs],0)
    pad=np.pad(img,((16,16),(0,0)),mode='edge');side=(np.roll(pad,10,0)+np.roll(pad,-10,0))/2
    return u,Q,N,offs,ndi.uniform_filter1d((pad-side)[16:-16],3,axis=0)
# ---- each turn bay: the solid line's true extent and sideways position, the stop bar, and the marks in the bay
inside=lambda p:(abs(p[0]-cx)<H-1) and (abs(p[1]-cz)<H-1)
for l in [x for x in desc['paint'] if x['kind']=='solid' and 'bay' in x]:
    B=l['bay'];P=np.array(l['pts']);L0=float(np.hypot(*np.diff(P,axis=0).T).sum())
    t=(P[-1]-P[0])/np.linalg.norm(P[-1]-P[0]);EXT=14;P=np.vstack([P[0]-t*EXT,P,P[-1]+t*EXT])
    u,Q,N,offs,r=strip(P,4);c=len(offs)//2;ok=np.array([inside(q) for q in Q])
    band=r[c-10:c+11];bv=ndi.uniform_filter1d(band.max(0),20);bv[~ok]=np.percentile(bv[ok],20) if ok.any() else 0
    thr=(np.percentile(bv,20)+np.percentile(bv,80))/2;lab,n=ndi.label(bv>thr)
    seen=n>0 and max((lab==k).sum() for k in range(1,n+1))*DS>=8
    if seen:
        k=max(range(1,n+1),key=lambda k:(lab==k).sum());ix=np.where(lab==k)[0]
        lat0_=offs[c-10:c+11][band.argmax(0)];_c=np.polyfit(u[ix],lat0_[ix],1);lat=np.polyval(_c,u)
        if np.abs(lat[ix]).max()>0.5: lat=np.zeros_like(u)
    else:                                       # paint too faint: keep the line the shape gave
        ix=np.where((u>=EXT)&(u<=EXT+L0))[0];lat=np.zeros_like(u)
    pts=[(Q[i]+N[i]*lat[i]).round(2).tolist() for i in range(ix[0],ix[-1]+1,20)]+[(Q[ix[-1]]+N[ix[-1]]*lat[ix[-1]]).round(2).tolist()]
    print(f"bay line was {L0:.1f} m, now {u[ix[-1]]-u[ix[0]]:.1f} m ({'from the paint' if seen else 'paint not readable: kept from the shape'})")
    l['pts']=pts
    e=ix[-1] if B['stopEnd']=='end' else ix[0];dirn=1 if B['stopEnd']=='end' else -1;tt=t*dirn
    sd=B['side'];bw=B['width'];half=bw/2
    sb=Q[e]+N[e]*(lat[e]+sd*half)
    # marks: blobs in the bay, in the last 20 m before the stop bar, nearest first: arrow, ONLY, arrow
    lo,hi=(c+int(0.6/DS),c+int(max(1.2,bw-0.6)/DS)) if sd>0 else (c-int(max(1.2,bw-0.6)/DS),c-int(0.6/DS))
    lane=r[max(0,lo):max(1,hi)];prof=ndi.uniform_filter1d(np.clip(lane,0,None).sum(0),30)
    lab2,n2=ndi.label(prof>np.percentile(prof,70));bl=[]
    for k in range(1,n2+1):
        j=np.where(lab2==k)[0];m=(j[0]+j[-1])//2
        if 1.5<=(j[-1]-j[0])*DS<=4 and 0<(u[e]-u[m])*dirn<20 and ok[m]: bl.append(m)
    bl=sorted(bl,key=lambda m:abs(u[e]-u[m]))[:3]
    # marks not readable in the photo: arrow, ONLY, arrow at the standard spacing behind the stop bar, around the ones seen
    for d_ in (3,8,14):
        if len(bl)>=3: break
        q_=int(np.clip(e-dirn*int(d_/DS),0,len(u)-1))
        if all(abs(u[q_]-u[m])>3 for m in bl): bl.append(q_)
    bl=sorted(bl,key=lambda m:abs(u[e]-u[m]))
    kinds=[B['turn'],'only',B['turn']]
    near=lambda s_:min(np.hypot(*(Q-[s_['x'],s_['z']]).T))<bw+4
    desc['symbols']=[s_ for s_ in desc['symbols'] if not (s_['kind'] in('stopbar','only') or s_['kind'].startswith('arrow')) or not near(s_)]
    w=bw
    desc['symbols'].append(dict(kind='stopbar',x=round(float(sb[0]),2),z=round(float(sb[1]),2),fx=round(float(tt[0]),4),fz=round(float(tt[1]),4),w=round(w,2)))
    for m,kd in zip(bl,kinds):
        p=Q[m]+N[m]*(lat[m]+sd*half);desc['symbols'].append(dict(kind=kd,x=round(float(p[0]),2),z=round(float(p[1]),2),fx=round(float(tt[0]),4),fz=round(float(tt[1]),4)))
    print('  marks',[kd for kd in kinds[:len(bl)]],'at',[round(float(abs(u[e]-u[m])),1) for m in bl],'m before the stop bar')
# ---- dash lengths: measure each dash that was seen in the photo
for l in desc['paint']:
    if l['kind']!='dash' or 'dashes' not in l: continue
    u,Q,N,offs,r=strip(np.array(l['pts']),1.2);c=len(offs)//2;Ls=[]
    for dd in l['dashes']:
        if not dd[3]: continue
        row=c+int(round(dd[2]/DS));m=int((dd[0]+dd[1])/2/DS);a,b=max(0,m-80),min(len(u),m+80)
        seg_=r[max(0,row-2):row+3,a:b]
        if seg_.size==0: continue
        pr=ndi.uniform_filter1d(seg_.max(0),5);bg=np.percentile(pr,15);pk=pr.max();on=np.where(pr>bg+0.5*(pk-bg))[0]
        if len(on)<10: continue
        lab3,_=ndi.label(pr>bg+0.5*(pk-bg));seg=np.where(lab3==lab3[np.argmax(pr)])[0];s0,s1=u[a+seg[0]],u[a+seg[-1]]
        if 1.5<s1-s0<4.5: dd[0],dd[1]=round(float(s0),2),round(float(s1),2);Ls.append(s1-s0)
    med=float(np.median(Ls)) if Ls else 3.0
    for dd in l['dashes']:
        if not dd[3]: m=(dd[0]+dd[1])/2;dd[0],dd[1]=round(m-med/2,2),round(m+med/2,2)
    print('dash lengths m',[round(x,1) for x in Ls])
json.dump(desc,open(WD+'/desc.json','w'))
