#!/bin/sh
# SPDX-License-Identifier: GPL-2.0

DIR="/tmp/"
MKFS="mkfs.btrfs -f"
FSTESTS_DIR="/home/johannes/src/fstests"
HOSTCONF="$FSTESTS_DIR/configs/$(hostname -s)"
TESTDEV="$(grep TEST_DEV $HOSTCONF | cut -d '=' -f 2)"

mkdir -p $DIR/{test,scratch,results}
$MKFS $TESTDEV

cd $FSTESTS_DIR
./check -x raid

tar -cvzf results.tgz results/
sync

# Primary transfer is out-of-band: the vng runner shares ~/ci-out with the
# guest via --rwdir, so hand the tarball over there instead of relying on
# the serial console for megabytes of data. The host-side vng script
# collects the file into results/<stem>.tgz next to the console log; the
# dashboard serves it from there. Filename = guest hostname (= the vng
# --name), stable per runner.
OOB_DIR="/home/johannes/ci-out"
OOB_FILE="$OOB_DIR/$(hostname -s).tgz"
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
