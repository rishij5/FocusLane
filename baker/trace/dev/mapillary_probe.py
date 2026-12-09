"""How much Mapillary street-level imagery and map-feature data covers an area (summary only, no images kept).

  MAPILLARY_TOKEN=... python baker/trace/dev/mapillary_probe.py lat lon radius_m
"""
import json, math, os, sys, urllib.parse, urllib.request, collections
lat, lon, r = map(float, sys.argv[1:4]); tok = os.environ['MAPILLARY_TOKEN']
dlat = r / 110540; dlon = r / (111320 * math.cos(math.radians(lat)))
bbox = f'{lon - dlon},{lat - dlat},{lon + dlon},{lat + dlat}'
def get(path, **q):
    q['access_token'] = tok; url = f'https://graph.mapillary.com/{path}?' + urllib.parse.urlencode(q)
    with urllib.request.urlopen(url, timeout=60) as f: return json.loads(f.read())
im = get('images', bbox=bbox, fields='id,captured_at,is_pano,sequence,compass_angle,camera_type,width', limit=2000).get('data', [])
print(f'images in {2*r:.0f} m box: {len(im)}')
if im:
    years = collections.Counter(__import__('datetime').datetime.utcfromtimestamp(i['captured_at'] / 1000).strftime('%Y-%m') for i in im)
    print('captured (year-month: count):', dict(sorted(years.items())))
    print('sequences:', len({i['sequence'] for i in im}), '| panoramas:', sum(1 for i in im if i.get('is_pano')), '| widths:', collections.Counter(i.get('width') for i in im).most_common(4))
for layer in ['map_features']:
    try:
        mf = get(layer, bbox=bbox, fields='id,object_value,first_seen_at,last_seen_at', limit=2000).get('data', [])
        print(f'{layer}: {len(mf)}'); print(collections.Counter(m['object_value'] for m in mf).most_common(40))
    except Exception as e: print(layer, 'error', e)
