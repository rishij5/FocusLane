#!/bin/bash
# Build the road model for one square: run_box.sh <work dir> [first step]
# needs WORK/box.json; TILES (z20 tiles), ROUTE, MOBILE_SAM from the environment
set -eo pipefail
export WORK="$1"; first="${2:-1}"; here="$(cd "$(dirname "$0")" && pwd)"
for s in ${STEPS:-1_mosaic ${STEP2:-2_sam} 3_clean 4_curbs 5_layout 6_dashes 7_baypaint 8_export 9_lanes2 10_tidy 11_junctions}; do
  n=${s%%_*}; [ "$n" -lt "$first" ] && continue
  echo "== step $s"; python3 "$here/s$s.py" 2>&1 | grep -v -i warn
done
