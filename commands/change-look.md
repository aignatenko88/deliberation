---
name: change-look
description: Show or change how Deliberation's reviews look - `full` with flags and banners, or `minimal` with one plain sign. For hosts without the quick command `/look`.
argument-hint: "[full|minimal]"
allowed-tools: Bash
timeout: 30000
---

# Change the look

Run this as ONE Bash call. Add `full` or `minimal` when the user named one. In their own words,
"plain", "simple" or "without design" means `minimal`, and "with banners" or "the normal one" means
`full`. Pass nothing else of what they wrote.

```bash
node "${CLAUDE_PLUGIN_ROOT}/server/mcp/index.js" look
```

Print the line of the output as it is, as text and not in a code block.
