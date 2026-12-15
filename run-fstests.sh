#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# Runs inside the guest VM (invoked by the vng-* scripts via --exec).
# The guest shares the host's filesystem, so the repo - and its config -
# is visible at the same path; source the config from next to this script
# (the guest's cwd is not the repo root). Config path values must be
# absolute: the guest's environment (e.g. $HOME) is not the host's.

CI_DIR=$(cd "$(dirname -- "$0")" && pwd)
. "$CI_DIR/config"

: "${FSTESTS_DIR:?set FSTESTS_DIR in $CI_DIR/config}"
: "${CI_OUT:?set CI_OUT in $CI_DIR/config}"

DIR="/tmp/"
MKFS="mkfs.btrfs -f"
HOSTCONF="$FSTESTS_DIR/configs/$(hostname -s)"
TESTDEV="$(grep TEST_DEV $HOSTCONF | cut -d '=' -f 2)"

mkdir -p $DIR/{test,scratch,results}
$MKFS $TESTDEV

cd $FSTESTS_DIR
./check -x raid

tar -cvzf results.tgz results/
sync

# Primary transfer is out-of-band: the vng runner shares the CI_OUT
# directory (config) with the guest via --rwdir, so hand the tarball over
# there instead of relying on the serial console for megabytes of data.
# The host-side vng script collects the file into results/<stem>.tgz next
# to the console log; the dashboard serves it from there. Filename = guest
# hostname (= the vng --name), stable per runner.
OOB_FILE="$CI_OUT/$(hostname -s).tgz"
mkdir -p "$CI_OUT"
if cp results.tgz "$OOB_FILE"; then
	echo "--- OOB: $OOB_FILE ($(wc -c < "$OOB_FILE") bytes) ---"
else
	echo "ERROR: failed to copy results.tgz to $OOB_FILE" >&2
fi

# Fallback: emit the base64 asset to the console between the markers, as
# before. Serial backpressure on the console relay is what destroys test
# lines, so this is not the primary channel - but if the OOB copy or the
# host-side collection fails, the console log still carries the tarball.
echo "--- %< ---"
base64 results.tgz
echo ""
echo "--- >% ---"
sync
sleep 10
