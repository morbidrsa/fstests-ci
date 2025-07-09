#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

. ./config

vng \
	--user=root -v --name vng-tcmu-runner \
	-a loglevel=3 \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--exec "~johannes/src/ci/run-fstests.sh" \
	--qemu-opts="-device virtio-scsi,id=scsi0 -drive file=/dev/sda,format=raw,if=none,id=zbc0,cache=none -device scsi-block,bus=scsi0.0,drive=zbc0" \
	--qemu-opts="-device virtio-scsi,id=scsi1 -drive file=/dev/sdb,format=raw,if=none,id=zbc1,cache=none -device scsi-block,bus=scsi1.0,drive=zbc1" \
	--qemu-opts="-device virtio-scsi,id=scsi2 -drive file=/dev/sdc,format=raw,if=none,id=zbc2,cache=none -device scsi-block,bus=scsi2.0,drive=zbc2" \
	--qemu-opts="-device virtio-scsi,id=scsi3 -drive file=/dev/sdd,format=raw,if=none,id=zbc3,cache=none -device scsi-block,bus=scsi3.0,drive=zbc3"
