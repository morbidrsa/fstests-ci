#!/bin/sh
# SPDX-License-Identifier: GPL-2.0

ZLOOP_BASE_DIR="/var/local/zloop"

if [ "$(id -u)" -ne 0 ]; then
	echo "Must run $(basename $0) as root"
	exit 127
fi

lsmod | grep -q zloop || modprobe zloop

test -d "$ZLOOP_BASE_DIR" || mkdir -p "$ZLOOP_BASE_DIR"

for D in $(seq 0 2); do

	test -b "/dev/zloop$D" && continue

	if [ ! -d "$ZLOOP_BASE_DIR/$D" ]; then
		mkdir "$ZLOOP_BASE_DIR/$D"
		chattr +C "$ZLOOP_BASE_DIR/$D"
	fi

	echo "add id=$D,zone_size_mb=256,conv_zones=4,zone_append=0" > /dev/zloop-control
done
