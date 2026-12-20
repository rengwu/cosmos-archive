#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
image=cosmos-archive:smoke
docker build -t "$image" .
volume=$(docker volume create)
trap 'docker volume rm "$volume" >/dev/null' EXIT
run_test() {
  docker run --rm --init --network none --shm-size=1g -v "$volume:/data" "$image" "$@"
}
run_test npm test
run_test node test/browser.mjs
run_test node test/ui.mjs
run_test xvfb-run -a node test/profile.mjs write
run_test node test/profile.mjs read
run_test node test/profile.mjs read
run_test env PROBE_PROFILE=/data/separate node test/profile.mjs empty
run_test xvfb-run -a node test/display.mjs
echo 'Verified a synthetic session over container replacement, profile isolation and authenticated display.'
