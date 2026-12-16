#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# git post-receive hook: build the pushed kernel and trigger an fstests run.
#
# Works both when installed directly in KDIR's own repo and in a separate
# bare repo. Install by symlinking it as the receiving repo's hook:
#
#   ln -s ~/src/ci/post-receive.sh ~/src/linux/.git/hooks/post-receive   # KDIR
#   ln -s ~/src/ci/post-receive.sh /path/to/bare.git/hooks/post-receive  # bare
#
# Pushing to KDIR's currently checked-out branch needs:
#   git -C $KDIR config receive.denyCurrentBranch updateInstead
#
# Only pushes to CI_BRANCH (see config next to this script) trigger a
# build+run. The pipeline is detached so the push returns immediately;
# output goes to results/. Location-independent: resolves its real path
# through the hooks symlink, so it works from any cwd.

CI_DIR=$(dirname -- "$(realpath -- "$0")")

# git points GIT_DIR at the repo being pushed to. Remember it (that is where
# the new objects live), then drop it so our own git commands act on KDIR.
SRC_GITDIR=$(realpath "$(git rev-parse --git-dir)")
unset GIT_DIR GIT_WORK_TREE

cd "$CI_DIR" || exit 1
. ./config

: "${CI_BRANCH:?set CI_BRANCH in $CI_DIR/config}"

export CI_DIR KDIR SRC_GITDIR

mkdir -p "$CI_DIR/results"

while read -r oldrev newrev refname; do
	# only act on our test branch
	[ "$refname" = "refs/heads/$CI_BRANCH" ] || continue
	# skip branch deletions (newrev is all zeros)
	case "$newrev" in *[!0]*) ;; *) continue ;; esac

	logfile="$CI_DIR/results/build-$(date +'%Y-%m-%d-%H:%M').log"
	echo "post-receive: queued build+test for $CI_BRANCH ($newrev)"
	echo "post-receive: log at $logfile"

	# Detach the heavy work so the push returns immediately and the pipeline
	# survives the ssh/session going away.
	setsid sh -c '
		newrev=$1 refname=$2
		echo "==> updating $KDIR to $newrev ($refname)"
		git -C "$KDIR" fetch "$SRC_GITDIR" "$refname" || exit 1
		git -C "$KDIR" checkout -f "$newrev" || exit 1

		echo "==> building kernel"
		"$CI_DIR/build-kernel.sh" || { echo "build failed"; exit 1; }

		echo "==> triggering fstests run"
		"$CI_DIR/systemd-run.sh"
	' _ "$newrev" "$refname" >"$logfile" 2>&1 </dev/null &
done
