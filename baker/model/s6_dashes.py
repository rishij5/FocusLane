import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import json,math,numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy.ndimage import map_coordinates
from common import *
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz
L_=np.asarray(Image.open(WD+'/m_sat.png').convert('L')).astype(float)
def resample(P,ds=0.05):
    s=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);u=np.arange(0,s[-1],ds)
    Q=np.c_[np.interp(u,s,P[:,0]),np.interp(u,s,P[:,1])];T=np.gradient(Q,axis=0);T/=np.linalg.norm(T,axis=1)[:,None];N=np.c_[-T[:,1],T[:,0]];return u,Q,N
if __name__=='__main__':
  desc=json.load(open(WD+'/desc.json'));DS=0.05
  for li,l in enumerate(desc['paint']):
    if l['kind']!='dash': continue
    u,Q,N=resample(np.array(l['pts']),DS);offs=np.arange(-0.7,0.71,0.05)
    img=np.stack([map_coordinates(L_,[((Q+N*o)[:,1]-cz+H)/S,((Q+N*o)[:,0]-cx+H)/S],order=1) for o in offs],0)
    # local contrast: line-shaped bright = pixel minus mean of band 0.4-0.8 m to either side
    pad=np.pad(img,((16,16),(0,0)),mode='edge');side=(np.roll(pad,12,0)+np.roll(pad,-12,0))/2;r=(pad-side)[16:-16]
    r=ndi.uniform_filter1d(r,3,axis=0)
    box=ndi.uniform_filter1d(r,int(3/DS),axis=1)            # 3 m dash matched filter
    best=box.max(0);bl=offs[box.argmax(0)]
    # period+phase search on best response
    sc=[];Lu=u[-1]
    for per in np.arange(11.5,15.01,0.05):
        for ph in np.arange(0,per,0.1):
            c=np.arange(ph,Lu,per);c=c[(c>1.5)&(c<Lu-1.5)]
            if len(c)<2: continue
            # allow each dash to slide +-0.6 m
            v=[best[max(0,int((x-0.6)/DS)):int((x+0.6)/DS)+1].max() for x in c];sc.append((np.mean(v),per,ph))
    m,per,ph=max(sc)
    full=[]
    for c in np.arange(ph,Lu,per):
        if c<0.5 or c>Lu-0.5: continue
        i0,i1=max(0,int((c-0.8)/DS)),min(len(u)-1,int((c+0.8)/DS));j=i0+np.argmax(best[i0:i1+1])
        strong=best[j]>np.percentile(best,90)*0.6
        cc=u[j] if strong else c;o=float(bl[j]) if strong else float(np.median(bl[best>np.percentile(best,90)*0.6]))
        full.append([round(max(0,cc-1.5),2),round(min(Lu,cc+1.5),2),round(o,2),int(strong)])
    l['dashes']=full;l['period']=round(float(per),2)
    print(li,'period',round(per,2),'score',round(m,1),'dashes',[(d_[0],d_[2],d_[3]) for d_ in full])
  json.dump(desc,open(WD+'/desc.json','w'))
