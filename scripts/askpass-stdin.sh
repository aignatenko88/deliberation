#!/bin/sh
# ssh-keygen runs this to ask for the passphrase. It hands on the one line that core/attest.js wrote to stdin.
IFS= read -r line && printf '%s\n' "$line"
