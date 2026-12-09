# Shared settings for the road-model builder: which square we are modelling and where its files live.
# WORK holds box.json ({"name","lat","lon"} of the square's centre) and every intermediate file for that square.
import os,json,sys
HERE=os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0,os.path.join(HERE,'..','trace'))
WD=os.environ.get('WORK','work')
ROUTE=os.environ.get('ROUTE',os.path.join(HERE,'..','..','routes','prosper-teel'))
CACHE=os.environ.get('TILES',os.path.join(HERE,'..','..','.cache','esri'))
SAM=os.environ.get('MOBILE_SAM','MobileSAM')
_b=json.load(open(os.path.join(WD,'box.json')));name,lat,lon=_b['name'],_b['lat'],_b['lon']
H=float(_b.get('H',75));S=0.15;NPX=int(round(2*H/S))   # half-size of the region (m), pixel size (m), pixels across
