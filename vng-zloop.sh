#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

. ./config

vng \
	--user=root -v --name vng-zloop \
	-a loglevel=3 \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--exec "~johannes/src/ci/run-fstests.sh" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop0,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop1,if=virtio,cache.direct=on" \
	--qemu-opts="-drive driver=host_device,file=/dev/zloop2,if=virtio,cache.direct=on"
