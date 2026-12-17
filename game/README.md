# Hill Country Run (the game)

The realtime driving page. `node build.mjs` bundles `src/` into `dist/index.html` and bakes each route in
`../routes/` into `dist/routes/<id>.js` (route.json, terrain, and pave.json if present).

    npm install
    FOCUSLANE=/path/to/routes node build.mjs      # default ../routes is /home/claude/focuslane/routes

The designed road surface for a route comes from the road generator:

    cd ../baker/gen && npm install
    python3 route_design.py ../../routes/prosper-teel design.json SURVEY_DIR...   # or use routes/prosper-teel/design.json
    node gen.mjs design.json gen.json                                             # -> pave format (one area)

Then wrap it as `{"areas":[{coverage, exclude, rings, paint, symbols, lanes}]}` in `<routes>/<id>/pave.json` and build.
`dist/` is not kept in git; it is published as the Hill Country Run artifact.
