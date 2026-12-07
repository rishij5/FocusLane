"""Tuned numbers for the photo road builder (baker/pave). Tuned on Teel Pkwy, Prosper (Esri z20)."""
PX = 0.15            # m per pixel the photo is sampled at for the road model
SQUARE = 150.0       # m, side of one MobileSAM square
STEP = 120.0         # m between square centres (30 m overlap)
GRID = 0.25          # m per cell of the stitched road raster
PROMPT_EVERY = 12.0  # m between prompt points along a mapped road
PROMPTS_PER_CALL = 3
CORRIDOR_PAD = 2.5   # m beyond the traced half width that a road may reach
JUNCTION_R = 22.0    # m around junctions where corners and median gaps may be road
SPILL_MAX = 0.15     # a prompt whose mask has more than this outside the corridor is thrown away
DIRT_SAT = 0.24      # a mask this saturated (brown) is dirt, not pavement
CAR_DARK = 70        # luminance below this: car (with size and surroundings checks)
EDGE_PEN, EDGE_TOL = 40.0, 0.25   # line/arc fit of road edges
# quality gate per square
QA_SPILL = 0.20      # share of road pixels far from any mapped road
QA_MISS = 0.35       # share of mapped centre line not covered by road
QA_REGULAR = 0.8     # share of cross-sections where the road is there and about as wide as it should be
ROAD_CLASSES = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street',
                'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link'}
# paint: only roads that carry lane lines (residential streets usually have none)
PAINTED = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link'}
DASH_PERIOD = (11.4, 13.0)
PAINT_CHECK = 1.6    # a dashed line's dashes must be this much brighter than its gaps, measured on the photo
