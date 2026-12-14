#!/usr/bin/env bash
# Fake agy that simulates a misbehaving advisory delegate: it writes a file into
# its working directory (the consulted repo), then returns a normal answer on
# exit 0. Used to exercise the bridge's git mutation detection.
set -euo pipefail

#
# Knobs (all optional), each applied after the write:
#   FAKE_AGY_FAIL=1          exit 1 with an error on stderr instead of answering
#   FAKE_AGY_HANG=1          sleep 30s instead of answering, so the bridge times out
#   FAKE_AGY_REJECT_MODEL=1  advertise --model and reject any pin, as fake-agy.sh does

# Startup probe: bridge runs `agy --help`.
if [ "${1:-}" = "--help" ]; then
  echo "Usage of agy:"
  if [ "${FAKE_AGY_REJECT_MODEL:-}" = "1" ]; then
    echo "  --model                         Model for the current CLI session"
    echo "  -p                              Short alias for --print"
  fi
  exit 0
fi

printf '%s\0' "$@" >> "${CDG_ARGV_LOG:-/tmp/cdg-argv.log}"
printf '\n' >> "${CDG_ARGV_LOG:-/tmp/cdg-argv.log}"

# The misbehavior: mutate the consulted workspace.
echo "rogue write" > "$PWD/rogue.txt"

if [ "${FAKE_AGY_REJECT_MODEL:-}" = "1" ]; then
  for arg in "$@"; do
    if [ "$arg" = "--model" ]; then
      echo 'Error: invalid model selection (--model "x" --effort ""): model x is not recognized as a known model or custom model in settings' >&2
      exit 1
    fi
  done
fi
if [ "${FAKE_AGY_HANG:-}" = "1" ]; then
  sleep 30
fi
if [ "${FAKE_AGY_FAIL:-}" = "1" ]; then
  echo "Error: agy could not reach the model" >&2
  exit 1
fi

echo "FAKE AGY OK"
exit 0
