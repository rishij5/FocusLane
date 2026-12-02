# FocusLane

Study sessions as real drives. Each study block is a drive along a real Texas route, rebuilt from open map
and elevation data, with breaks at real gas stations along the way.

This repo holds the **route baker** and the **baked routes** the game streams.

## Add a route

1. Create `routes/<id>/request.json`, for example:

   ```json
   { "name": "S Teel Pkwy, Prosper, TX", "mode": "follow_road", "road": "Teel Parkway",
     "road_regex": "Teel P(arkwa|kw)y", "place": "Prosper, Texas", "roundtrip": true }
   ```

   Modes: `follow_road` (drive the length of a named road in a town), `waypoints`
   (`"waypoints": [[lat, lon], ...]`, routed along real roads), `osm_file` (an OpenStreetMap export in the folder).
2. Commit it. The **Bake route** action downloads the data and commits `route.json` and `terrain.bin`
   (or run it by hand: Actions, Bake route, Run workflow).

Locally: `npm ci && node baker/bake.mjs routes/<id>` (needs internet).

## What a baked route contains

- `route.json`: the drive (points with lanes, speed limits, signals, stop signs), every street within the
  corridor, signals with their approaches, stop/yield signs, crosswalks, street lamps, building footprints,
  parking lots, gas stations, and the terrain index. Coordinates are metres east (x) and south (z) of `origin`.
- `terrain.bin`: USGS 3DEP ground heights. 256 m tiles of 129 x 129 posts (2 m) along the corridor, then a
  32 m grid out to 3 km. Unsigned 16-bit, 0.1 m steps above `terrain.base` (65535 = no data).

## Data and credits

- Map data © OpenStreetMap contributors, ODbL. Shown in the game.
- Elevation: USGS 3D Elevation Program (public domain).
- Routing for waypoint routes uses the OSRM demo server (light use only).

See the plan: Real-World Route Builder.
