# Draw the built pavement, paint and marks over the square's photo (for review; the photo itself is never committed)
import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import json,math,numpy as np
from PIL import Image,ImageDraw
d=json.load(open(ROUTE+'/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
cx,cz=(lon-lon0)*kx,(lat0-lat)*kz;pm=json.load(open(WD+'/pave_model.json'))
img=Image.open(WD+'/m_sat.png').convert('RGB');dr=ImageDraw.Draw(img);P=lambda q:((q[0]-cx+H)/S,(q[1]-cz+H)/S)
for rg in pm['rings']: dr.line([P(q) for q in rg],fill=(0,255,255),width=2)
for l in pm['paint']: dr.line([P(q) for q in l['pts']],fill=(255,60,60) if len(l['pts'])>15 else (255,255,0),width=3)
for m in pm['symbols']:
    p=P((m['x'],m['z']));dr.ellipse([p[0]-7,p[1]-7,p[0]+7,p[1]+7],outline=(255,0,255),width=3);dr.text((p[0]+9,p[1]-6),m['kind'],fill=(255,0,255))
img.save(sys.argv[1] if len(sys.argv)>1 else WD+'/overlay.png')
