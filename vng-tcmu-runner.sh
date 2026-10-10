#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

. ./config

# Guest hostname (= the fstests config name in the fstests tree); also the
# name run-fstests.sh gives its out-of-band results tarball in ~/ci-out/.
GUESTNAME="vng-tcmu-runner"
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
	--qemu-opts="-device virtio-scsi,id=scsi0 -drive file=/dev/sda,format=raw,if=none,id=zbc0,cache=none -device scsi-block,bus=scsi0.0,drive=zbc0" \
	--qemu-opts="-device virtio-scsi,id=scsi1 -drive file=/dev/sdb,format=raw,if=none,id=zbc1,cache=none -device scsi-block,bus=scsi1.0,drive=zbc1" \
	--qemu-opts="-device virtio-scsi,id=scsi2 -drive file=/dev/sdc,format=raw,if=none,id=zbc2,cache=none -device scsi-block,bus=scsi2.0,drive=zbc2" \
	--qemu-opts="-device virtio-scsi,id=scsi3 -drive file=/dev/sdd,format=raw,if=none,id=zbc3,cache=none -device scsi-block,bus=scsi3.0,drive=zbc3"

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
