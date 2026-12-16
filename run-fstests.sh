#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# Runs inside the guest VM (invoked by the vng-* scripts via --exec).
# The guest shares the host's filesystem, so the repo - and its config -
# is visible at the same path; source the config from next to this script
# (the guest's cwd is not the repo root). Config path values must be
# absolute: the guest's environment (e.g. $HOME) is not the host's.
#
# Location-independent: resolves the config via $0 (through any symlink),
# so it also works invoked from an arbitrary cwd.
CI_DIR=$(dirname -- "$(realpath -- "$0")")
. "$CI_DIR/config"

: "${FSTESTS_DIR:?set FSTESTS_DIR in $CI_DIR/config}"
: "${CI_OUT:?set CI_OUT in $CI_DIR/config}"
: "${KDIR:?set KDIR in $CI_DIR/config}"

DIR="/tmp/"
MKFS="mkfs.btrfs -f"
HOSTCONF="$FSTESTS_DIR/configs/$(hostname -s)"
TESTDEV="$(grep TEST_DEV $HOSTCONF | cut -d '=' -f 2)"

mkdir -p $DIR/{test,scratch,results}
$MKFS $TESTDEV

# Snapshot the booted kernel's vmlinux BEFORE ./check starts: every later
# push rebuilds $KDIR in place, so a mid-run rebuild would otherwise swap
# the binary that this run's tarball records. crash-dump/drgn/addr2line
# sessions need the exact tested binary later. $KDIR resolves inside the
# guest unchanged (virtme-ng shares the host filesystem).
VMLINUX_SNAP=""
if [ -f "$KDIR/vmlinux" ]; then
	VMLINUX_SNAP="$DIR/vmlinux-snapshot"
	mkdir -p "$VMLINUX_SNAP"
	cp "$KDIR/vmlinux" "$VMLINUX_SNAP/vmlinux"
else
	echo "WARNING: $KDIR/vmlinux not found; results.tgz carries no vmlinux" >&2
fi

cd $FSTESTS_DIR
./check -x raid

# Archive the run's results alongside the snapshotted vmlinux (member
# name "vmlinux"). Note the size: vmlinux is hundreds of MB, so
# results.tgz - and the console base64 fallback below - grow accordingly.
if [ -n "$VMLINUX_SNAP" ]; then
	tar -cvzf results.tgz results/ -C "$VMLINUX_SNAP" vmlinux
	rm -rf "$VMLINUX_SNAP"
else
	tar -cvzf results.tgz results/
fi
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
