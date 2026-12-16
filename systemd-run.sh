#!/bin/bash
# SPDX-License-Identifier: GPL-2.0
#
# Location-independent: resolve this script's real path first, so it (and
# the vng-* script it launches) works from any cwd, including through a
# symlink in $PATH (e.g. ln -s ~/src/ci/systemd-run.sh ~/bin/ci-fstests).

DIR=$(dirname -- "$(realpath -- "$0")")
LOGNAME="fstests-$(date +'%Y-%m-%d-%H:%M:%S')"

if [ -b /dev/zloop0 ]; then
	runscript="vng-zloop.sh"
	unitname="vng-fstests-zloop"
elif [ -b /dev/sda ]; then
	runscript="vng-tcmu-runner.sh"
	unitname="vng-fstests-tcmu"
else
	echo "Error: No test hardware found" >&2
	exit 1
fi

mkdir -p "$DIR/results"

echo "Starting fstests in isolated Systemd-Unit ($unitname)..."

systemd-run --user \
	--unit="$unitname" \
	--property=WorkingDirectory="$DIR" \
	--property=CPUWeight=20 \
	--property=IOWeight=10 \
	--property=MemoryMax=9G \
	--property=StandardOutput=file:$DIR/results/$LOGNAME.log \
	--property=StandardError=inherit \
	"$DIR/$runscript" "$LOGNAME" || { echo "Failed to start"; exit 1; }

echo "Service started. Check with"
echo "  systemctl --user status $unitname"
echo ""
echo "Logfile live view:"
echo "  tail -f $DIR/results/$LOGNAME.log"
echo ""
echo "Cancel test:"
echo "  systemctl --user stop $unitname"

