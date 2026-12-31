---
name: look
description: Show or change how Deliberation's reviews look - `full` with flags and banners, or `minimal` with one plain sign in the colours of the program.
argument-hint: "[full|minimal]"
allowed-tools: Bash
timeout: 30000
---

# Look

Run this as ONE Bash call. Add `full` or `minimal` when the user named one. In their own words,
"plain", "simple" or "without design" means `minimal`, and "with banners" or "the normal one" means
`full`. Pass nothing else of what they wrote.

```bash
node "${CLAUDE_PLUGIN_ROOT}/server/mcp/index.js" look
```

Print the output as it is, as text and not in a code block, so that the user sees the example.
