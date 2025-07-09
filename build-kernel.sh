#!/bin/sh
# SPDX-License-Identifier: GPL-2.0

. ./config

pushd $KDIR
make CC="ccache gcc" -j $(nproc)
popd
