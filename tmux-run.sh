#!/bin/sh
# SPDX-License-Identifier: GPL-2.0

DIR=$(realpath $(dirname -- "$0"))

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
