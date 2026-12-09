import os,sys;sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)));from common import *
import sys,numpy as np
sys.path.insert(0,os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','trace'));import fit
from skimage import measure
from PIL import Image,ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import gaussian_filter1d
U=np.load(WD+'/sam_mask.npy');v=np.asarray(Image.open(WD+'/m_sat.png').convert('RGB')).astype(float)
disk=lambda r:(lambda y,x:x*x+y*y<=r*r)(*np.ogrid[-r:r+1,-r:r+1])
lum=ndi.gaussian_filter(v.mean(-1),1);mx=v.max(-1);mn=v.min(-1);sat=(mx-mn)/np.maximum(mx,1)
roadlike=U|((lum>150)&(sat<0.22))
labd,nd=ndi.label(lum<70);cars=np.zeros_like(U)
for k,sl in enumerate(ndi.find_objects(labd),1):
    blob=labd[sl]==k;area=blob.sum()*S*S;h,w=blob.shape
    if not(2.5<area<16) or max(h,w)/max(1,min(h,w))>3.5: continue
    big=np.zeros_like(U);big[sl]=blob;ring=ndi.binary_dilation(big,disk(int(1.0/S)))&~big
    fr=roadlike[ring].mean()
    if fr>0.45: cars|=big          # a car: dark, car-sized, with road all around it
zone=ndi.binary_dilation(cars,disk(int(3.0/S)))
U=U|(ndi.binary_closing(U|cars,disk(int(2.5/S)))&zone)   # the photo is a snapshot: a parked car (and the road beside it) is road
print('cars',ndi.label(cars)[1])
_h=ndi.binary_fill_holes(U)&~U;_l,_n=ndi.label(_h)
if _n:
    _sz=ndi.sum(_h,_l,index=np.arange(1,_n+1))*S*S;U=U|np.isin(_l,np.where(_sz<30)[0]+1)   # pin holes and cars only: a median enclosed by road on all sides stays out
U=ndi.binary_opening(U,disk(3))   # the photo is a snapshot: cars parked at the curb are road
np.save(WD+'/sam_final.npy',U)
