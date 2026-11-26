#!/bin/sh
# Packs the committed iotix-node (HEAD) with the iotix-shared-tests commit it
# records into iotix-node-bench-<sha>.tar.gz, so the benchmark can run on
# another machine without pushing either repository:
#
#   npm run bench:pack                # here
#   tar xzf iotix-node-bench-<sha>.tar.gz && cd iotix-node-bench-<sha>
#   npm ci && npm run bench           # there; the LaTeX table is printed at the end
#
# Only committed files are packed; bench/COMMIT and bench/SHARED_TESTS_COMMIT
# record the commits, and the run copies them into environment.json and table.tex.
set -eu
cd "$(dirname "$0")/.."

sha=$(git rev-parse HEAD)
short=$(git rev-parse --short HEAD)
shared=$(git ls-tree HEAD iotix-shared-tests | awk '{print $3}')
name="iotix-node-bench-$short"

if [ -n "$(git status --porcelain -- . ':!bench/results' ':!bench/results-quick' ':!iotix-node-bench-*.tar.gz')" ]; then
    echo "Note: uncommitted changes are not packed; the tarball holds commit $short." >&2
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git archive --prefix="$name/" HEAD | tar -x -C "$tmp"
git -C iotix-shared-tests archive --prefix="$name/iotix-shared-tests/" "$shared" | tar -x -C "$tmp"
echo "$sha" > "$tmp/$name/bench/COMMIT"
echo "$shared" > "$tmp/$name/bench/SHARED_TESTS_COMMIT"
# This machine's results: the run there writes its own.
rm -rf "$tmp/$name/bench/results"

tar -czf "$name.tar.gz" -C "$tmp" "$name"
echo "$name.tar.gz"
