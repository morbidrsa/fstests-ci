#!/bin/sh

lines=$(wc -l $1 | cut -d ' ' -f 1)
lineno=$(grep -n -- "--- %< ---" $1 | cut -d ":" -f 1)


tail -n $((lines - lineno)) $1
