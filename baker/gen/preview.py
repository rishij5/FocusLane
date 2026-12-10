# python3 preview.py gen.json out.jpg : the generated design drawn over the photo (local check only, never committed)
import sys,json,math,numpy as np
sys.path.insert(0,'/home/claude/focuslane/baker/trace')
from run import Tiles
from PIL import Image,ImageDraw
pm=json.load(open(sys.argv[1]));out=sys.argv[2];S=float(sys.argv[3]) if len(sys.argv)>3 else 0.15
d=json.load(open('/home/claude/focuslane/routes/prosper-teel/route.json'));lat0,lon0=d['origin'];kx=111320*math.cos(math.radians(lat0));kz=110540
C=np.array(pm['coverage']);x0,z0,x1,z1=C[:,0].min(),C[:,1].min(),C[:,2].max(),C[:,3].max()
gx=np.arange(x0,x1,S);gz=np.arange(z0,z1,S);GX,GZ=np.meshgrid(gx,gz)
T=Tiles(20,'/tmp/esri');v,ins=T.sample(lat0-GZ/kz,lon0+GX/kx)
im=Image.fromarray(np.clip(v,0,255).astype(np.uint8));g=ImageDraw.Draw(im);px=lambda q:((q[0]-x0)/S,(q[1]-z0)/S)
for rg in pm['rings']: g.line([px(q) for q in rg+[rg[0]]],fill=(0,255,255),width=2)
for rg in pm['debug']['medians']: g.line([px(q) for q in rg+[rg[0]]],fill=(0,255,0),width=2)
for l in pm['paint']:
    P=np.array(l['pts'])
    if l['kind']=='dash':
        s_=np.concatenate([[0],np.cumsum(np.hypot(*np.diff(P,axis=0).T))]);on=((s_-l['center']+1.5)%l['period'])<3
        for i in range(len(P)-1):
            if on[i]: g.line([px(P[i]),px(P[i+1])],fill=(255,255,255),width=3)
    else: g.line([px(q) for q in P],fill=(255,220,0) if l.get('color')=='yellow' else (255,60,60),width=3)
for l in pm.get('lane_centres',[]):
    g.line([px(q) for q in l['pts']],fill=(0,120,255),width=1)
    a,b=np.array(l['pts'][len(l['pts'])//2]),np.array(l['pts'][len(l['pts'])//2+3]);t=(b-a)/np.linalg.norm(b-a);n=np.array([-t[1],t[0]])
    g.polygon([px(a+t*2),px(a-t*1+n*0.8),px(a-t*1-n*0.8)],fill=(0,120,255))
for m in pm['symbols']:
    f=np.array([m['fx'],m['fz']]);n=np.array([-f[1],f[0]]);c=np.array([m['x'],m['z']])
    if m['kind']=='stopbar':
        h=m.get('w',3.4)/2;g.polygon([px(c+n*h-f*0.22),px(c+n*h+f*0.22),px(c-n*h+f*0.22),px(c-n*h-f*0.22)],fill=(255,255,255))
    else:
        col={'arrow-left':(255,0,255),'arrow-right':(255,140,0),'only':(255,255,255)}.get(m['kind'],(255,0,0))
        g.line([px(c-f*1.5),px(c+f*1.5)],fill=col,width=3);g.ellipse([px(c+f*1.5-0.5),px(c+f*1.5+0.5)],outline=col,width=2)
im.save(out,quality=88);print(im.size)
