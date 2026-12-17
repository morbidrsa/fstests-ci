#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

# Where this repo lives: resolve this script's real path first, so it works
# from any cwd, including through a symlink in $PATH. The guest shares the
# host's filesystem, so the absolute path that --exec would hand to the
# guest resolves inside the guest too - no ~user-style guest paths needed.
CI_DIR=$(dirname -- "$(realpath -- "$0")")

. "$CI_DIR/config"
: "${CI_OUT:?set CI_OUT in $CI_DIR/config}"

# Guest hostname (= the fstests config name in the fstests tree); also the
# name run-fstests.sh gives its out-of-band results tarball in $CI_OUT.
GUESTNAME="vng-nvme-zns"
# Optional $1: log stem (fstests-YYYY-MM-DD-HH:MM:SS). When given, the run's
# results.tgz is collected from $CI_OUT/ into results/<stem>.tgz next to
# the console log. The launchers (systemd-run.sh / tmux-run.sh) pass it.
# This runner is invoked manually (no --exec by default), so normally no
# sidecar is ever produced and the collection below is a no-op.
STEM="${1:-}"

mkdir -p "$CI_OUT"
STARTMARK=$(mktemp)

# Record the exact commit whose kernel is about to be booted: the console log
# is the run's durable record, and a mid-run push rebuilds $KDIR in place, so
# capture the ref now. The dashboard parses this line to tie the run to the
# tree state, and the RCA integration analyzes exactly this ref (--branch).
KC=$(git -C "$KDIR" rev-parse HEAD 2>/dev/null || echo unknown)
echo "--- KERNEL-COMMIT: $KC ---"

# --exec "$CI_DIR/run-fstests.sh" \
vng \
	--user=root -v --name "$GUESTNAME" \
	-a loglevel=9 --verbose \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--rwdir="$CI_OUT" \
	--qemu-opts="-device nvme,id=nvme1,serial=drive1 -drive file=img1.raw,id=nvme1,format=raw,if=none -device nvme-ns,drive=nvme1,bus=nvme1,nsid=1,zoned=true,zoned.max_active=14" \
	--qemu-opts="-device nvme,id=nvme2,serial=drive2 -drive file=img2.raw,id=nvme2,format=raw,if=none -device nvme-ns,drive=nvme2,bus=nvme2,nsid=1,zoned=true,zoned.max_active=14" \
	--qemu-opts="-device nvme,id=nvme3,serial=drive3 -drive file=img3.raw,id=nvme3,format=raw,if=none -device nvme-ns,drive=nvme3,bus=nvme3,nsid=1,zoned=true,zoned.max_active=14"

rc=$?

# Collect the guest's out-of-band results tarball, but only if this run
# actually produced one (newer than our start marker, so a stale file from
# an earlier run is never mistaken for this run's output).
if [ -n "$STEM" ] && [ -f "$CI_OUT/$GUESTNAME.tgz" ] && \
	[ "$CI_OUT/$GUESTNAME.tgz" -nt "$STARTMARK" ]; then
	mkdir -p "$CI_DIR/results"
	cp "$CI_OUT/$GUESTNAME.tgz" "$CI_DIR/results/$STEM.tgz"
	echo "collected results/$STEM.tgz"
fi
rm -f "$STARTMARK"
exit $rc
