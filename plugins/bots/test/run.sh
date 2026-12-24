#!/bin/sh
# The bots tests: npm test [-- <node test options> <test files>]   (no files = all of them)
# Every test makes temp folders and most leave them: 12,690 files in /tmp per run. So a run has one
# temp folder of its own, removed when it ends, fails or is stopped. Its path is short on purpose: tests put
# Unix sockets in it, and a socket path ends at 107 bytes.
cd "$(dirname "$0")/.." || exit 1
TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/b.XXXXXX") || exit 1
export TMPDIR
trap 'rm -rf "$TMPDIR"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
case " $* " in *.test.ts\ *) ;; *) set -- "$@" test/*.test.ts ;; esac
node_modules/.bin/tsx --test "$@"
