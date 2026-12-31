---
name: stats
description: Show the numbers-only records and your ratings of your finished consensus runs, with every field of the latest one. Read-only, nothing is sent.
allowed-tools: Bash
timeout: 30000
---

# Stats

Each finished consensus run adds one line of numbers to a file on this machine: counts of findings
and rulings, rounds, times, tokens and model names. It holds no prompt, reply, file path or name,
and Deliberation sends it nowhere.

Run this as ONE Bash call, with `--last N` added when the user asked for the last N runs, and
`--json` when they asked for the raw records:

```bash
node "${CLAUDE_PLUGIN_ROOT}/server/mcp/index.js" stats
```

Print the output as it is. If there is no record yet, say that the next finished run adds the first.
It also shows how the user rated the runs. `"stats": { "askRating": false }` stops the question.
To stop recording, the user sets `"stats": { "enabled": false }` in the Deliberation config. To
delete the records, they delete the file that the output names, and the one with `.old` after its
name, the two `ratings.jsonl` files next to them, and the folders `reviews` and `outbox`. Do neither for them unless they ask.
