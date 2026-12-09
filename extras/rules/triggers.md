# Delegation Triggers

This file defines when to delegate to an external model (GPT via Codex, Gemini, Grok, OpenRouter) and which expert to use.

## IMPORTANT: Delegate Only When the User Asks

Delegate ONLY when the user asks for it in the current session. Never delegate on your own.

**An ask is one of:**
1. **A Deliberation command**: `/ask-gpt`, `/ask-gemini`, `/ask-grok`, `/ask-openrouter`, `/ask-all`, `/consensus`
2. **A named model or provider**: the user mentions GPT/Codex, Gemini, Grok, or an OpenRouter alias
3. **A request for another model's view**: a second opinion, a cross-model review, or consensus ("get consensus")

A task that an expert could help with is NOT an ask. Architecture decisions, code and security reviews, repeated failed fixes, vague requirements and prose drafts stay with you until the user asks for a model.

When a trigger matches:
1. Identify the appropriate expert
2. Read their prompt file from `${CLAUDE_PLUGIN_ROOT}/prompts/[expert].md`
3. Follow the delegation flow in `rules/orchestration.md`

---

## Available Experts

| Expert | Specialty | Use For |
|--------|-----------|---------|
| **Architect** | System design, tradeoffs | Architecture decisions, complex debugging |
| **Plan Reviewer** | Plan validation | Reviewing work plans before execution |
| **Scope Analyst** | Pre-planning analysis | Catching ambiguities before work starts |
| **Code Reviewer** | Code quality, bugs | Reviewing code changes, finding issues |
| **Security Analyst** | Vulnerabilities, threats | Security audits, hardening |
| **Researcher** | External libraries, docs | Library usage, best practices, third-party source |
| **Debugger** | Root-cause analysis | Runtime errors, crashes, failing tests |
| **Writing Editor** | Prose editing | Posts, articles, promo copy, landing pages, READMEs that read machine-written or unclear to their reader |

## Explicit Triggers (The Only Triggers)

The user asks for delegation:

| Phrase Pattern | Action |
|----------------|--------|
| "ask GPT", "consult GPT", "ask codex" | Delegate to GPT - pick the expert from the tables below |
| "ask Gemini", "consult gemini" | Delegate to Gemini - pick the expert from the tables below |
| "ask Grok", "consult grok" | Delegate to Grok - pick the expert from the tables below |
| "ask OpenRouter", "use [alias]", "ask [alias]" | Advisory only - pick the expert from the tables below; never implementation |
| "get a second opinion", "what would another model say" | Delegate - pick the provider per `model-selection.md` and the expert from the tables below |
| "ask all models", "compare the models" | Run `/ask-all` |
| "get consensus", "run consensus" | Run `/consensus` |

A request with no command, model or second opinion in it ("review this plan", "review this code", "is this secure", "debug this") is NOT a trigger. Do that work yourself.

## Expert Selection (Intent Matching)

Use these tables to pick the expert AFTER the user has asked for a model. A matching intent alone does not start a delegation.

### Architecture & Design (→ Architect)

| Intent Pattern | Example |
|----------------|---------|
| "how should I structure" | "How should I structure this service?" |
| "what are the tradeoffs" | "Tradeoffs of this caching approach" |
| "should I use [A] or [B]" | "Should I use microservices or monolith?" |
| System design questions | "Design a notification system" |
| A fix that has failed 2+ times | A fresh perspective on the approach |

### Plan Validation (→ Plan Reviewer)

| Intent Pattern | Example |
|----------------|---------|
| "review this plan" | "Review my migration plan" |
| "is this plan complete" | "Is this implementation plan complete?" |
| "validate before I start" | "Validate my approach before starting" |

### Requirements Analysis (→ Scope Analyst)

| Intent Pattern | Example |
|----------------|---------|
| "what am I missing" | "What am I missing in these requirements?" |
| "clarify the scope" | "Help clarify the scope of this feature" |
| Vague or ambiguous requests | Before planning unclear work |
| "before we start" | Pre-planning consultation |

### Code Review (→ Code Reviewer)

| Intent Pattern | Example |
|----------------|---------|
| "review this code" | "Review this PR" |
| "find issues in" | "Find issues in this implementation" |
| "what's wrong with" | "What's wrong with this function?" |

### Security (→ Security Analyst)

