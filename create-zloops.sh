#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# Location-independent: sources the config next to this script (resolved
# through any symlink in $PATH), so it works from any cwd.

CI_DIR=$(dirname -- "$(realpath -- "$0")")
. "$CI_DIR/config"
: "${ZLOOP_DIR:=/var/local/zloop}"

if [ "$(id -u)" -ne 0 ]; then
	echo "Must run $(basename $0) as root"
	exit 127
fi

lsmod | grep -q zloop || modprobe zloop

test -d "$ZLOOP_DIR" || mkdir -p "$ZLOOP_DIR"

for D in $(seq 0 2); do

	test -b "/dev/zloop$D" && continue

	if [ ! -d "$ZLOOP_DIR/$D" ]; then
		mkdir "$ZLOOP_DIR/$D"
		chattr +C "$ZLOOP_DIR/$D"
	fi

	echo "add id=$D,zone_size_mb=256,conv_zones=4,zone_append=0" > /dev/zloop-control
done
