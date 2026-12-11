#!/bin/bash
# SPDX-License-Identifier: GPL-2.0

. ./config

# --exec "~johannes/src/ci/run-fstests.sh" \
vng \
	--user=root -v --name vng-nvme-zns \
	-a loglevel=9 --verbose \
	--run $KDIR \
	--cpus=8 --memory=8G \
	--console \
	--qemu-opts="-device nvme,id=nvme1,serial=drive1 -drive file=img1.raw,id=nvme1,format=raw,if=none -device nvme-ns,drive=nvme1,bus=nvme1,nsid=1,zoned=true,zoned.max_active=14" \
	--qemu-opts="-device nvme,id=nvme2,serial=drive2 -drive file=img2.raw,id=nvme2,format=raw,if=none -device nvme-ns,drive=nvme2,bus=nvme2,nsid=1,zoned=true,zoned.max_active=14" \
	--qemu-opts="-device nvme,id=nvme3,serial=drive3 -drive file=img3.raw,id=nvme3,format=raw,if=none -device nvme-ns,drive=nvme3,bus=nvme3,nsid=1,zoned=true,zoned.max_active=14"
