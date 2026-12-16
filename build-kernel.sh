#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# Location-independent: sources the config next to this script (resolved
# through any symlink in $PATH), so it works from any cwd.

CI_DIR=$(dirname -- "$(realpath -- "$0")")
. "$CI_DIR/config"

pushd $KDIR
make CC="ccache gcc" -j $(nproc)
popd
