#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

. ./config

# Guest hostname (= the fstests config name in the fstests tree); also the
# name run-fstests.sh gives its out-of-band results tarball in ~/ci-out/.
GUESTNAME="vng-zloop"
# Optional $1: log stem (fstests-YYYY-MM-DD-HH:MM). When given, the run's
# results.tgz is collected from ~/ci-out/ into results/<stem>.tgz next to
# the console log. The launchers (systemd-run.sh / tmux-run.sh) pass it.
STEM="${1:-}"

mkdir -p "$HOME/ci-out"
STARTMARK=$(mktemp)

vng \
	--user=root -v --name "$GUESTNAME" \
	-a loglevel=3 \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--exec "~johannes/src/ci/run-fstests.sh" \
	--rwdir="$HOME/ci-out" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop0,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop1,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop2,if=virtio,cache.direct=on"

rc=$?

# Collect the guest's out-of-band results tarball, but only if this run
# actually produced one (newer than our start marker, so a stale file from
# an earlier run is never mistaken for this run's output).
if [ -n "$STEM" ] && [ -f "$HOME/ci-out/$GUESTNAME.tgz" ] && \
	[ "$HOME/ci-out/$GUESTNAME.tgz" -nt "$STARTMARK" ]; then
	mkdir -p "$(dirname "$0")/results"
	cp "$HOME/ci-out/$GUESTNAME.tgz" "$(dirname "$0")/results/$STEM.tgz"
	echo "collected results/$STEM.tgz"
fi
rm -f "$STARTMARK"
exit $rc
