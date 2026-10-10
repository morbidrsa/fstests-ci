#!/bin/sh

lines=$(wc -l $1 | cut -d ' ' -f 1)
lineno=$(grep -n -- "--- %< ---" $1 | cut -d ":" -f 1)

# New-style logs carry no embedded base64 asset at all (the guest transfers
# results.tgz out-of-band via the vng --rwdir share instead); pass them
# through unchanged.
if [ -z "$lineno" ]; then
	cat $1
	exit 0
fi

tail -n $((lines - lineno)) $1
