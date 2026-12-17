#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

# Where this repo lives: resolve this script's real path first, so it works
# from any cwd, including through a symlink in $PATH. The guest shares the
# host's filesystem, so the absolute path handed to --exec below resolves
# inside the guest too - no ~user-style guest paths needed.
CI_DIR=$(dirname -- "$(realpath -- "$0")")

. "$CI_DIR/config"
: "${CI_OUT:?set CI_OUT in $CI_DIR/config}"

# Guest hostname (= the fstests config name in the fstests tree); also the
# name run-fstests.sh gives its out-of-band results tarball in $CI_OUT.
GUESTNAME="vng-zloop"
# Optional $1: log stem (fstests-YYYY-MM-DD-HH:MM:SS). When given, the run's
# results.tgz is collected from $CI_OUT/ into results/<stem>.tgz next to
# the console log. The launchers (systemd-run.sh / tmux-run.sh) pass it.
STEM="${1:-}"

mkdir -p "$CI_OUT"
STARTMARK=$(mktemp)

# Record the exact commit whose kernel is about to be booted: the console log
# is the run's durable record, and a mid-run push rebuilds $KDIR in place, so
# capture the ref now. The dashboard parses this line to tie the run to the
# tree state, and the RCA integration analyzes exactly this ref (--branch).
KC=$(git -C "$KDIR" rev-parse HEAD 2>/dev/null || echo unknown)
echo "--- KERNEL-COMMIT: $KC ---"

vng \
	--user=root -v --name "$GUESTNAME" \
	-a loglevel=3 \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--exec "$CI_DIR/run-fstests.sh" \
	--rwdir="$CI_OUT" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop0,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop1,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop2,if=virtio,cache.direct=on"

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
