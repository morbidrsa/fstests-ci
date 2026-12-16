#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# Location-independent: resolve this script's real path first, so it (and
# the vng-* script it launches) works from any cwd, including through a
# symlink in $PATH (e.g. ln -s ~/src/ci/tmux-run.sh ~/bin/ci-fstests).

DIR=$(dirname -- "$(realpath -- "$0")")
mkdir -p "$DIR/results"

LOGNAME="fstests-$(date +'%Y-%m-%d-%H:%M:%S').log"

if [ -b /dev/zloop0 ]; then
	runscript="vng-zloop.sh";
elif [ -b /dev/sda ]; then
	runscript="vng-tcmu-runner.sh"
else
	echo "Neither /dev/zloop0 nor /dev/sda found exiting."
	exit
fi

tmux -f /dev/null new-session -d -s 'fstests' $DIR/$runscript "${LOGNAME%.log}" \; \
	pipe-pane "cat > $DIR/results/$LOGNAME"

echo "tmux session started. Attach with 'tmux attach-session -t fstests'"
