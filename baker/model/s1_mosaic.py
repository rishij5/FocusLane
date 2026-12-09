import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import sys,json,math,io,contextlib,pickle,numpy as np
sys.path.insert(0,os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','trace'))
import run2,fit
from run import Tiles
from PIL import Image
from common import *
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
with contextlib.redirect_stdout(io.StringIO()): run2.main([ROUTE,'--cache',CACHE,'--near','300','--only','none','--out',WD+'/none.json'])
clf=run2._CLF[ROUTE];pickle.dump(clf,open(WD+'/clf.pkl','wb'))
T=Tiles(20,CACHE);cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;m=int(2*H/S)
g=np.arange(m)*S-H;gx,gz=np.meshgrid(cx+g,cz+g)
v,ins=T.sample(lat0-gz/kz,lon0+gx/kx);np.save(WD+'/m_rgb.npy',v)
P=clf.predict(fit.features(v));np.save(WD+'/m_P.npy',P)
Image.fromarray(np.clip(v,0,255).astype(np.uint8)).save(WD+'/m_sat.png')
Image.fromarray((P*255).astype(np.uint8)).save(WD+'/m_P.png');print(m,P.mean())