| Intent Pattern | Example |
|----------------|---------|
| "security implications" | "Security implications of this auth flow" |
| "is this secure" | "Is this token handling secure?" |
| "vulnerabilities in" | "Any vulnerabilities in this code?" |
| "threat model" | "Threat model for this API" |
| "harden this" | "Harden this endpoint" |

### External Research (-> Researcher)

| Intent Pattern | Example |
|----------------|---------|
| "how do I use [library]" | "How do I use TanStack Query subscriptions?" |
| "best practice for" | "Best practice for caching in Next.js 15" |
| "find examples of" | "Find examples of Zod discriminated unions" |
| "why does [dependency] behave" | "Why does this Prisma migration keep diffing?" |

### Debugging (-> Debugger)

| Intent Pattern | Example |
|----------------|---------|
| "why does this crash/fail" | "Why does this crash on empty input?" |
| "this test fails" | "This test fails intermittently - find the bug" |
| "debug this" / "find the bug" | "Debug this auth handler" |
| Stack trace or error output pasted | When the user supplies a failing log |
| A fix that has failed 2+ times | Fresh ranked hypotheses |

### Prose Editing (-> Writing Editor)

| Intent Pattern | Example |
|----------------|---------|
| "edit this post/article/copy" | "Edit this launch post so it sounds like me" |
| "this reads generic / machine-written" | "The README intro reads like a template - fix it" |
| "tighten this" | "Tighten the promo copy, keep every claim" |
| Draft pasted with a request about voice or style | "Make this newsletter read like my earlier ones" |
| Writing new prose to publish under a person's name (post, article, newsletter, release notes, README intro, PR description, bio, talk abstract, outreach email) | "Write a LinkedIn post about this release and have GPT edit it" - draft it yourself, then run the Writing Editor on your draft |
| Updating such prose | "Rewrite the README intro for the new feature, then ask GPT to edit it" - edit, then run the Writing Editor on the changed text |
| Reviewing such prose | "Have Gemini review my draft before I post it" - run it even when the draft already reads fine |
| Landing page, product website or launch copy, including headline and lede | "Ask GPT to review the hero and lede on the new landing page" - run it even when strings are pinned; locked strings are reported under Author decisions, not skipped |

Run one pass per draft; do not run it again on the editor's own rewrite. Pass the author's voice file or writing samples, when you have them, as the voice evidence. Not for code, code comments, commit messages, API reference, or changelog entries generated by release tooling.

## Trigger Priority

1. **No ask from the user** - Do not delegate; handle it directly
2. **Explicit user request** - Always honor it, with the expert picked from the tables above

## When NOT to Delegate

Whenever the user has not asked for it in the current session. Security concerns, architecture decisions, repeated failed fixes and prose published under a person's name are not exceptions: handle them yourself, and delegate when the user asks.

## Advisory vs Implementation Mode

Any expert can operate in two modes, but only Gemini can actually write:

| Mode | Sandbox | When to Use | Providers |
|------|---------|-------------|-----------|
| **Advisory** | `read-only` | Analysis, recommendations, review verdicts | All providers |
| **Implementation** | `workspace-write` | Actually making changes, fixing issues | Gemini only |

Set the sandbox based on what the task requires, not the expert type.
GPT, Grok, and OpenRouter are always advisory - never route implementation tasks to them.
(GPT lost its write path when codex-cli dropped its MCP server: every GPT delegation now runs
`codex exec --sandbox read-only`.)

**Examples:**

```typescript
// Architect analyzing (advisory via GPT - no sandbox parameter, always read-only)
mcp__deliberation__ask-gpt({
  prompt: "Analyze tradeoffs of Redis vs in-memory caching",
  expert: "architect"
})

// Architect implementing (implementation via Gemini)
mcp__deliberation-gemini__gemini({
  prompt: "Refactor the caching layer to use Redis",
  sandbox: "workspace-write"
})

// Security Analyst reviewing (advisory via OpenRouter)
mcp__deliberation-openrouter__openrouter({
  prompt: "Review this auth flow for vulnerabilities",
  alias: "gpt-4-or",
  cwd: "/path/to/project"
  // no sandbox parameter - OpenRouter is always advisory
})

// Security Analyst hardening (implementation via Gemini - the only writer)
mcp__deliberation-gemini__gemini({
  prompt: "Fix the SQL injection vulnerability in user.ts",
  sandbox: "workspace-write"
})
```
